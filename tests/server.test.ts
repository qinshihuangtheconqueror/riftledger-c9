import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CATALOG } from '../src/data/champions.js';
import { SAMPLE_GRID_EVENTS_JSONL, SAMPLE_GRID_STATE, SAMPLE_GRID_STATE_JSON } from '../src/data/fixtures/demoSeries.js';
import { DRAFT_SEQUENCE, GRID_ALLOWLIST, ROLES, UPLOAD_LIMITS } from '../src/domain/constants.js';
import type { ApiEnvelope, ApiErrorEnvelope, ChampionCatalog, MacroProfile, RecommendResponse, Series } from '../src/domain/types.js';
import { buildFearlessState, validateDraftPrefix } from '../src/engine/fearlessEngine.js';
import { createServer, type RunningServer } from '../server/index.js';
import { measureJsonDepth } from '../server/uploads/parse.js';

const GRID_KEY = 'test-grid-key-DO-NOT-LEAK-9f3a1c';
const GENEROUS = { windowMs: 60_000, api: 10_000, import: 10_000, grid: 10_000 };
const NO_STATIC = { publicDir: '__riftledger_no_static__' };

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type DemoPayload = { seriesList: Series[]; catalog: ChampionCatalog; sampleGridJson: string; sampleGridJsonl: string };

const responseTexts: string[] = [];
const consoleLines: string[] = [];

