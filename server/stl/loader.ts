import { execFile } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { z } from 'zod';
import { GRID_SERIES_ID_PATTERN, StlListQuerySchema } from '../../src/domain/schemas.js';
import { ROLES } from '../../src/domain/constants.js';
import type { Game, Series } from '../../src/domain/types.js';
import { adaptEventsJsonl, adaptSeriesState } from '../grid/adapters.js';

export const MAX_METADATA_BYTES = 32 * 1024 * 1024;
export const MAX_METADATA_ROWS = 250_000;
export const MAX_FEED_BYTES = 256 * 1024 * 1024;
export const MAX_FEED_LINES = 1_000_000;
export const MAX_FEED_LINE_BYTES = 2 * 1024 * 1024;
export const MAX_FEED_EVENTS = 1_000_000;

type Failure = { readonly ok: false; readonly code: 'STL_DATA_NOT_CONFIGURED' | 'STL_SERIES_NOT_FOUND' | 'VALIDATION_FAILED' | 'STL_DATA_INVALID'; readonly message: string };
type Result<T> = ({ readonly ok: true; readonly warnings: readonly string[] } & T) | Failure;
export type StlSeriesItem = {
  seriesId: string; event: string; stage: string; scheduledStart: string; teams: string;
  gameCount: number; validGameCount: number; hasFeedFile: boolean;
};
export type StlListResult = Result<{ items: StlSeriesItem[] }>;
export type StlLoadResult = Result<{ series: Series; usedFeedStream: boolean; parsedEvents: number }>;
type Row = Record<string, string>;
type Obj = Record<string, unknown>;
const objectSchema = z.record(z.unknown());
const obj = (value: unknown): Obj => { const parsed = objectSchema.safeParse(value); return parsed.success ? parsed.data : {}; };
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
const truth = (value: string | undefined): boolean => value?.toLowerCase() === 'true' || value === '1';
const failure = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });
const notConfigured = (): Failure => failure('STL_DATA_NOT_CONFIGURED', 'The local GRID starter directory is not configured or readable.');

/** RFC-4180, including embedded CRLF, escaped quotes and UTF-8 BOM. */
export function parseCsv(input: string): Result<{ rows: Row[] }> {
  if (Buffer.byteLength(input) > MAX_METADATA_BYTES) return failure('STL_DATA_INVALID', 'CSV exceeds the metadata byte limit.');
  const source = input.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (quoted) {
      if (c === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else { quoted = false; closed = true; }
      } else field += c;
      continue;
    }
    if (c === '"' && field === '' && !closed) { quoted = true; continue; }
    if (c === ',' || c === '\r' || c === '\n') {
      record.push(field); field = ''; closed = false;
      if (c !== ',') {
        records.push(record); record = [];
        if (records.length > MAX_METADATA_ROWS + 1) return failure('STL_DATA_INVALID', 'CSV exceeds the metadata row limit.');
        if (c === '\r' && source[i + 1] === '\n') i += 1;
      }
    } else {
      if (closed || c === '"') return failure('STL_DATA_INVALID', 'CSV contains invalid quoting.');
      field += c;
    }
  }
  if (quoted) return failure('STL_DATA_INVALID', 'CSV contains an unterminated quoted field.');
  if (field !== '' || record.length > 0 || closed) { record.push(field); records.push(record); }
  const headers = records.shift();
  if (headers === undefined || new Set(headers).size !== headers.length) return failure('STL_DATA_INVALID', 'CSV header is missing or duplicated.');
  const rows: Row[] = [];
  for (const cells of records) {
    if (cells.length === 1 && cells[0] === '') continue;
    if (cells.length !== headers.length) return failure('STL_DATA_INVALID', 'CSV row does not match its header.');
    rows.push(Object.fromEntries(headers.map((key, i) => [key, cells[i] ?? ''])));
  }
  return { ok: true, rows, warnings: [] };
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function localFile(root: string, ...parts: string[]): Promise<string> {
  const candidate = path.resolve(root, ...parts);
  if (!inside(root, candidate)) throw new Error('Unsafe local data path');
  const resolved = await realpath(candidate);
  if (!inside(root, resolved) || !(await stat(resolved)).isFile()) throw new Error('Unsafe local data file');
  return resolved;
}

async function openRoot(dir: string | null): Promise<string | null> {
  if (dir === null) return null;
  try {
    const root = await realpath(path.resolve(dir));
    if (!(await stat(root)).isDirectory()) return null;
    await access(root, constants.R_OK);
    return root;
  } catch { return null; }
}

