/**
 * Express application: security middleware, per-IP rate limits, and the /api routes.
 * Handlers only validate, delegate to the engine/adapters, and wrap results in ApiEnvelope.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { DEFAULT_CATALOG } from '../src/data/champions.js';
import { DEMO_SERIES, DEMO_WARNINGS, SAMPLE_GRID_EVENTS_JSONL, SAMPLE_GRID_STATE_JSON } from '../src/data/fixtures/demoSeries.js';
import { UPLOAD_LIMITS } from '../src/domain/constants.js';
import {
  describeZodError,
  parseExportBriefRequest,
  parseGridSeriesRequest,
  parseImportRequest,
  parseMacroRequest,
  parseRecommendRequest,
  StlListQuerySchema,
  StlLoadRequestSchema,
  type SafeParse,
} from '../src/domain/schemas.js';
import type { ApiEnvelope, ApiErrorEnvelope, DataSourceKind, FearlessRuleset, Series } from '../src/domain/types.js';
import { buildFearlessState, recommendDraft, validateDraftPrefix } from '../src/engine/fearlessEngine.js';
import { buildMacroProfile, formatCoachBriefMarkdown } from '../src/engine/macroScout.js';
import { type AppConfig, isAllowedOrigin } from './config.js';
import { adaptEventsJsonl, adaptSeriesState, isNullSeriesPayload, type AdaptResult } from './grid/adapters.js';
import { createGridClient, type GridClient } from './grid/client.js';
import { parseUpload } from './uploads/parse.js';
import { listSeries, loadSeries } from './stl/loader.js';

export type AppDeps = {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
};

const HARD: FearlessRuleset = { mode: 'HARD' };
export const STANDARD_JSON_LIMIT_BYTES = 1024 * 1024; // 1 MiB for regular JSON endpoints
/** JSON-escaping can roughly double a text upload; leave headroom ONLY on /api/import. */
export const JSON_BODY_LIMIT_BYTES = UPLOAD_LIMITS.MAX_BYTES * 2 + 64 * 1024;

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

const requestIdOf = (res: Response): string => {
  const id: unknown = res.locals.requestId;
  return typeof id === 'string' ? id : 'unknown';
};

function sendOk<T>(res: Response, data: T, source: DataSourceKind, warnings: readonly string[] = []): void {
  const body: ApiEnvelope<T> = { ok: true, data, source, warnings, fetchedAt: new Date().toISOString() };
  res.status(200).json(body);
}

function sendError(res: Response, status: number, code: string, message: string): void {
  const body: ApiErrorEnvelope = { ok: false, code, message, requestId: requestIdOf(res) };
  res.status(status).json(body);
}