async function call(base: string, path: string, init: RequestInit = {}): Promise<Reply> {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  responseTexts.push(text);
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
  call(base, path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const ok = <T>(r: Reply): ApiEnvelope<T> => r.json as ApiEnvelope<T>;
const err = (r: Reply): ApiErrorEnvelope => r.json as ApiErrorEnvelope;

type FetchCall = { url: string; init: RequestInit | undefined };
const fetchCalls: FetchCall[] = [];
type MockMode = 'sample' | 'null-state' | 'http-500' | 'partial-error' | 'late-key-error' | 'timeout' | 'huge';
let mockMode: MockMode = 'sample';

const mockFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  fetchCalls.push({ url, init });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  switch (mockMode) {
    case 'null-state':
      return url === GRID_ALLOWLIST.SERIES_STATE ? json({ data: { seriesState: null } }) : json({ data: { series: SAMPLE_GRID_STATE.data.seriesState } });
    case 'http-500':
      return new Response(`upstream exploded for key ${GRID_KEY}`, { status: 500 });
    case 'partial-error':
      return json({ data: { seriesState: { id: 'partial-1', games: [{ sequenceNumber: 1, finished: true, draftActions: null, teams: [] }] } }, errors: [{ message: 'draftActions unavailable' }] });
    case 'late-key-error':
      return json({ data: null, errors: [{ message: `${'x'.repeat(190)}${GRID_KEY}` }] });
    case 'timeout':
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    case 'huge':
      return new Response('x'.repeat(3 * 1024 * 1024), { status: 200 });
    default:
      return json(SAMPLE_GRID_STATE);
  }
};

let demo: RunningServer;
let live: RunningServer;
let demoPayload: DemoPayload;

beforeAll(async () => {
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
  demo = await createServer({ port: 0, host: '127.0.0.1', config: { gridApiKey: null, stlDataDir: null, allowedOrigin: 'https://coach.example', rateLimits: GENEROUS, ...NO_STATIC } });
  live = await createServer({ port: 0, host: '127.0.0.1', config: { gridApiKey: GRID_KEY, stlDataDir: null, allowedOrigin: null, rateLimits: GENEROUS, ...NO_STATIC }, fetchImpl: mockFetch });
  const res = await call(demo.url, '/api/demo');
  demoPayload = ok<DemoPayload>(res).data;
});

afterAll(async () => {
  await demo.close();
  await live.close();
  vi.restoreAllMocks();
});

const findSeries = (id: string): Series => {
  const s = demoPayload.seriesList.find((x) => x.id === id);
  if (s === undefined) throw new Error(`missing fixture ${id}`);
  return s;
};

describe('GET /healthz', () => {
  it('reports demo mode without secrets', async () => {
    const r = await call(demo.url, '/healthz');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, service: 'riftledger', mode: 'demo', hasGridKey: false, hasStlDataDir: false });
  });

  it('reports live mode as a boolean only', async () => {
    const r = await call(live.url, '/healthz');
    expect(r.json).toEqual({ ok: true, service: 'riftledger', mode: 'live', hasGridKey: true, hasStlDataDir: false });
    expect(r.text).not.toContain(GRID_KEY);
  });

  it('sets security headers and hides x-powered-by', async () => {
    const r = await call(demo.url, '/healthz');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('x-powered-by')).toBeNull();
    expect(r.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('CORS', () => {
  it('echoes only an exact allowed origin', async () => {
    const allowed = await call(demo.url, '/healthz', { headers: { Origin: 'https://coach.example' } });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://coach.example');
    const denied = await call(demo.url, '/healthz', { headers: { Origin: 'https://evil.example' } });
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    const none = await call(live.url, '/healthz', { headers: { Origin: 'https://coach.example' } });
    expect(none.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('local starter HTTP API', () => {
  let root: string;
  let local: RunningServer;
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'riftledger-stl-http-'));
    await mkdir(path.join(root, 'lol')); await mkdir(path.join(root, 'meta'));
    await writeFile(path.join(root, 'lol', 'series.csv'), 'series_id,event,stage,scheduled_start,teams,file\n001,Test Cup,Final,2026-01-01,Cloud9 vs Opponent,ignored.zst\n');
    await writeFile(path.join(root, 'meta', 'games.csv'), 'title,series_id,game_id,game_number,patch,started_at,finished,winner_team_id,team1_id,team1_name,team1_side,team2_id,team2_name,team2_side,session,session_valid\nlol,001,g1,1,26.1,2026-01-01T00:00:00Z,true,01,01,Cloud9,blue,02,Opponent,red,s1,true\n');
    await writeFile(path.join(root, 'meta', 'rosters.csv'), 'title,series_id,game_id,team_id,player_id,player_name,character_id,character_name,session\nlol,001,g1,01,007,Player,266,Aatrox,s1\n');
    local = await createServer({ port: 0, host: '127.0.0.1', config: { gridApiKey: null, stlDataDir: root, rateLimits: GENEROUS, ...NO_STATIC } });
  });
  afterAll(async () => { await local.close(); await rm(root, { recursive: true, force: true }); });

  it('reports the configured boolean without leaking the directory', async () => {
    const r = await call(local.url, '/healthz');
    expect(r.json).toMatchObject({ hasStlDataDir: true });
    expect(r.text).not.toContain(root);
    expect(JSON.stringify(local.config)).not.toContain(root);
  });
  it('returns 503 envelopes when unset, for both endpoints', async () => {
    for (const r of [await call(demo.url, '/api/stl/series'), await post(demo.url, '/api/stl/load', { seriesId: '001' })]) {
      expect(r.status).toBe(503); expect(err(r).code).toBe('STL_DATA_NOT_CONFIGURED');
      expect(err(r).requestId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
  it('returns 503 for a missing directory without leaking the path', async () => {
    const missing = await createServer({ port: 0, host: '127.0.0.1', config: { stlDataDir: path.join(root, 'missing'), ...NO_STATIC } });
    try {
      const list = await call(missing.url, '/api/stl/series');
      const load = await post(missing.url, '/api/stl/load', { seriesId: '001' });
      expect(list.status).toBe(503); expect(load.status).toBe(503);
      expect(list.text + load.text).not.toContain(root);
    } finally { await missing.close(); }
  });
  it('lists exact contract fields with GRID_FILE provenance', async () => {
    const r = await call(local.url, '/api/stl/series?team=CLOUD&event=cup&limit=1');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, source: 'GRID_FILE', data: { items: [{ seriesId: '001', event: 'Test Cup', stage: 'Final', scheduledStart: '2026-01-01', teams: 'Cloud9 vs Opponent', gameCount: 1, validGameCount: 1, hasFeedFile: false }] } });
    expect(r.text).not.toContain(root);
  });
  it('loads a series with an explicit CSV-only warning', async () => {
    const r = await post(local.url, '/api/stl/load', { seriesId: '001' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, source: 'GRID_FILE', data: { series: { source: 'GRID_FILE', teamIds: ['01', '02'] }, usedFeedStream: false, parsedEvents: 0 } });
    expect(ok<unknown>(r).warnings.join(' ')).toContain('meta/games.csv');
    expect(r.text).not.toContain(root);
  });
  it('returns 404 for an unknown series', async () => {
    const r = await post(local.url, '/api/stl/load', { seriesId: 'missing' });
    expect(r.status).toBe(404); expect(err(r).code).toBe('STL_SERIES_NOT_FOUND');
  });
  it('rejects traversal, extra body fields and invalid limits with 400', async () => {
    for (const body of [{ seriesId: '../x' }, { seriesId: '001', path: root }, {}]) {
      const r = await post(local.url, '/api/stl/load', body);
      expect(r.status).toBe(400); expect(err(r).code).toBe('VALIDATION_FAILED');
      expect(r.text).not.toContain(root);
    }
    for (const query of ['limit=0', 'limit=201', 'limit=no', 'team[]=x']) {
      const r = await call(local.url, `/api/stl/series?${query}`);
      expect(r.status).toBe(400); expect(err(r).code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('GET /api/demo', () => {
  it('returns three DEMO series, the catalog and GRID samples', async () => {
    const r = await call(demo.url, '/api/demo');
    const env = ok<DemoPayload>(r);
    expect(r.status).toBe(200);
    expect(env.ok).toBe(true);
    expect(env.source).toBe('DEMO');
    expect(env.warnings.length).toBeGreaterThan(0);
    expect(env.data.seriesList.map((s) => s.id)).toEqual(['demo-c9-fly-bo5', 'demo-c9-tl-bo5', 'demo-c9-g2-bo5']);
    expect(env.data.seriesList.every((s) => s.source === 'DEMO' && s.title.includes('DEMO'))).toBe(true);
    expect(env.data.catalog.champions).toHaveLength(60);
    expect(env.data.sampleGridJson.length).toBeGreaterThan(100);
    expect(env.data.sampleGridJsonl.split('\n').length).toBeGreaterThan(20);
  });

  it('every game is a legal Hard Fearless prefix and finished games are complete 20-slot drafts', () => {
    for (const series of demoPayload.seriesList) {
      for (const game of series.games) {
        const state = buildFearlessState(series, game.number, { mode: 'HARD' });
        const validation = validateDraftPrefix(state, DEFAULT_CATALOG);
        expect(validation.errors, `${game.id}`).toEqual([]);
        expect(validation.ok).toBe(true);
        game.draft.forEach((action, i) => {
          expect(action.slot).toBe(i);
          expect(action.kind).toBe(DRAFT_SEQUENCE[i]?.kind);
        });
        if (game.status === 'FINISHED') {
          expect(game.draft).toHaveLength(20);
          expect(game.winnerTeamId).not.toBeNull();
          expect(game.objectives.length).toBeGreaterThan(5);
          expect(game.jungleEvents?.some((e) => e.kind === 'WARD_PRE_OBJ' && (e.leadTimeSec ?? 0) > 0)).toBe(true);
          const stats = game.playerStats ?? [];
          expect(stats).toHaveLength(10);
          for (const teamId of [game.blueTeamId, game.redTeamId]) {
            const teamStats = stats.filter((p) => p.teamId === teamId);
            expect(new Set(teamStats.map((p) => p.role)).size).toBe(ROLES.length);
            const picks = game.draft.filter((a) => a.kind === 'PICK' && a.teamId === teamId).map((a) => a.championId).sort();
            expect(teamStats.map((p) => p.championId).sort()).toEqual(picks);
            for (const p of teamStats) {
              const meta = DEFAULT_CATALOG.champions.find((c) => c.id === p.championId);
              expect(meta?.roleViability[p.role] ?? 0, `${p.championId} as ${p.role}`).toBeGreaterThan(0);
              expect(typeof p.goldDiffAt10).toBe('number');
              expect(typeof p.goldDiffAt15).toBe('number');
            }
          }
          for (const o of game.objectives) {
            for (const v of [o.x, o.y]) expect(v === undefined || (v >= 0 && v <= 100)).toBe(true);
          }
        } else {
          expect(game.status).toBe('DRAFT');
          expect(game.draft.length).toBeGreaterThan(0);
          expect(game.draft.length).toBeLessThan(20);
        }
      }
    }
  });

  it('locks 30 / 40 / 20 champions entering the live draft game', () => {
    const expected: Record<string, [number, number]> = { 'demo-c9-fly-bo5': [4, 30], 'demo-c9-tl-bo5': [5, 40], 'demo-c9-g2-bo5': [3, 20] };
    for (const [id, [gameNumber, locked]] of Object.entries(expected)) {
      const series = findSeries(id);
      const state = buildFearlessState(series, gameNumber as 1 | 2 | 3 | 4 | 5, { mode: 'HARD' });
      expect(state.lockedChampionIds, id).toHaveLength(locked);
      expect(series.games.find((g) => g.number === gameNumber)?.status).toBe('DRAFT');
    }
  });

  it('models 2026 First Selection and series scores', () => {
    const tl = findSeries('demo-c9-tl-bo5');
    const g5 = tl.games.find((g) => g.number === 5);
    expect(g5?.firstPickTeamId).toBe(g5?.redTeamId);
    expect(tl.games.filter((g) => g.number < 5 && g.firstPickTeamId === g.redTeamId).length).toBeGreaterThan(0);
    expect(buildFearlessState(tl, 5).wins).toEqual([2, 2]);
    expect(buildFearlessState(findSeries('demo-c9-fly-bo5'), 4).wins).toEqual([2, 1]);
    expect(buildFearlessState(findSeries('demo-c9-g2-bo5'), 3).wins).toEqual([1, 1]);
  });

  it('gives Cloud9 at least nine finished games and G2 a voidgrub-first signature', () => {
    const c9Finished = demoPayload.seriesList.flatMap((s) => s.games).filter((g) => g.status === 'FINISHED' && (g.blueTeamId === 'c9' || g.redTeamId === 'c9'));
    expect(c9Finished.length).toBeGreaterThanOrEqual(9);
    for (const g of findSeries('demo-c9-g2-bo5').games.filter((x) => x.status === 'FINISHED')) {
      const firstGrubs = g.objectives.find((o) => o.kind === 'VOIDGRUBS');
      const firstDrake = g.objectives.find((o) => o.kind === 'DRAGON');
      expect(firstGrubs?.teamId).toBe('g2');
      expect((firstGrubs?.atMs ?? Infinity) < (firstDrake?.atMs ?? 0)).toBe(true);
    }
  });
});

describe('POST /api/recommend', () => {
  it('recommends legal champions and flags a pool cliff in the FlyQuest series', async () => {
    const series = findSeries('demo-c9-fly-bo5');
    const r = await post(demo.url, '/api/recommend', { series, currentGame: 4, ruleset: { mode: 'HARD' } });
    expect(r.status).toBe(200);
    const env = ok<RecommendResponse>(r);
    expect(env.source).toBe('DEMO');
    expect(env.data.recommendations.length).toBeGreaterThan(0);
    const state = buildFearlessState(series, 4);
    const unavailable = new Set([...state.lockedChampionIds, ...(series.games[3]?.draft.map((a) => a.championId) ?? [])]);
    for (const rec of env.data.recommendations) expect(unavailable.has(rec.championId)).toBe(false);
    expect(env.data.cliffs.some((c) => c.severity === 'CLIFF')).toBe(true);
  });

  it('rejects unknown keys (strict schema) and malformed bodies', async () => {
    const series = findSeries('demo-c9-fly-bo5');
    const extra = await post(demo.url, '/api/recommend', { series, currentGame: 4, hack: true });
    expect(extra.status).toBe(400);
    expect(err(extra).code).toBe('VALIDATION_FAILED');
    const bad = await call(demo.url, '/api/recommend', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"series":' });
    expect(bad.status).toBe(400);
    expect(err(bad).code).toBe('INVALID_JSON');
    expect(bad.text).not.toMatch(/at .*\.ts:\d+/);
  });

  it('rejects a draft that reuses a fearless-locked champion', async () => {
    const series = findSeries('demo-c9-fly-bo5');
    const g4 = series.games[3];
    if (g4 === undefined) throw new Error('fixture');
    const lockedPick = series.games[0]?.draft.find((a) => a.kind === 'PICK')?.championId ?? 'azir';
    const tampered: Series = {
      ...series,
      games: series.games.map((g) => (g.number === 4 ? { ...g, draft: g.draft.map((a, i) => (i === 0 ? { ...a, championId: lockedPick } : a)) } : g)),
    };
    const r = await post(demo.url, '/api/recommend', { series: tampered, currentGame: 4 });
    expect(r.status).toBe(400);
    expect(err(r).code).toBe('INVALID_DRAFT');
  });
});

describe('POST /api/macro', () => {
  it('builds an honest DEMO macro profile', async () => {
    const r = await post(demo.url, '/api/macro', { seriesList: demoPayload.seriesList, teamId: 'c9' });
    expect(r.status).toBe(200);
    const env = ok<MacroProfile>(r);
    expect(env.source).toBe('DEMO');
    expect(env.data.teamId).toBe('c9');
    expect(env.data.sampleGames).toBeGreaterThanOrEqual(9);
    const g2 = ok<MacroProfile>(await post(demo.url, '/api/macro', { seriesList: demoPayload.seriesList, teamId: 'g2', patchFilter: '26.2' }));
    expect(g2.data.sampleGames).toBe(2);
    expect(g2.data.grubsVsFirstDrakeRatio.grubsFirst).toBe(2);
  });

  it('rejects a team that is not in the series list', async () => {
    const r = await post(demo.url, '/api/macro', { seriesList: demoPayload.seriesList, teamId: 'nobody' });
    expect(r.status).toBe(400);
    expect(err(r).code).toBe('UNKNOWN_TEAM');
  });
});

describe('POST /api/export/brief', () => {
  it('returns markdown honoring requested game, ruleset, teamId, and optional seriesList', async () => {
    const series = findSeries('demo-c9-tl-bo5');
    const r = await post(demo.url, '/api/export/brief', {
      series,
      seriesList: demoPayload.seriesList,
      currentGame: 2,
      ruleset: { mode: 'NONE' },
      teamId: 'tl',
    });
    expect(r.status).toBe(200);
    const env = ok<{ markdown: string; filename: string }>(r);
    expect(env.data.filename).toBe('riftledger-brief-demo-c9-tl-bo5-g2.md');
    expect(env.data.markdown).toContain('Game 2; NONE rules. Locked champions: none.');
    expect(env.data.markdown).toContain('all 3 loaded series');
  });
});

describe('POST /api/import', () => {
  it('imports GRID Series State with official draftable field, string sequenceNumbers, explicit best-of-5 format, and kills bound', async () => {
    expect(demoPayload.sampleGridJson).toBe(SAMPLE_GRID_STATE_JSON);
    // Reverse draftActions order to prove numeric string sequenceNumber sorting works!
    const reversed = structuredClone(SAMPLE_GRID_STATE) as { data: { seriesState: { games: Array<{ draftActions: unknown[]; teams: Array<{ players: Array<{ kills: number }> }> }> } } };
    reversed.data.seriesState.games[0]!.draftActions.reverse();
    reversed.data.seriesState.games[0]!.teams[0]!.players[0]!.kills = 350;
    const r = await post(demo.url, '/api/import', { filename: 'sample-grid-series-state.json', content: JSON.stringify(reversed) });
    expect(r.status).toBe(200);
    const env = ok<{ series: Series; detectedFormat: string; parsedEvents: number }>(r);
    expect(env.source).toBe('GRID_FILE');
    expect(env.data.series.source).toBe('GRID_FILE');
    expect(env.data.series.format).toBe('BO5');
    expect(env.data.detectedFormat).toBe('GRID_SERIES_STATE_JSON');
    expect(env.data.parsedEvents).toBeGreaterThan(40);
    expect(env.data.series.games).toHaveLength(2);
    // Kills capped at 200 so imported series always passes subsequent /api/macro validation!
    expect(env.data.series.games[0]?.playerStats?.[0]?.kills).toBe(200);
    const ids = env.data.series.games.flatMap((g) => g.draft.map((a) => a.championId));
    for (const id of ['kaisa', 'ksante', 'leesin', 'missfortune', 'xinzhao']) expect(ids).toContain(id);
    const g2 = env.data.series.games[1];
    expect(g2?.firstPickTeamId).toBe(g2?.redTeamId);
    for (const game of env.data.series.games) {
      expect(validateDraftPrefix(buildFearlessState(env.data.series, game.number), DEFAULT_CATALOG).ok).toBe(true);
    }
    expect(env.warnings.some((w) => w.includes('objective totals'))).toBe(true);
    // Verify imported series passes /api/macro without schema error
    const macroRes = await post(demo.url, '/api/macro', { seriesList: [env.data.series], teamId: env.data.series.teamIds[0] });
    expect(macroRes.status).toBe(200);
  });

  it('imports the GRID events JSONL sample with timed objectives', async () => {
    const r = await post(demo.url, '/api/import', { filename: 'sample-grid-events.jsonl', content: SAMPLE_GRID_EVENTS_JSONL });
    expect(r.status).toBe(200);
    const env = ok<{ series: Series; detectedFormat: string; parsedEvents: number }>(r);
    expect(env.data.detectedFormat).toBe('GRID_EVENTS_JSONL');
    const game = env.data.series.games[0];
    expect(game?.status).toBe('FINISHED');
    expect(game?.draft).toHaveLength(20);
    expect(game?.winnerTeamId).toBe('grid-team-c9');
    expect(game?.objectives.map((o) => o.kind)).toContain('BARON');
    expect(game?.objectives.every((o) => o.atMs > 0 && (o.x ?? 0) <= 100)).toBe(true);
    expect(env.warnings.some((w) => w.includes('player-killed-player'))).toBe(true);
  });

  it('rejects JSON nested deeper than 32 levels with 400', async () => {
    const deep = `${'['.repeat(UPLOAD_LIMITS.MAX_JSON_DEPTH + 1)}${']'.repeat(UPLOAD_LIMITS.MAX_JSON_DEPTH + 1)}`;
    expect(measureJsonDepth(deep)).toBe(33);
    expect(measureJsonDepth('{"a":"[[[[[[[["}')).toBe(1);
    const r = await post(demo.url, '/api/import', { filename: 'deep.json', content: deep });
    expect(r.status).toBe(400);
    expect(err(r).code).toBe('UPLOAD_TOO_DEEP');
  });

  it('rejects content above MAX_BYTES with 413', async () => {
    const r = await post(demo.url, '/api/import', { filename: 'huge.json', content: 'a'.repeat(UPLOAD_LIMITS.MAX_BYTES + 1) });
    expect(r.status).toBe(413);
    expect(err(r).code).toBe('UPLOAD_TOO_LARGE');
  });

  it('rejects malformed JSON and JSONL with 400', async () => {
    const bad = await post(demo.url, '/api/import', { filename: 'broken.json', content: '{"data": {' });
    expect(bad.status).toBe(400);
    expect(err(bad).code).toBe('UPLOAD_MALFORMED_JSON');
    const badLines = await post(demo.url, '/api/import', { filename: 'broken.jsonl', content: '{"ok":1}\n{nope' });
    expect(badLines.status).toBe(400);
    expect(err(badLines).code).toBe('UPLOAD_MALFORMED_JSONL');
    const wrongShape = await post(demo.url, '/api/import', { filename: 'other.json', content: '{"hello":"world"}' });
    expect(wrongShape.status).toBe(400);
    expect(err(wrongShape).code).toBe('GRID_SHAPE_UNRECOGNIZED');
  });
});

describe('POST /api/grid/series', () => {
  it('fails closed with 503 when no GRID key is configured', async () => {
    const r = await post(demo.url, '/api/grid/series', { seriesId: '2843071' });
    expect(r.status).toBe(503);
    expect(err(r).code).toBe('GRID_NOT_CONFIGURED');
    expect(r.text).not.toContain('DEMO');
  });

  it('proxies to the allowlisted Series State endpoint and labels the result GRID_LIVE', async () => {
    mockMode = 'sample';
    fetchCalls.length = 0;
    const r = await post(live.url, '/api/grid/series', { seriesId: 'sample-0001' });
    expect(r.status).toBe(200);
    const env = ok<Series>(r);
    expect(env.source).toBe('GRID_LIVE');
    expect(env.data.source).toBe('GRID_LIVE');
    expect(env.data.games).toHaveLength(2);
    expect(fetchCalls).toHaveLength(1);
    const first = fetchCalls[0];
    expect(first?.url).toBe(GRID_ALLOWLIST.SERIES_STATE);
    expect(first?.init?.redirect).toBe('error');
    expect(first?.init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(first?.init?.headers);
    expect(headers.get('x-api-key')).toBe(GRID_KEY);
    const sent = JSON.parse(String(first?.init?.body)) as { query: string; variables: { id: string } };
    expect(sent.variables.id).toBe('sample-0001');
    expect(sent.query).toContain('seriesState(id: $id)');
    // Second call is served from the 15s cache.
    const again = await post(live.url, '/api/grid/series', { seriesId: 'sample-0001' });
    expect(again.status).toBe(200);
    expect(fetchCalls).toHaveLength(1);
  });

  it('falls back to Central Data when Series State has no record', async () => {
    mockMode = 'null-state';
    fetchCalls.length = 0;
    const r = await post(live.url, '/api/grid/series', { seriesId: 'central-only-1' });
    expect(r.status).toBe(200);
    expect(fetchCalls.map((c) => c.url)).toEqual([GRID_ALLOWLIST.SERIES_STATE, GRID_ALLOWLIST.CENTRAL_DATA]);
  });

  it('maps upstream failures to typed errors without leaking the key', async () => {
    mockMode = 'http-500';
    const upstream = await post(live.url, '/api/grid/series', { seriesId: 'boom-1' });
    expect(upstream.status).toBe(502);
    expect(err(upstream).code).toBe('GRID_UPSTREAM');
    mockMode = 'partial-error';
    const partial = await post(live.url, '/api/grid/series', { seriesId: 'partial-1' });
    expect(partial.status).toBe(502);
    expect(err(partial).code).toBe('GRID_UPSTREAM');
    mockMode = 'late-key-error';
    const lateKey = await post(live.url, '/api/grid/series', { seriesId: 'late-key-1' });
    expect(lateKey.status).toBe(502);
    expect(lateKey.text).not.toContain('test-grid-key');
    expect(lateKey.text).not.toContain('DO-NOT-LEAK');
    mockMode = 'timeout';
    const timeout = await post(live.url, '/api/grid/series', { seriesId: 'slow-1' });
    expect(timeout.status).toBe(504);
    expect(err(timeout).code).toBe('GRID_TIMEOUT');
    mockMode = 'huge';
    const huge = await post(live.url, '/api/grid/series', { seriesId: 'huge-1' });
    expect(huge.status).toBe(502);
    expect(err(huge).code).toBe('GRID_TOO_LARGE');
    mockMode = 'sample';
  });

  it('enforces cross-field series schema checks and 1 MiB body limit on non-import routes', async () => {
    const s = structuredClone(findSeries('demo-c9-fly-bo5')) as Series & { games: Array<{ firstPickTeamId: string }> };
    s.games[0]!.firstPickTeamId = 'outsider-team';
    const badTeam = await post(demo.url, '/api/recommend', { series: s, currentGame: 1 });
    expect(badTeam.status).toBe(400);
    expect(err(badTeam).code).toBe('VALIDATION_FAILED');
    const oversizedStd = await call(demo.url, '/api/grid/series', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seriesId: 'a'.repeat(1_200_000) }),
    });
    expect(oversizedStd.status).toBe(413);
  });

  it('rejects invalid series ids before any upstream call', async () => {
    fetchCalls.length = 0;
    for (const seriesId of ['../etc/passwd', 'a b', '', 'x'.repeat(65), 'https://evil.example/graphql']) {
      const r = await post(live.url, '/api/grid/series', { seriesId });
      expect(r.status).toBe(400);
      expect(err(r).code).toBe('VALIDATION_FAILED');
    }
    const urlInjection = await post(live.url, '/api/grid/series', { seriesId: 'ok-1', url: 'https://evil.example' });
    expect(urlInjection.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  it('only ever contacted GRID_ALLOWLIST endpoints', () => {
    const allowed = new Set<string>(Object.values(GRID_ALLOWLIST));
    expect(fetchCalls.every((c) => allowed.has(c.url))).toBe(true);
  });
});

describe('rate limiting and fallbacks', () => {
  it('returns a 429 envelope after 10 imports per minute (default limits)', async () => {
    const limited = await createServer({ port: 0, host: '127.0.0.1', config: { gridApiKey: null, allowedOrigin: null, ...NO_STATIC } });
    try {
      const statuses: number[] = [];
      let last: Reply | null = null;
      for (let i = 0; i < 11; i += 1) {
        last = await post(limited.url, '/api/import', { filename: 'x.json', content: '{' });
        statuses.push(last.status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
      expect(statuses[10]).toBe(429);
      expect(last === null ? null : err(last).code).toBe('RATE_LIMITED');
      expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(err(last as Reply).requestId).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await limited.close();
    }
  });

  it('returns a 404 envelope for unknown routes', async () => {
    const api = await call(demo.url, '/api/does-not-exist');
    expect(api.status).toBe(404);
    expect(api.json).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(typeof err(api).requestId).toBe('string');
    const page = await call(demo.url, '/some/page');
    expect(page.status).toBe(404);
    expect(err(page).ok).toBe(false);
  });
});

describe('secret hygiene', () => {
  it('never exposes the GRID key in any response body or console output', () => {
    expect(responseTexts.length).toBeGreaterThan(20);
    for (const text of responseTexts) expect(text.includes(GRID_KEY)).toBe(false);
    for (const line of consoleLines) expect(line.includes(GRID_KEY)).toBe(false);
    expect(JSON.stringify(live.config)).not.toContain(GRID_KEY);
  });
});