async function readCsv(root: string, ...parts: string[]): Promise<Row[]> {
  const file = await localFile(root, ...parts);
  let data = '';
  let bytes = 0;
  const stream = createReadStream(file, { encoding: 'utf8' });
  for await (const chunk of stream) {
    const value = String(chunk);
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_METADATA_BYTES) { stream.destroy(); throw new Error('Metadata too large'); }
    data += value;
  }
  const parsed = parseCsv(data);
  if (!parsed.ok) throw new Error('Invalid metadata CSV');
  return parsed.rows;
}

async function feedExists(root: string, id: string): Promise<boolean> {
  if (!GRID_SERIES_ID_PATTERN.test(id)) return false;
  try { await localFile(root, 'lol', `events_${id}_grid.jsonl.zst`); return true; } catch { return false; }
}

export async function listSeries(dir: string | null, query: z.input<typeof StlListQuerySchema> = {}): Promise<StlListResult> {
  const parsed = StlListQuerySchema.safeParse(query);
  if (!parsed.success) return failure('VALIDATION_FAILED', 'Invalid local series filters.');
  const root = await openRoot(dir);
  if (root === null) return notConfigured();
  try {
    const [index, games] = await Promise.all([readCsv(root, 'lol', 'series.csv'), readCsv(root, 'meta', 'games.csv')]);
    const warnings: string[] = [];
    const items: StlSeriesItem[] = [];
    for (const row of index) {
      const id = row.series_id ?? '';
      if (!GRID_SERIES_ID_PATTERN.test(id)) { warnings.push('Skipped an invalid series identifier in the local index.'); continue; }
      if (!(row.teams ?? '').toLowerCase().includes((parsed.data.team ?? '').toLowerCase()) || !(row.event ?? '').toLowerCase().includes((parsed.data.event ?? '').toLowerCase())) continue;
      const matches = games.filter((g) => g.title === 'lol' && g.series_id === id);
      if (matches.some((g) => !truth(g.session_valid))) warnings.push(`Series ${id}: invalid sessions excluded from valid game count.`);
      items.push({ seriesId: id, event: row.event ?? '', stage: row.stage ?? '', scheduledStart: row.scheduled_start ?? '', teams: row.teams ?? '', gameCount: matches.length, validGameCount: matches.filter((g) => truth(g.finished) && truth(g.session_valid)).length, hasFeedFile: await feedExists(root, id) });
      if (items.length >= parsed.data.limit) break;
    }
    return { ok: true, items, warnings: warnings.slice(0, 40) };
  } catch { return notConfigured(); }
}

const feedEventSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(), type: z.string(),
  actor: z.unknown().optional(), action: z.unknown().optional(), target: z.unknown().optional(),
  seriesState: z.unknown().optional(), seriesStateDelta: z.unknown().optional(), includesFullState: z.boolean().optional(),
}).passthrough();
type FeedEvent = z.infer<typeof feedEventSchema>;
type TimedEvent = { event: FeedEvent; occurredAt: string; correlationId: string };

/** The same byte/line checks run for native zstd and the CLI fallback. */
export async function readFeedStream(stream: Readable): Promise<Result<{ lines: unknown[] }>> {
  const lines: unknown[] = [];
  let bytes = 0;
  let lineCount = 0;
  let pending = Buffer.alloc(0);
  const addLine = (line: Buffer): void => {
    lineCount += 1;
    if (lineCount > MAX_FEED_LINES || line.length > MAX_FEED_LINE_BYTES) throw new Error('Feed line limit');
    const value = line.toString('utf8').trim();
    if (value !== '') { const json: unknown = JSON.parse(value); lines.push(json); }
  };
  try {
    for await (const chunk of stream) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      bytes += data.length;
      if (bytes > MAX_FEED_BYTES) throw new Error('Feed byte limit');
      const buffer = pending.length > 0 ? Buffer.concat([pending, data]) : data;
      let start = 0;
      for (let i = 0; i < buffer.length; i += 1) if (buffer[i] === 10) { addLine(buffer.subarray(start, i)); start = i + 1; }
      pending = Buffer.from(buffer.subarray(start));
      if (pending.length > MAX_FEED_LINE_BYTES) throw new Error('Feed line byte limit');
    }
    if (pending.length > 0) addLine(pending);
    return { ok: true, lines, warnings: [] };
  } catch {
    stream.destroy();
    return failure('STL_DATA_INVALID', 'The local feed is malformed or exceeds the feed limits.');
  }
}

