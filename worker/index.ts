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
} from '../src/domain/schemas.js';
import type { ApiEnvelope, ApiErrorEnvelope, DataSourceKind, FearlessRuleset, Series } from '../src/domain/types.js';
import { buildFearlessState, recommendDraft, validateDraftPrefix } from '../src/engine/fearlessEngine.js';
import { buildMacroProfile, formatCoachBriefMarkdown } from '../src/engine/macroScout.js';
import { adaptEventsJsonl, adaptSeriesState, isNullSeriesPayload } from '../server/grid/adapters.js';
import { createGridClient } from '../server/grid/client.js';
import { parseUpload } from '../server/uploads/parse.js';

export type AssetsFetcher = { fetch(request: Request): Promise<Response> };
export type WorkerEnv = { ASSETS?: AssetsFetcher; GRID_API_KEY?: string; ALLOWED_ORIGIN?: string };
export type WorkerDeps = { fetchImpl?: typeof fetch; now?: () => number };

export const STANDARD_JSON_LIMIT_BYTES = 1024 * 1024;
export const JSON_BODY_LIMIT_BYTES = UPLOAD_LIMITS.MAX_BYTES * 2 + 64 * 1024;
const GRID_TIMEOUT_MS = 8000;
const HARD: FearlessRuleset = { mode: 'HARD' };
const STL_UNAVAILABLE = 'The edge deployment has no local STL_DATA_DIR disk. Local GRID starter data is unavailable; demo data is never substituted.';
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

function sendOk<T>(data: T, source: DataSourceKind, warnings: readonly string[] = []): Response {
  const body: ApiEnvelope<T> = { ok: true, data, source, warnings, fetchedAt: new Date().toISOString() };
  return Response.json(body);
}

function sendError(requestId: string, status: number, code: string, message: string): Response {
  const body: ApiErrorEnvelope = { ok: false, code, message, requestId };
  return Response.json(body, { status });
}

function engineFailure(requestId: string, err: unknown): Response {
  if (err instanceof Error && err.constructor === Error) {
    return sendError(requestId, 400, 'ENGINE_REJECTED', err.message.slice(0, 300));
  }
  console.error(JSON.stringify({ name: err instanceof Error ? err.name : typeof err }));
  return sendError(requestId, 500, 'INTERNAL_ERROR', 'The engine failed to process this request.');
}

function aggregateSource(list: readonly Series[]): { source: DataSourceKind; warnings: string[] } {
  const kinds = new Set(list.map((s) => s.source));
  const source: DataSourceKind = kinds.has('DEMO') ? 'DEMO' : kinds.has('GRID_FILE') ? 'GRID_FILE' : 'GRID_LIVE';
  return { source, warnings: kinds.size > 1 ? [`Mixed data sources (${[...kinds].sort().join(', ')}); labelled as ${source}.`] : [] };
}

function allowedOrigin(request: Request, env: WorkerEnv): string | null {
  const origin = request.headers.get('Origin');
  const configured = env.ALLOWED_ORIGIN?.trim();
  return configured !== undefined && configured.length > 0 && configured === origin ? origin : null;
}

function secureResponse(response: Response, request: Request, env: WorkerEnv, requestId: string): Response {
  const secured = new Response(response.body, response);
  secured.headers.set('X-Request-Id', requestId);
  secured.headers.set('X-Content-Type-Options', 'nosniff');
  secured.headers.set('X-Frame-Options', 'DENY');
  secured.headers.set('Referrer-Policy', 'no-referrer');
  secured.headers.set('Content-Security-Policy', CSP);
  secured.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  if (new URL(request.url).pathname.startsWith('/api/')) secured.headers.set('Cache-Control', 'no-store');
  const origin = allowedOrigin(request, env);
  if (origin !== null) {
    secured.headers.set('Access-Control-Allow-Origin', origin);
    secured.headers.append('Vary', 'Origin');
    secured.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    secured.headers.set('Access-Control-Allow-Headers', 'Content-Type');
    secured.headers.set('Access-Control-Max-Age', '600');
  }
  return secured;
}

type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

