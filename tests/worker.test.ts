import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CATALOG } from '../src/data/champions.js';
import { DEMO_SERIES, DEMO_WARNINGS, SAMPLE_GRID_STATE, SAMPLE_GRID_STATE_JSON } from '../src/data/fixtures/demoSeries.js';
import { GRID_ALLOWLIST } from '../src/domain/constants.js';
import type { ApiEnvelope, MacroProfile, RecommendResponse, Series } from '../src/domain/types.js';
import * as fearlessEngine from '../src/engine/fearlessEngine.js';
import { JSON_BODY_LIMIT_BYTES as SERVER_JSON_BODY_LIMIT_BYTES, STANDARD_JSON_LIMIT_BYTES as SERVER_STANDARD_JSON_LIMIT_BYTES } from '../server/routes.js';
import worker, { handleWorkerRequest, JSON_BODY_LIMIT_BYTES, STANDARD_JSON_LIMIT_BYTES, type WorkerDeps, type WorkerEnv } from '../worker/index.js';

const BASE_URL = 'https://riftledger.example';
const GRID_KEY = 'worker-test-key-DO-NOT-LEAK';

function seriesById(id: string): Series {
  const series = DEMO_SERIES.find((s) => s.id === id);
  if (series === undefined) throw new Error(`Missing fixture ${id}`);
  return series;
}

function get(path: string, env: WorkerEnv = {}, deps: WorkerDeps = {}): Promise<Response> {
  return handleWorkerRequest(new Request(`${BASE_URL}${path}`), env, deps);
}