async function readFeed(file: string): Promise<Result<{ lines: unknown[] }>> {
  // Node 22 runtime support can precede the matching @types/node declarations.
  const native = (zlib as typeof zlib & { createZstdDecompress?: () => Transform }).createZstdDecompress;
  if (native !== undefined) {
    const output = native();
    const pumping = pipeline(createReadStream(file), output).catch(() => output.destroy());
    const result = await readFeedStream(output);
    await pumping;
    return result;
  }
  return new Promise((resolve) => {
    execFile('zstd', ['-dc', file], { encoding: 'buffer', maxBuffer: MAX_FEED_BYTES, timeout: 30_000, windowsHide: true }, (error, stdout) => {
      if (error !== null) { resolve(failure('STL_DATA_INVALID', 'Zstd decompression is unavailable or the feed could not be decoded.')); return; }
      readFeedStream(Readable.from([stdout])).then(resolve);
    });
  });
}

function mergeState(previous: unknown, patch: unknown, depth = 0): unknown {
  if (depth > 32) throw new Error('State nesting limit');
  if (Array.isArray(patch)) {
    const prior = array(previous);
    const merged = [...prior];
    for (const entry of patch) {
      const value = obj(entry);
      const key = text(value.id) || text(value.sequenceNumber);
      const idx = key === '' ? -1 : merged.findIndex((p) => { const v = obj(p); return (text(v.id) || text(v.sequenceNumber)) === key; });
      if (idx < 0) merged.push(entry); else merged[idx] = mergeState(merged[idx], entry, depth + 1);
    }
    return merged;
  }
  if (patch === null || typeof patch !== 'object') return patch;
  const merged = { ...obj(previous) };
  for (const [key, value] of Object.entries(obj(patch))) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    merged[key] = mergeState(merged[key], value, depth + 1);
  }
  return merged;
}

function activeEvents(lines: readonly unknown[], seriesId: string, warnings: string[]): { events: TimedEvent[]; parsedEvents: number } {
  const events: TimedEvent[] = [];
  const seen = new Set<string>();
  let parsedEvents = 0;
  for (const line of lines) {
    const envelope = obj(line);
    if (text(envelope.seriesId) !== '' && text(envelope.seriesId) !== seriesId) { warnings.push('Skipped a feed envelope for a different series.'); continue; }
    for (const raw of array(envelope.events)) {
      const parsed = feedEventSchema.safeParse(raw);
      if (!parsed.success) { warnings.push('Skipped an unrecognized feed event.'); continue; }
      parsedEvents += 1;
      if (parsedEvents > MAX_FEED_EVENTS) throw new Error('Feed event limit');
      const event = parsed.data;
      const eventId = text(event.id);
      if (eventId !== '' && seen.has(eventId)) continue;
      if (eventId !== '') seen.add(eventId);
      const entry = { event, occurredAt: text(envelope.occurredAt), correlationId: text(envelope.correlationId) };
      if (event.type.includes('!')) {
        const forward = event.type.replace('!', '');
        const actor = text(obj(event.actor).id);
        const target = text(obj(event.target).id);
        let found = -1;
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const candidate = events[i];
          if (candidate !== undefined && candidate.event.type === forward && (!actor || text(obj(candidate.event.actor).id) === actor) && (!target || text(obj(candidate.event.target).id) === target)) { found = i; break; }
        }
        if (found >= 0) events.splice(found, 1); else warnings.push(`Unmatched reversal ${event.type}.`);
        // The reversal's state describes the corrected state, if one was supplied.
        if (forward === 'series-started-game' || forward === 'series-ended-game') events.push(entry);
        else if (event.seriesState !== undefined || event.seriesStateDelta !== undefined) events.push({ ...entry, event: { ...event, type: 'stl-state-correction' } });
      } else events.push(entry);
    }
  }
  return { events, parsedEvents };
}

function metadataState(seriesId: string, games: Row[], rosters: Row[]): Obj {
  return { id: seriesId, games: games.map((g) => ({
    id: g.game_id, sequenceNumber: Number(g.game_number), started: Boolean(g.started_at), finished: truth(g.finished),
    teams: ['team1', 'team2'].map((prefix) => ({
      id: g[`${prefix}_id`], name: g[`${prefix}_name`], side: g[`${prefix}_side`], won: g.winner_team_id === g[`${prefix}_id`],
      players: rosters.filter((r) => r.game_id === g.game_id && r.team_id === g[`${prefix}_id`] && (!g.session || !r.session || r.session === g.session)).map((r) => ({ id: r.player_id, name: r.player_name, character: { id: r.character_id, name: r.character_name } })),
    })),
  })) };
}

