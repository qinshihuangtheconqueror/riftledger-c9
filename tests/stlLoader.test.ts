import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { configFromEnv, describeConfig, resolveConfig } from '../server/config.js';
import { listSeries, loadSeries, MAX_FEED_BYTES, MAX_FEED_LINES, MAX_FEED_LINE_BYTES, MAX_METADATA_ROWS, parseCsv, readFeedStream } from '../server/stl/loader.js';
import { StlListQuerySchema, StlLoadRequestSchema } from '../src/domain/schemas.js';

const roots: string[] = [];
const compress = (zlib as typeof zlib & { zstdCompressSync?: (buffer: Buffer) => Buffer }).zstdCompressSync;
const gameHeader = 'title,series_id,game_id,game_number,map,patch,started_at,finished,winner_team_id,team1_id,team1_name,team1_side,team1_score,team2_id,team2_name,team2_side,team2_score,session,session_valid';
const game = (overrides: Partial<Record<string, string>> = {}): string => {
  const values: Record<string, string> = { title: 'lol', series_id: '001', game_id: 'g1', game_number: '1', map: 'Rift', patch: '26.1', started_at: '2026-01-01T00:00:00Z', finished: 'true', winner_team_id: '01', team1_id: '01', team1_name: 'Cloud9', team1_side: 'blue', team1_score: '1', team2_id: '02', team2_name: 'Opponent', team2_side: 'red', team2_score: '0', session: 's1', session_valid: 'true', ...overrides };
  return gameHeader.split(',').map((h) => values[h] ?? '').join(',');
};
async function fixture(games = [game()]): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'riftledger-stl-'));
  roots.push(root);
  await mkdir(path.join(root, 'lol')); await mkdir(path.join(root, 'meta'));
  await writeFile(path.join(root, 'lol', 'series.csv'), 'series_id,event,stage,scheduled_start,teams,file\r\n001,Test Cup,Final,2026-01-01,Cloud9 vs Opponent,../../outside.zst\r\n');
  await writeFile(path.join(root, 'meta', 'games.csv'), `${gameHeader}\n${games.join('\n')}\n`);
  await writeFile(path.join(root, 'meta', 'rosters.csv'), 'title,series_id,game_id,game_number,team_id,team_name,side,player_id,player_name,character_id,character_name,participation_status,session\nlol,001,g1,1,01,Cloud9,blue,0007,Player,266,Aatrox,active,s1\nvalorant,001,g1,1,01,Wrong,blue,bad,Wrong,1,Wrong,active,s1\n');
  return root;
}
async function feed(root: string, events: unknown[]): Promise<void> {
  if (compress === undefined) throw new Error('Test requires zstd support');
  await writeFile(path.join(root, 'lol', 'events_001_grid.jsonl.zst'), compress(Buffer.from(events.map((event, i) => JSON.stringify({ id: `envelope-${i}`, seriesId: '001', occurredAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), events: [event] })).join('\n'))));
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('local starter CSV and configuration', () => {
  it('parses BOM, CRLF, commas, escaped quotes and quoted multiline values', () => {
    expect(parseCsv('\uFEFFid,label,notes\r\n001,"Cup, Final","a ""quote""\r\nand newline"\r\n')).toEqual({ ok: true, warnings: [], rows: [{ id: '001', label: 'Cup, Final', notes: 'a "quote"\r\nand newline' }] });
  });
  it('rejects malformed CSV and excessive row counts', () => {
    for (const input of ['id,x\n1', 'id\n"open', 'id\n"closed"oops', 'id,id\n1,2', `id\n${'x\n'.repeat(MAX_METADATA_ROWS + 1)}`]) expect(parseCsv(input).ok).toBe(false);
  });
  it('resolves configured paths while redacting paths from config serialization', () => {
    const config = resolveConfig(configFromEnv({ STL_DATA_DIR: '  ./private-starter  ' }));
    expect(config.stlDataDir).toBe(path.resolve('private-starter'));
    expect(describeConfig(config).hasStlDataDir).toBe(true);
    expect(JSON.stringify(config)).not.toContain('private-starter');
    expect(describeConfig(config)).not.toHaveProperty('stlDataDir');
    expect(configFromEnv({ STL_DATA_DIR: '  ' }).stlDataDir).toBeNull();
  });
  it('validates strict bodies and bounded list queries', () => {
    for (const seriesId of ['../x', '..\\x', 'C:\\private', '/absolute', '', 'a'.repeat(65)]) expect(StlLoadRequestSchema.safeParse({ seriesId }).success).toBe(false);
    expect(StlLoadRequestSchema.safeParse({ seriesId: '001', file: '/outside' }).success).toBe(false);
    expect(StlListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(StlListQuerySchema.parse({ limit: '200' }).limit).toBe(200);
    for (const limit of ['0', '201', '1.5', 'bad']) expect(StlListQuerySchema.safeParse({ limit }).success).toBe(false);
  });
});

describe('local starter metadata', () => {
  it('lists case-insensitive filters and counts only finished valid lol games', async () => {
    const root = await fixture([game(), game({ game_id: 'g2', game_number: '2', session_valid: 'false' }), game({ game_id: 'g3', game_number: '3', finished: 'false', session_valid: '1' }), game({ title: 'valorant', game_id: 'g4', game_number: '4' })]);
    const result = await listSeries(root, { team: 'CLOUD', event: 'cup', limit: 1 });
    expect(result).toMatchObject({ ok: true, items: [{ seriesId: '001', gameCount: 3, validGameCount: 1, hasFeedFile: false }] });
    if (result.ok) expect(result.warnings.join(' ')).toContain('invalid sessions');
    expect(await listSeries(root, { event: 'no-match' })).toMatchObject({ ok: true, items: [] });
  });
  it('reconstructs CSV-only with provenance, string ids and roster champions', async () => {
    const root = await fixture([game(), game({ game_id: 'bad', game_number: '2', session_valid: '0' })]);
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, usedFeedStream: false, parsedEvents: 0 });
    if (!result.ok) return;
    expect(result.series.source).toBe('GRID_FILE');
    expect(result.series.games).toHaveLength(1);
    expect(result.series.games[0]).toMatchObject({ status: 'FINISHED', winnerTeamId: '01', playerStats: [{ playerId: '0007', championId: 'aatrox' }] });
    expect(result.series.teams[0].players.TOP.id).toBe('0007');
    expect(result.warnings.join(' ')).toContain('meta/games.csv');
    expect(result.warnings.join(' ')).toContain('Invalid sessions');
  });
  it('returns typed failures for missing roots, unknown ids and traversal', async () => {
    const root = await fixture();
    expect(await listSeries(null)).toMatchObject({ ok: false, code: 'STL_DATA_NOT_CONFIGURED' });
    expect(await loadSeries(path.join(root, 'missing'), '001')).toMatchObject({ ok: false, code: 'STL_DATA_NOT_CONFIGURED' });
    expect(await loadSeries(root, 'unknown')).toMatchObject({ ok: false, code: 'STL_SERIES_NOT_FOUND' });
    for (const id of ['../x', '..\\x', '/etc/passwd']) expect(await loadSeries(root, id)).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
  });
  it('does not trust a series index file path', async () => {
    const root = await fixture();
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, usedFeedStream: false });
    expect(JSON.stringify(result)).not.toContain(root);
  });
});