function post(path: string, body: unknown, env: WorkerEnv = {}, deps: WorkerDeps = {}): Promise<Response> {
  return handleWorkerRequest(new Request(`${BASE_URL}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env, deps);
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ ok: false, code, requestId: response.headers.get('X-Request-Id') });
}

afterEach(() => vi.restoreAllMocks());

describe('Worker health and demo', () => {
  it('reports demo mode for absent or whitespace-only keys', async () => {
    for (const env of [{}, { GRID_API_KEY: '  ' }]) {
      const response = await get('/healthz', env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, service: 'riftledger', mode: 'demo', hasGridKey: false, hasStlDataDir: false });
    }
  });

  it('reports live mode without exposing credentials through the default entrypoint', async () => {
    const response = await worker.fetch(new Request(`${BASE_URL}/healthz`), { GRID_API_KEY: ` ${GRID_KEY} ` });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: true, service: 'riftledger', mode: 'live', hasGridKey: true, hasStlDataDir: false });
    expect(text).not.toContain(GRID_KEY);
  });

  it('returns the DEMO envelope and catalog', async () => {
    const response = await get('/api/demo');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, source: 'DEMO', warnings: DEMO_WARNINGS, fetchedAt: expect.any(String),
      data: { seriesList: DEMO_SERIES, catalog: DEFAULT_CATALOG, sampleGridJson: SAMPLE_GRID_STATE_JSON, sampleGridJsonl: expect.any(String) },
    });
  });
});

describe('Worker engine routes', () => {
  it('recommends legal champions from the demo series', async () => {
    const series = seriesById('demo-c9-fly-bo5');
    const response = await post('/api/recommend', { series, currentGame: 4, ruleset: { mode: 'HARD' } });
    expect(response.status).toBe(200);
    const envelope: ApiEnvelope<RecommendResponse> = await response.json();
    expect(envelope.source).toBe('DEMO');
    expect(envelope.data.recommendations.length).toBeGreaterThan(0);
    const state = fearlessEngine.buildFearlessState(series, 4);
    const unavailable = new Set([...state.lockedChampionIds, ...(series.games[3]?.draft.map((a) => a.championId) ?? [])]);
    expect(envelope.data.recommendations.every((rec) => !unavailable.has(rec.championId))).toBe(true);
  });

  it('rejects invalid recommendation bodies', async () => {
    await expectError(await post('/api/recommend', { currentGame: 4 }), 400, 'VALIDATION_FAILED');
  });

  it('keeps game, team, and fearless validation errors', async () => {
    const series = seriesById('demo-c9-fly-bo5');
    await expectError(await post('/api/recommend', { series, currentGame: 5 }), 400, 'GAME_NOT_FOUND');
    await expectError(await post('/api/recommend', { series, currentGame: 4, teamId: 'outsider' }), 400, 'UNKNOWN_TEAM');
    const locked = series.games[0]?.draft.find((a) => a.kind === 'PICK')?.championId ?? 'azir';
    const tampered = { ...series, games: series.games.map((g) => g.number === 4 ? { ...g, draft: g.draft.map((a, i) => i === 0 ? { ...a, championId: locked } : a) } : g) };
    await expectError(await post('/api/recommend', { series: tampered, currentGame: 4 }), 400, 'INVALID_DRAFT');
  });

  it('builds a macro profile with honest source and sample count', async () => {
    const response = await post('/api/macro', { seriesList: DEMO_SERIES, teamId: 'c9' });
    expect(response.status).toBe(200);
    const envelope: ApiEnvelope<MacroProfile> = await response.json();
    expect(envelope.source).toBe('DEMO');
    expect(envelope.data.teamId).toBe('c9');
    expect(envelope.data.sampleGames).toBeGreaterThanOrEqual(9);
    await expectError(await post('/api/macro', { seriesList: DEMO_SERIES, teamId: 'outsider' }), 400, 'UNKNOWN_TEAM');
  });

  it('exports markdown honoring the requested game, ruleset, team, and series scope', async () => {
    const response = await post('/api/export/brief', {
      series: seriesById('demo-c9-tl-bo5'), seriesList: DEMO_SERIES, currentGame: 2, ruleset: { mode: 'NONE' }, teamId: 'tl',
    });
    expect(response.status).toBe(200);
    const envelope: ApiEnvelope<{ markdown: string; filename: string }> = await response.json();
    expect(envelope.data.filename).toBe('riftledger-brief-demo-c9-tl-bo5-g2.md');
    expect(envelope.data.markdown).toContain('Game 2; NONE rules. Locked champions: none.');
    expect(envelope.data.markdown).toContain('all 3 loaded series');
  });

  it('bounds plain engine rejections to 300 characters', async () => {
    vi.spyOn(fearlessEngine, 'buildFearlessState').mockImplementationOnce(() => { throw new Error('x'.repeat(400)); });
    const response = await post('/api/recommend', { series: seriesById('demo-c9-fly-bo5'), currentGame: 4 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'ENGINE_REJECTED', message: 'x'.repeat(300) });
  });

  it('hides unexpected engine errors and logs only the error name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(fearlessEngine, 'buildFearlessState').mockImplementationOnce(() => { throw new TypeError(GRID_KEY); });
    const response = await post('/api/recommend', { series: seriesById('demo-c9-fly-bo5'), currentGame: 4 });
    await expectError(response, 500, 'INTERNAL_ERROR');
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ name: 'TypeError' }));
  });
});

describe('Worker body boundaries and imports', () => {
  it('keeps both JSON limits equal to the server exports', () => {
    expect(STANDARD_JSON_LIMIT_BYTES).toBe(SERVER_STANDARD_JSON_LIMIT_BYTES);
    expect(JSON_BODY_LIMIT_BYTES).toBe(SERVER_JSON_BODY_LIMIT_BYTES);
  });

  it('imports GRID state with GRID_FILE provenance', async () => {
    const response = await post('/api/import', { filename: 'sample.json', content: SAMPLE_GRID_STATE_JSON }, {}, { now: () => 1234567890000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, source: 'GRID_FILE', data: { detectedFormat: 'GRID_SERIES_STATE_JSON', series: { source: 'GRID_FILE', games: expect.any(Array), fetchedAt: new Date(1234567890000).toISOString() } },
    });
  });

  it('accepts import JSON larger than 1 MiB below the import ceiling', async () => {
    const body = { filename: 'padded.json', content: SAMPLE_GRID_STATE_JSON + ' '.repeat(STANDARD_JSON_LIMIT_BYTES) };
    const bytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    expect(bytes).toBeGreaterThan(STANDARD_JSON_LIMIT_BYTES);
    expect(bytes).toBeLessThan(JSON_BODY_LIMIT_BYTES);
    const response = await post('/api/import', body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, source: 'GRID_FILE' });
  });

  it.each(['{"series":', 'null', '"text"', '   '])('rejects malformed or non-object JSON: %s', async (body) => {
    const response = await handleWorkerRequest(new Request(`${BASE_URL}/api/recommend`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), {});
    await expectError(response, 400, 'INVALID_JSON');
  });

  it('rejects invalid UTF-8 with INVALID_JSON', async () => {
    const response = await handleWorkerRequest(new Request(`${BASE_URL}/api/recommend`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: new Uint8Array([0x7b, 0xff, 0x7d]),
    }), {});
    await expectError(response, 400, 'INVALID_JSON');
  });

  it('treats an empty body as an empty object before validation', async () => {
    await expectError(await handleWorkerRequest(new Request(`${BASE_URL}/api/recommend`, { method: 'POST' }), {}), 400, 'VALIDATION_FAILED');
  });

  it('cancels an oversized stream before the producer reaches its end', async () => {
    let produced = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
        if (produced === 100) controller.close();
      },
      cancel() { cancelled = true; },
    });
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stream, duplex: 'half' };
    const response = await handleWorkerRequest(new Request(`${BASE_URL}/api/recommend`, init), {});
    await expectError(response, 413, 'PAYLOAD_TOO_LARGE');
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThanOrEqual(18);
  });

  it('short-circuits excessive Content-Length and cancels the body', async () => {
    const cancel = vi.fn();
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', headers: { 'Content-Length': String(STANDARD_JSON_LIMIT_BYTES + 1) },
      body: new ReadableStream<Uint8Array>({ cancel }), duplex: 'half',
    };
    await expectError(await handleWorkerRequest(new Request(`${BASE_URL}/api/recommend`, init), {}), 413, 'PAYLOAD_TOO_LARGE');
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('Worker GRID and STL boundaries', () => {
  it('validates GRID ids before reporting a missing key', async () => {
    await expectError(await post('/api/grid/series', { seriesId: '../etc' }), 400, 'VALIDATION_FAILED');
    await expectError(await post('/api/grid/series', { seriesId: 'sample-0001' }), 503, 'GRID_NOT_CONFIGURED');
  });

  it('fetches live GRID through the allowlist without exposing the key', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(SAMPLE_GRID_STATE));
    const response = await post('/api/grid/series', { seriesId: 'sample-0001' }, { GRID_API_KEY: ` ${GRID_KEY} ` }, { fetchImpl });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(GRID_KEY);
    expect(JSON.parse(text)).toMatchObject({ ok: true, source: 'GRID_LIVE', data: { source: 'GRID_LIVE' } });
    const call = fetchImpl.mock.calls[0];
    expect(call?.[0]).toBe(GRID_ALLOWLIST.SERIES_STATE);
    expect(call?.[1]?.redirect).toBe('error');
    expect(new Headers(call?.[1]?.headers).get('x-api-key')).toBe(GRID_KEY);
  });

  it('falls back to Central Data only for a null Series State', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { seriesState: null } }))
      .mockResolvedValueOnce(Response.json({ data: { series: SAMPLE_GRID_STATE.data.seriesState } }));
    const response = await post('/api/grid/series', { seriesId: 'sample-0001' }, { GRID_API_KEY: GRID_KEY }, { fetchImpl });
    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([GRID_ALLOWLIST.SERIES_STATE, GRID_ALLOWLIST.CENTRAL_DATA]);
  });

  it('preserves upstream failure codes and redacts GraphQL error credentials', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ errors: [{ message: `Credentials ${GRID_KEY}` }] }));
    const response = await post('/api/grid/series', { seriesId: 'sample-0001' }, { GRID_API_KEY: GRID_KEY }, { fetchImpl });
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(JSON.parse(text)).toMatchObject({ ok: false, code: 'GRID_UPSTREAM' });
    expect(text).not.toContain(GRID_KEY);
  });

  it('does not share GRID clients or credentials between requests', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(SAMPLE_GRID_STATE));
    for (const key of ['request-one-key', 'request-two-key']) {
      expect((await post('/api/grid/series', { seriesId: 'sample-0001' }, { GRID_API_KEY: key }, { fetchImpl })).status).toBe(200);
    }
    expect(fetchImpl.mock.calls.map((call) => new Headers(call[1]?.headers).get('x-api-key'))).toEqual(['request-one-key', 'request-two-key']);
  });

  it('validates STL queries before reporting unavailable local disk', async () => {
    await expectError(await get('/api/stl/series?limit=201'), 400, 'VALIDATION_FAILED');
    const response = await get('/api/stl/series?limit=10&team=Cloud9');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'STL_DATA_NOT_CONFIGURED', message: expect.stringContaining('no local STL_DATA_DIR disk') });
  });

  it('validates STL load ids before reporting unavailable local disk', async () => {
    await expectError(await post('/api/stl/load', { seriesId: '../etc' }), 400, 'VALIDATION_FAILED');
    await expectError(await post('/api/stl/load', { seriesId: 'sample-0001' }), 503, 'STL_DATA_NOT_CONFIGURED');
  });
});

describe('Worker routing and response headers', () => {
  it('returns API 404s for unknown paths and wrong methods', async () => {
    for (const response of [await get('/api/missing'), await get('/api/recommend'), await post('/api/demo', {})]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Unknown API route.' });
    }
  });

  it('sets all security headers on both success and error responses', async () => {
    for (const response of [await get('/api/demo'), await get('/api/missing'), await get('/healthz')]) {
      expect(response.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
      expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    }
    expect((await get('/api/demo')).headers.get('Cache-Control')).toBe('no-store');
  });

  it('answers allowed preflights with exact-origin CORS and denies other origins', async () => {
    for (const origin of ['https://coach.example', 'https://coach.example.evil', 'https://evil.example']) {
      const response = await handleWorkerRequest(new Request(`${BASE_URL}/api/demo`, { method: 'OPTIONS', headers: { Origin: origin } }), { ALLOWED_ORIGIN: ' https://coach.example ' });
      if (origin === 'https://coach.example') {
        expect(response.status).toBe(204);
        expect(await response.text()).toBe('');
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
        expect(response.headers.get('Vary')).toBe('Origin');
        expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
        expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
        expect(response.headers.get('Access-Control-Max-Age')).toBe('600');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      } else {
        expect(response.status).toBe(404);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
      }
    }
    const unset = await handleWorkerRequest(new Request(`${BASE_URL}/healthz`, { headers: { Origin: 'https://coach.example' } }), {});
    expect(unset.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('passes GET and HEAD to ASSETS with security headers and preserves asset metadata', async () => {
    const fetchAssets = vi.fn(async (request: Request) => new Response(request.method === 'HEAD' ? null : '<html>RiftLedger</html>', {
      status: 200, headers: { 'Content-Type': 'text/html', ETag: 'asset-version', Vary: 'Accept-Encoding' },
    }));
    for (const method of ['GET', 'HEAD']) {
      const request = new Request(`${BASE_URL}/scouting`, { method, headers: { Origin: 'https://coach.example' } });
      const response = await handleWorkerRequest(request, { ASSETS: { fetch: fetchAssets }, ALLOWED_ORIGIN: 'https://coach.example' });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(method === 'HEAD' ? '' : '<html>RiftLedger</html>');
      expect(response.headers.get('ETag')).toBe('asset-version');
      expect(response.headers.get('Vary')).toBe('Accept-Encoding, Origin');
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(fetchAssets).toHaveBeenCalledWith(request);
    }
  });

  it('returns a route 404 when ASSETS is absent or a non-API method cannot serve assets', async () => {
    await expectError(await get('/scouting'), 404, 'NOT_FOUND');
    const fetchAssets = vi.fn(async () => new Response('asset'));
    const response = await post('/scouting', {}, { ASSETS: { fetch: fetchAssets } });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ message: 'Route not found.' });
    expect(fetchAssets).not.toHaveBeenCalled();
  });

  it('contains unexpected throws without leaking stacks or secrets', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await get('/scouting', { ASSETS: { async fetch() { throw new TypeError(GRID_KEY); } } });
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
    expect(text).not.toContain(GRID_KEY);
    expect(text).not.toContain('stack');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ name: 'TypeError' }));
  });
});