function applyFeed(base: Obj, entries: TimedEvent[]): { state: Obj; perGame: Map<string, TimedEvent[]> } {
  let state = base;
  const perGame = new Map<string, TimedEvent[]>();
  let currentId = text(obj(array(base.games)[0]).id);
  for (const entry of entries) {
    const { event } = entry;
    if (event.seriesState !== undefined) state = event.includesFullState === true ? obj(event.seriesState) : obj(mergeState(state, event.seriesState));
    if (event.seriesStateDelta !== undefined) state = obj(mergeState(state, event.seriesStateDelta));
    const target = obj(event.target);
    if (/^series-!?((started)|(ended))-game$/.test(event.type)) {
      currentId = text(target.id) || text(obj(target.state).id) || currentId;
      const games = array(state.games);
      const idx = games.findIndex((g) => text(obj(g).id) === currentId);
      if (idx >= 0) {
        const updated = obj(mergeState(games[idx], target.state ?? {}));
        if (event.type.includes('started')) updated.started = !event.type.includes('!');
        else updated.finished = !event.type.includes('!');
        state = { ...state, games: games.map((g, i) => i === idx ? updated : g) };
      }
    }
    const gameId = text(event.gameId) || text(obj(obj(event.actor).state).gameId) || currentId;
    const bucket = perGame.get(gameId) ?? [];
    bucket.push(entry); perGame.set(gameId, bucket);
    if (event.type === 'series-ended-game') {
      const ordered = array(base.games).map(obj).sort((a, b) => Number(a.sequenceNumber) - Number(b.sequenceNumber));
      const index = ordered.findIndex((g) => text(g.id) === currentId);
      currentId = text(ordered[index + 1]?.id) || currentId;
    }
  }
  return { state: { ...state, id: base.id }, perGame };
}