describe('bounded feed reader', () => {
  it('handles split UTF-8 and JSON lines', async () => {
    const data = Buffer.from('{"label":"é"}\n{"id":"002"}');
    const split = data.indexOf(0xc3) + 1;
    expect(await readFeedStream(Readable.from([data.subarray(0, split), data.subarray(split)]))).toMatchObject({ ok: true, lines: [{ label: 'é' }, { id: '002' }] });
  });
  it('bounds decoded line count, line bytes and total bytes', async () => {
    expect((await readFeedStream(Readable.from([Buffer.alloc(MAX_FEED_LINES + 1, 10)]))).ok).toBe(false);
    expect((await readFeedStream(Readable.from([Buffer.alloc(MAX_FEED_LINE_BYTES + 1, 32)]))).ok).toBe(false);
    const chunk = Buffer.from(`${' '.repeat(1023)}\n`);
    async function* oversized() { for (let i = 0; i <= MAX_FEED_BYTES / chunk.length; i += 1) yield chunk; }
    expect((await readFeedStream(Readable.from(oversized()))).ok).toBe(false);
  }, 20_000);
  it('returns a typed error for malformed JSON', async () => {
    expect(await readFeedStream(Readable.from(['{bad}\n']))).toMatchObject({ ok: false, code: 'STL_DATA_INVALID' });
  });
});