function parseOrReject<T>(res: Response, parsed: SafeParse<T>): T | null {
  if (parsed.success) return parsed.data;
  sendError(res, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
  return null;
}

/**
 * Engine functions throw plain `Error`s for domain rejections (illegal draft etc.); anything else
 * (TypeError, RangeError, ...) is a bug and becomes an opaque 500. Stacks never leave the server.
 */
function sendEngineFailure(res: Response, err: unknown): void {
  const isDomain = err instanceof Error && err.constructor === Error;
  if (isDomain) {
    sendError(res, 400, 'ENGINE_REJECTED', err.message.slice(0, 300));
    return;
  }
  console.error(`[riftledger] ${requestIdOf(res)} engine failure: ${err instanceof Error ? err.name : typeof err}`);
  sendError(res, 500, 'INTERNAL_ERROR', 'The engine failed to process this request.');
}

/** Envelope source for a mixed list: never label anything DEMO-derived as GRID data. */
function aggregateSource(list: readonly Series[]): { source: DataSourceKind; warnings: string[] } {
  const kinds = new Set(list.map((s) => s.source));
  const source: DataSourceKind = kinds.has('DEMO') ? 'DEMO' : kinds.has('GRID_FILE') ? 'GRID_FILE' : 'GRID_LIVE';
  return { source, warnings: kinds.size > 1 ? [`Mixed data sources (${[...kinds].sort().join(', ')}); labelled as ${source}.`] : [] };
}

// ---------------------------------------------------------------------------
// Sliding-window rate limiter (per IP, per bucket)
// ---------------------------------------------------------------------------

const MAX_TRACKED_KEYS = 10_000;

export function createSlidingWindowLimiter(limit: number, windowMs: number, now: () => number) {
  const hits = new Map<string, number[]>();
  return (key: string): { allowed: boolean; retryAfterSec: number } => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((ts) => t - ts < windowMs);
    hits.delete(key);
    if (recent.length >= limit) {
      hits.set(key, recent);
      const oldest = recent[0] ?? t;
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - t) / 1000)) };
    }
    recent.push(t);
    hits.set(key, recent);
    while (hits.size > MAX_TRACKED_KEYS) {
      const first = hits.keys().next();
      if (first.done === true) break;
      hits.delete(first.value);
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

function rateLimit(limit: number, windowMs: number, now: () => number, scope: string) {
  const check = createSlidingWindowLimiter(limit, windowMs, now);
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const verdict = check(ip);
    if (verdict.allowed) {
      next();
      return;
    }
    res.setHeader('Retry-After', String(verdict.retryAfterSec));
    sendError(res, 429, 'RATE_LIMITED', `Too many ${scope} requests; retry in ${verdict.retryAfterSec}s.`);
  };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export function createApp(config: AppConfig, deps: AppDeps = {}): express.Express {
  const now = deps.now ?? Date.now;
  const grid: GridClient = createGridClient({
    apiKey: config.gridApiKey,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    now,
    timeoutMs: config.gridTimeoutMs,
  });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ? 1 : false);

  app.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.setHeader('X-Request-Id', requestIdOf(res));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');

    const origin = req.headers.origin;
    if (isAllowedOrigin(config, origin) && origin !== undefined) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  const { windowMs } = config.rateLimits;
  const standardJson = express.json({ limit: STANDARD_JSON_LIMIT_BYTES });
  const importJson = express.json({ limit: JSON_BODY_LIMIT_BYTES });
  app.use('/api', rateLimit(config.rateLimits.api, windowMs, now, 'API'));
  app.use('/api/import', rateLimit(config.rateLimits.import, windowMs, now, 'import'));
  app.use('/api/grid', rateLimit(config.rateLimits.grid, windowMs, now, 'GRID'));
  app.use('/api/stl', rateLimit(config.rateLimits.import, windowMs, now, 'local GRID'));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true, service: 'riftledger', mode: config.gridApiKey !== null ? 'live' : 'demo', hasGridKey: config.gridApiKey !== null, hasStlDataDir: config.stlDataDir !== null });
  });

  app.get('/api/stl/series', async (req, res) => {
    const query = parseOrReject(res, StlListQuerySchema.safeParse(req.query));
    if (query === null) return;
    const result = await listSeries(config.stlDataDir, query);
    if (!result.ok) {
      sendError(res, result.code === 'STL_DATA_NOT_CONFIGURED' ? 503 : 400, result.code, result.message);
      return;
    }
    sendOk(res, { items: result.items }, 'GRID_FILE', result.warnings);
  });

  app.post('/api/stl/load', standardJson, async (req, res) => {
    const body = parseOrReject(res, StlLoadRequestSchema.safeParse(req.body));
    if (body === null) return;
    const result = await loadSeries(config.stlDataDir, body.seriesId);
    if (!result.ok) {
      sendError(res, result.code === 'STL_DATA_NOT_CONFIGURED' ? 503 : result.code === 'STL_SERIES_NOT_FOUND' ? 404 : 400, result.code, result.message);
      return;
    }
    sendOk(res, { series: result.series, usedFeedStream: result.usedFeedStream, parsedEvents: result.parsedEvents }, 'GRID_FILE', result.warnings);
  });

  app.get('/api/demo', (_req, res) => {
    sendOk(
      res,
      {
        seriesList: DEMO_SERIES,
        catalog: DEFAULT_CATALOG,
        sampleGridJson: SAMPLE_GRID_STATE_JSON,
        sampleGridJsonl: SAMPLE_GRID_EVENTS_JSONL,
      },
      'DEMO',
      DEMO_WARNINGS,
    );
  });

  app.post('/api/recommend', standardJson, (req, res) => {
    const body = parseOrReject(res, parseRecommendRequest(req.body));
    if (body === null) return;
    const { series, currentGame } = body;
    if (!series.games.some((g) => g.number === currentGame)) {
      sendError(res, 400, 'GAME_NOT_FOUND', `Series has no game ${currentGame}.`);
      return;
    }
    if (body.teamId !== undefined && !series.teamIds.includes(body.teamId)) {
      sendError(res, 400, 'UNKNOWN_TEAM', 'teamId is not one of the series teams.');
      return;
    }
    try {
      const state = buildFearlessState(series, currentGame, body.ruleset ?? HARD);
      const validation = validateDraftPrefix(state, DEFAULT_CATALOG, { allowUnknownChampions: series.source !== 'DEMO' });
      if (!validation.ok) {
        sendError(res, 400, 'INVALID_DRAFT', validation.errors.slice(0, 5).join(' '));
        return;
      }
      sendOk(res, recommendDraft(state, DEFAULT_CATALOG, body.teamId), series.source, validation.warnings);
    } catch (err) {
      sendEngineFailure(res, err);
    }
  });

  app.post('/api/macro', standardJson, (req, res) => {
    const body = parseOrReject(res, parseMacroRequest(req.body));
    if (body === null) return;
    if (!body.seriesList.some((s) => s.teamIds.includes(body.teamId))) {
      sendError(res, 400, 'UNKNOWN_TEAM', 'teamId does not appear in any submitted series.');
      return;
    }
    try {
      const profile = buildMacroProfile(body.seriesList, body.teamId, body.patchFilter !== undefined ? { patchFilter: body.patchFilter } : {});
      const { source, warnings } = aggregateSource(body.seriesList);
      sendOk(res, profile, source, warnings);
    } catch (err) {
      sendEngineFailure(res, err);
    }
  });

  app.post('/api/export/brief', standardJson, (req, res) => {
    const body = parseOrReject(res, parseExportBriefRequest(req.body));
    if (body === null) return;
    const { series, currentGame, teamId } = body;
    if (!series.games.some((g) => g.number === currentGame)) {
      sendError(res, 400, 'GAME_NOT_FOUND', `Series has no game ${currentGame}.`);
      return;
    }
    if (!series.teamIds.includes(teamId)) {
      sendError(res, 400, 'UNKNOWN_TEAM', 'teamId is not one of the series teams.');
      return;
    }
    try {
      const state = buildFearlessState(series, currentGame, body.ruleset ?? HARD);
      const validation = validateDraftPrefix(state, DEFAULT_CATALOG, { allowUnknownChampions: series.source !== 'DEMO' });
      if (!validation.ok) {
        sendError(res, 400, 'INVALID_DRAFT', validation.errors.slice(0, 5).join(' '));
        return;
      }
      const recommend = recommendDraft(state, DEFAULT_CATALOG, teamId);
      const macroSeries = body.seriesList ?? [series];
      const macro = buildMacroProfile(macroSeries, teamId);
      const macroScopeLabel = macroSeries.length > 1 ? `all ${macroSeries.length} loaded series` : 'active series only';
      const markdown = formatCoachBriefMarkdown(series, macro, recommend, { state, macroScopeLabel });
      const safeSeries = series.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'series';
      sendOk(res, { markdown, filename: `riftledger-brief-${safeSeries}-g${currentGame}.md` }, series.source, validation.warnings);
    } catch (err) {
      sendEngineFailure(res, err);
    }
  });

  app.post('/api/import', importJson, (req, res) => {
    const body = parseOrReject(res, parseImportRequest(req.body));
    if (body === null) return;
    const parsed = parseUpload(body.filename, body.content);
    if (!parsed.ok) {
      sendError(res, parsed.status, parsed.code, parsed.message);
      return;
    }
    const fetchedAt = new Date(now()).toISOString();
    const adapted: AdaptResult =
      parsed.format === 'JSON'
        ? adaptSeriesState(parsed.value, { source: 'GRID_FILE', fetchedAt })
        : adaptEventsJsonl(parsed.lines, { source: 'GRID_FILE', fetchedAt });
    if (!adapted.ok) {
      sendError(res, 400, adapted.code, adapted.message);
      return;
    }
    sendOk(
      res,
      {
        series: adapted.series,
        detectedFormat: parsed.format === 'JSON' ? 'GRID_SERIES_STATE_JSON' : 'GRID_EVENTS_JSONL',
        parsedEvents: adapted.parsedEvents,
      },
      'GRID_FILE',
      adapted.warnings,
    );
  });

  app.post('/api/grid/series', standardJson, async (req, res) => {
    const body = parseOrReject(res, parseGridSeriesRequest(req.body));
    if (body === null) return;
    if (!grid.configured) {
      sendError(res, 503, 'GRID_NOT_CONFIGURED', 'Live GRID is disabled: GRID_API_KEY is not configured on the server. Demo data is not substituted.');
      return;
    }
    try {
      const fetchedAt = new Date(now()).toISOString();
      let result = await grid.fetchSeriesState(body.seriesId);
      if (result.ok && isNullSeriesPayload(result.data)) result = await grid.fetchCentralSeries(body.seriesId);
      if (!result.ok) {
        sendError(res, result.error.httpStatus, result.error.code, result.error.message);
        return;
      }
      const adapted = adaptSeriesState(result.data, { source: 'GRID_LIVE', fetchedAt });
      if (!adapted.ok) {
        sendError(res, adapted.code === 'GRID_SERIES_NOT_FOUND' ? 404 : 502, adapted.code, adapted.message);
        return;
      }
      sendOk(res, adapted.series, 'GRID_LIVE', result.cached ? [...adapted.warnings, 'Served from 15s GRID response cache.'] : adapted.warnings);
    } catch (err) {
      sendEngineFailure(res, err);
    }
  });

  app.use('/api', (_req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'Unknown API route.');
  });

  const indexHtml = path.join(config.publicDir, 'index.html');
  if (existsSync(indexHtml)) {
    app.use(express.static(config.publicDir, { index: 'index.html', fallthrough: true, maxAge: '1h' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      res.sendFile(indexHtml);
    });
  }

  app.use((_req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'Route not found.');
  });

  // Express recognises error middleware by arity, so all four parameters must stay.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const type = typeof err === 'object' && err !== null ? (err as { type?: unknown }).type : undefined;
    if (type === 'entity.too.large') {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${JSON_BODY_LIMIT_BYTES} bytes.`);
      return;
    }
    if (type === 'entity.parse.failed') {
      sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON.');
      return;
    }
    const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      sendError(res, status, 'BAD_REQUEST', 'Request could not be processed.');
      return;
    }
    console.error(`[riftledger] ${requestIdOf(res)} unhandled error: ${err instanceof Error ? err.name : typeof err}`);
    sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error.');
  });

  return app;
}