export async function loadSeries(dir: string | null, seriesId: string): Promise<StlLoadResult> {
  if (!GRID_SERIES_ID_PATTERN.test(seriesId)) return failure('VALIDATION_FAILED', 'Invalid local series identifier.');
  const root = await openRoot(dir);
  if (root === null) return notConfigured();
  try {
    const index = await readCsv(root, 'lol', 'series.csv');
    const row = index.find((r) => r.series_id === seriesId);
    if (row === undefined) return failure('STL_SERIES_NOT_FOUND', 'The requested series is not in the local starter index.');
    const [allGames, allRosters] = await Promise.all([readCsv(root, 'meta', 'games.csv'), readCsv(root, 'meta', 'rosters.csv')]);
    const characterNames = new Map<string, string>();
    try {
      const chars = await readCsv(root, 'meta', 'characters.csv');
      for (const c of chars) {
        if (c.title === 'lol' && c.character_id && c.name) {
          characterNames.set(c.character_id, c.name);
          characterNames.set(c.character_id.toLowerCase().replace(/[^a-z0-9]/g, ''), c.name);
        }
      }
    } catch {
      // Optional table: synthetic test fixtures without characters.csv continue cleanly.
    }
    const warnings: string[] = [];
    const matches = allGames.filter((g) => g.title === 'lol' && g.series_id === seriesId);
    const games = matches.filter((g) => truth(g.session_valid));
    if (games.length !== matches.length) warnings.push('Invalid sessions were excluded; their results do not count as finished games.');
    const unique = games.filter((g, i) => games.findIndex((other) => other.game_number === g.game_number) === i);
    if (unique.length !== games.length) warnings.push('Duplicate valid game numbers were excluded.');
    const rosters = allRosters.filter((r) => r.title === 'lol' && r.series_id === seriesId);
    const base = metadataState(seriesId, unique, rosters);
    let state = base;
    let perGame = new Map<string, TimedEvent[]>();
    let usedFeedStream = false;
    let parsedEvents = 0;
    try {
      // The index's file column is deliberately ignored; callers only supply an id.
      const file = await localFile(root, 'lol', `events_${seriesId}_grid.jsonl.zst`);
      const feed = await readFeed(file);
      if (feed.ok) {
        const active = activeEvents(feed.lines, seriesId, warnings);
        parsedEvents = active.parsedEvents;
        ({ state, perGame } = applyFeed(base, active.events));
        usedFeedStream = true;
      } else warnings.push(`${feed.message} Reconstructed from meta/games.csv and meta/rosters.csv only.`);
    } catch {
      state = base; perGame = new Map(); parsedEvents = 0;
      warnings.push('Local feed unavailable; reconstructed from meta/games.csv and meta/rosters.csv only.');
    }
    // CSV session validity is authoritative even if a feed snapshot contains invalid games.
    const stateGames = array(state.games).filter((g) => unique.some((m) => m.game_id === text(obj(g).id) || m.game_number === text(obj(g).sequenceNumber)));
    state = { ...state, games: stateGames };
    const options = {
      source: 'GRID_FILE' as const,
      patch: unique.find((g) => g.patch)?.patch ?? 'unknown',
      ...(characterNames.size > 0 ? { characterNames } : {}),
    };
    const adapted = adaptSeriesState(state, options);
    if (!adapted.ok) return failure('STL_DATA_INVALID', 'Local metadata and feed do not contain a usable League of Legends series.');
    warnings.push(...adapted.warnings);
    const enriched: Game[] = adapted.series.games.map((game) => {
      const metadata = unique.find((g) => Number(g.game_number) === game.number);
      const rawGame = obj(stateGames.find((g) => Number(obj(g).sequenceNumber) === game.number));
      const entries = perGame.get(metadata?.game_id ?? '') ?? [];
      if (entries.length === 0) return game;
      const players = array(rawGame.teams).flatMap((t) => array(obj(t).players).map((p) => [text(obj(p).id), text(obj(t).id)]));
      const teamsByPlayer = new Map(players.map(([player, team]) => [player ?? '', team ?? '']));
      const start = entries.find((e) => e.event.type === 'series-started-game');
      const end = [...entries].reverse().find((e) => e.event.type === 'series-ended-game');
      const normalized = entries.filter((e) => e.event.type === 'team-picked-character' || e.event.type === 'team-banned-character' || /^(player|team)-completed-slay/i.test(e.event.type)).map((e) => {
        const actor = obj(e.event.actor);
        const teamId = text(actor.teamId) || text(obj(actor.team).id) || text(obj(actor.state).teamId) || teamsByPlayer.get(text(actor.id)) || '';
        return { occurredAt: e.occurredAt, events: [{ ...e.event, type: e.event.type.replace(/^player-/, 'team-'), actor: e.event.type.startsWith('player-') ? { ...actor, id: teamId } : actor }] };
      });
      const clock = start?.occurredAt || metadata?.started_at;
      const synthetic = [{ occurredAt: clock, seriesId, events: [{ type: 'series-started-game', target: { state: rawGame } }] }, ...normalized,
        ...(end === undefined ? [] : [{ occurredAt: end.occurredAt, events: [{ type: 'series-ended-game', target: { state: rawGame } }] }])];
      const eventResult = adaptEventsJsonl(synthetic, options);
      if (!eventResult.ok) return game;
      warnings.push(...eventResult.warnings);
      const eventGame = eventResult.series.games[0];
      if (eventGame === undefined) return game;
      return { ...game, ...(eventGame.draft.length > 0 ? { draft: eventGame.draft, firstPickTeamId: eventGame.firstPickTeamId } : {}), objectives: eventGame.objectives,
        ...(eventGame.durationMs === undefined ? {} : { durationMs: eventGame.durationMs }) };
    });
    const rosterFor = (team: Series['teams'][number]): Series['teams'][number] => {
      const candidates = stateGames.flatMap((g) => array(obj(g).teams)).filter((t) => text(obj(t).id) === team.id);
      const sample = candidates.reduce<unknown[]>((best, t) => array(obj(t).players).length > best.length ? array(obj(t).players) : best, []);
      const players = { ...team.players };
      ROLES.forEach((role, i) => {
        const player = obj(sample[i]);
        const id = text(player.id); const name = text(player.name);
        if (id && name) players[role] = { id: id.slice(0, 128), name: name.slice(0, 80) };
      });
      return { ...team, players };
    };
    warnings.push('Player roles are inferred from roster order; missing roster slots use labeled placeholders.');
    if (usedFeedStream) warnings.push('Local GRID feed processed; unsupported telemetry is omitted.');
    return { ok: true, series: { ...adapted.series, teams: [rosterFor(adapted.series.teams[0]), rosterFor(adapted.series.teams[1])], games: enriched }, usedFeedStream, parsedEvents, warnings: [...new Set(warnings)].slice(0, 40) };
  } catch { return failure('STL_DATA_INVALID', 'The local starter metadata could not be read or parsed.'); }
}