describe('native starter feed', () => {
  it.skipIf(compress === undefined)('reads zstd envelopes, picks, bans and player objectives', async () => {
    const root = await fixture();
    await feed(root, [
      { id: 'start', type: 'series-started-game', target: { id: 'g1' } },
      { id: 'ban', type: 'team-banned-character', actor: { id: '01' }, target: { name: 'Ahri' } },
      { id: 'pick', type: 'team-picked-character', actor: { id: '02' }, target: { name: 'Aatrox' } },
      ...['Dragon', 'Baron', 'VoidGrub', 'RiftHerald'].map((kind) => ({ id: kind, type: `player-completed-slay${kind}`, actor: { id: '0007' } })),
      { id: 'end', type: 'series-ended-game', target: { id: 'g1' } },
    ]);
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, usedFeedStream: true, parsedEvents: 8 });
    if (!result.ok) return;
    expect(result.series.games[0]?.draft.map((d) => d.kind)).toEqual(['BAN', 'PICK']);
    expect(result.series.games[0]?.objectives.map((o) => o.kind)).toEqual(['DRAGON', 'BARON', 'VOIDGRUBS', 'HERALD']);
    expect(result.series.games[0]?.objectives[0]).toMatchObject({ atMs: 180_000, teamId: '01' });
    expect(await listSeries(root)).toMatchObject({ ok: true, items: [{ hasFeedFile: true }] });
  });
  it.skipIf(compress === undefined)('undoes lifecycle, draft and objective events', async () => {
    const root = await fixture([game({ finished: 'false', winner_team_id: '' })]);
    await feed(root, [
      { id: 'start', type: 'series-started-game', target: { id: 'g1' } },
      { id: 'ban', type: 'team-banned-character', actor: { id: '01' }, target: { name: 'Ahri' } },
      { id: 'dragon', type: 'player-completed-slayDragon', actor: { id: '0007' } },
      { id: 'undo-dragon', type: 'player-!completed-slayDragon', actor: { id: '0007' } },
      { id: 'undo-ban', type: 'team-!banned-character', actor: { id: '01' }, target: { name: 'Ahri' } },
      { id: 'undo-start', type: 'series-!started-game', target: { id: 'g1' } },
    ]);
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, usedFeedStream: true, parsedEvents: 6 });
    if (result.ok) expect(result.series.games[0]).toMatchObject({ status: 'PENDING', draft: [], objectives: [] });
  });
  it.skipIf(compress === undefined)('merges partial snapshots and replaces full state', async () => {
    const root = await fixture();
    const full = { id: '001', games: [{ id: 'g1', sequenceNumber: 1, started: true, finished: false, teams: [{ id: '01', name: 'Full Cloud9', side: 'blue' }, { id: '02', name: 'Full Opponent', side: 'red' }], draftActions: [{ type: 'ban', drafter: { id: '01' }, draftable: { name: 'Ahri' } }] }] };
    await feed(root, [
      { id: 'full', type: 'state', includesFullState: true, seriesState: full },
      { id: 'partial', type: 'state', seriesState: { games: [{ id: 'g1', teams: [{ id: '01', name: 'Partial Cloud9' }] }] } },
      { id: 'delta', type: 'state', seriesStateDelta: { games: [{ id: 'g1', finished: true, teams: [{ id: '01', won: true }] }] } },
    ]);
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, series: { teams: [{ name: 'Partial Cloud9' }, { name: 'Full Opponent' }] } });
    if (!result.ok) return;
    expect(result.series.games[0]).toMatchObject({ status: 'FINISHED', winnerTeamId: '01', draft: [{ championId: 'ahri' }] });
    expect(result.series.teams[0].players.TOP.id).not.toBe('0007');
  });
  it.skipIf(compress === undefined)('falls back explicitly for a corrupt feed', async () => {
    const root = await fixture();
    await writeFile(path.join(root, 'lol', 'events_001_grid.jsonl.zst'), 'not-zstd');
    const result = await loadSeries(root, '001');
    expect(result).toMatchObject({ ok: true, usedFeedStream: false });
    if (result.ok) expect(result.warnings.join(' ')).toContain('meta/games.csv');
  });
});