async function readJsonBody(request: Request, limit: number, requestId: string): Promise<JsonBody> {
  // Match the Express error envelope, which reports the import ceiling for either parser.
  const tooLarge = (): JsonBody => ({
    ok: false,
    response: sendError(requestId, 413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${JSON_BODY_LIMIT_BYTES} bytes.`),
  });
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > limit) {
    await request.body?.cancel().catch(() => undefined);
    return tooLarge();
  }
  if (request.body === null) return { ok: true, value: {} };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return { ok: true, value: {} };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Express's default strict JSON parser accepts only objects and arrays.
    if (!/^[\s]*[\[{]/u.test(text)) throw new SyntaxError('Invalid JSON root');
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false, response: sendError(requestId, 400, 'INVALID_JSON', 'Request body is not valid JSON.') };
  }
}

async function routeRequest(request: Request, env: WorkerEnv, deps: WorkerDeps, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const now = deps.now ?? Date.now;
  const apiKey = env.GRID_API_KEY?.trim() || null;
  if (request.method === 'OPTIONS' && allowedOrigin(request, env) !== null) return new Response(null, { status: 204 });
  if (request.method === 'GET' && pathname === '/healthz') {
    return Response.json({ ok: true, service: 'riftledger', mode: apiKey !== null ? 'live' : 'demo', hasGridKey: apiKey !== null, hasStlDataDir: false });
  }
  if (request.method === 'GET' && pathname === '/api/demo') {
    return sendOk({ seriesList: DEMO_SERIES, catalog: DEFAULT_CATALOG, sampleGridJson: SAMPLE_GRID_STATE_JSON, sampleGridJsonl: SAMPLE_GRID_EVENTS_JSONL }, 'DEMO', DEMO_WARNINGS);
  }
  if (request.method === 'GET' && pathname === '/api/stl/series') {
    const parsed = StlListQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
    return sendError(requestId, 503, 'STL_DATA_NOT_CONFIGURED', STL_UNAVAILABLE);
  }
  if (request.method === 'POST' && [
    '/api/recommend', '/api/macro', '/api/export/brief', '/api/import', '/api/grid/series', '/api/stl/load',
  ].includes(pathname)) {
    const json = await readJsonBody(request, pathname === '/api/import' ? JSON_BODY_LIMIT_BYTES : STANDARD_JSON_LIMIT_BYTES, requestId);
    if (!json.ok) return json.response;
    switch (pathname) {
      case '/api/recommend': {
        const parsed = parseRecommendRequest(json.value);
        if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
        const body = parsed.data;
        const { series, currentGame } = body;
        if (!series.games.some((g) => g.number === currentGame)) return sendError(requestId, 400, 'GAME_NOT_FOUND', `Series has no game ${currentGame}.`);
        if (body.teamId !== undefined && !series.teamIds.includes(body.teamId)) return sendError(requestId, 400, 'UNKNOWN_TEAM', 'teamId is not one of the series teams.');
        try {
          const state = buildFearlessState(series, currentGame, body.ruleset ?? HARD);
          const validation = validateDraftPrefix(state, DEFAULT_CATALOG, { allowUnknownChampions: series.source !== 'DEMO' });
          if (!validation.ok) return sendError(requestId, 400, 'INVALID_DRAFT', validation.errors.slice(0, 5).join(' '));
          return sendOk(recommendDraft(state, DEFAULT_CATALOG, body.teamId), series.source, validation.warnings);
        } catch (err) {
          return engineFailure(requestId, err);
        }
      }
      case '/api/macro': {
        const parsed = parseMacroRequest(json.value);
        if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
        const body = parsed.data;
        if (!body.seriesList.some((s) => s.teamIds.includes(body.teamId))) return sendError(requestId, 400, 'UNKNOWN_TEAM', 'teamId does not appear in any submitted series.');
        try {
          const profile = buildMacroProfile(body.seriesList, body.teamId, body.patchFilter !== undefined ? { patchFilter: body.patchFilter } : {});
          const { source, warnings } = aggregateSource(body.seriesList);
          return sendOk(profile, source, warnings);
        } catch (err) {
          return engineFailure(requestId, err);
        }
      }
      case '/api/export/brief': {
        const parsed = parseExportBriefRequest(json.value);
        if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
        const body = parsed.data;
        const { series, currentGame, teamId } = body;
        if (!series.games.some((g) => g.number === currentGame)) return sendError(requestId, 400, 'GAME_NOT_FOUND', `Series has no game ${currentGame}.`);
        if (!series.teamIds.includes(teamId)) return sendError(requestId, 400, 'UNKNOWN_TEAM', 'teamId is not one of the series teams.');
        try {
          const state = buildFearlessState(series, currentGame, body.ruleset ?? HARD);
          const validation = validateDraftPrefix(state, DEFAULT_CATALOG, { allowUnknownChampions: series.source !== 'DEMO' });
          if (!validation.ok) return sendError(requestId, 400, 'INVALID_DRAFT', validation.errors.slice(0, 5).join(' '));
          const recommend = recommendDraft(state, DEFAULT_CATALOG, teamId);
          const macroSeries = body.seriesList ?? [series];
          const macro = buildMacroProfile(macroSeries, teamId);
          const macroScopeLabel = macroSeries.length > 1 ? `all ${macroSeries.length} loaded series` : 'active series only';
          const markdown = formatCoachBriefMarkdown(series, macro, recommend, { state, macroScopeLabel });
          const safeSeries = series.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'series';
          return sendOk({ markdown, filename: `riftledger-brief-${safeSeries}-g${currentGame}.md` }, series.source, validation.warnings);
        } catch (err) {
          return engineFailure(requestId, err);
        }
      }
      case '/api/import': {
        const body = parseImportRequest(json.value);
        if (!body.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(body.error));
        const parsed = parseUpload(body.data.filename, body.data.content);
        if (!parsed.ok) return sendError(requestId, parsed.status, parsed.code, parsed.message);
        const fetchedAt = new Date(now()).toISOString();
        const adapted = parsed.format === 'JSON'
          ? adaptSeriesState(parsed.value, { source: 'GRID_FILE', fetchedAt })
          : adaptEventsJsonl(parsed.lines, { source: 'GRID_FILE', fetchedAt });
        if (!adapted.ok) return sendError(requestId, 400, adapted.code, adapted.message);
        return sendOk({ series: adapted.series, detectedFormat: parsed.format === 'JSON' ? 'GRID_SERIES_STATE_JSON' : 'GRID_EVENTS_JSONL', parsedEvents: adapted.parsedEvents }, 'GRID_FILE', adapted.warnings);
      }
      case '/api/grid/series': {
        const parsed = parseGridSeriesRequest(json.value);
        if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
        if (apiKey === null) return sendError(requestId, 503, 'GRID_NOT_CONFIGURED', 'Live GRID is disabled: GRID_API_KEY is not configured on the server. Demo data is not substituted.');
        // Request-local client: its response cache and credentials never cross request boundaries.
        const grid = createGridClient({ apiKey, ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}), now, timeoutMs: GRID_TIMEOUT_MS });
        try {
          const fetchedAt = new Date(now()).toISOString();
          let result = await grid.fetchSeriesState(parsed.data.seriesId);
          if (result.ok && isNullSeriesPayload(result.data)) result = await grid.fetchCentralSeries(parsed.data.seriesId);
          if (!result.ok) return sendError(requestId, result.error.httpStatus, result.error.code, result.error.message);
          const adapted = adaptSeriesState(result.data, { source: 'GRID_LIVE', fetchedAt });
          if (!adapted.ok) return sendError(requestId, adapted.code === 'GRID_SERIES_NOT_FOUND' ? 404 : 502, adapted.code, adapted.message);
          return sendOk(adapted.series, 'GRID_LIVE', result.cached ? [...adapted.warnings, 'Served from 15s GRID response cache.'] : adapted.warnings);
        } catch (err) {
          return engineFailure(requestId, err);
        }
      }
      case '/api/stl/load': {
        const parsed = StlLoadRequestSchema.safeParse(json.value);
        if (!parsed.success) return sendError(requestId, 400, 'VALIDATION_FAILED', describeZodError(parsed.error));
        return sendError(requestId, 503, 'STL_DATA_NOT_CONFIGURED', STL_UNAVAILABLE);
      }
    }
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) return sendError(requestId, 404, 'NOT_FOUND', 'Unknown API route.');
  if ((request.method === 'GET' || request.method === 'HEAD') && env.ASSETS !== undefined) return env.ASSETS.fetch(request);
  return sendError(requestId, 404, 'NOT_FOUND', 'Route not found.');
}

export async function handleWorkerRequest(request: Request, env: WorkerEnv, deps: WorkerDeps = {}): Promise<Response> {
  const requestId = crypto.randomUUID();
  // Cloudflare WAF/rate-limit rules replace the server's in-memory per-IP limiter at the edge.
  try {
    const response = await routeRequest(request, env, deps, requestId);
    return secureResponse(response, request, env, requestId);
  } catch (err) {
    console.error(JSON.stringify({ name: err instanceof Error ? err.name : typeof err }));
    return secureResponse(sendError(requestId, 500, 'INTERNAL_ERROR', 'Internal server error.'), request, env, requestId);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
};
