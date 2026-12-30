/**
 * GRID -> RiftLedger domain adapters.
 *
 * Both entry points (Series State GraphQL JSON and series-events JSONL) normalise into a small
 * intermediate `RawGame` model and share one assembler, so slot/side derivation, champion-name
 * mapping and roster inference behave identically for live and file data.
 *
 * Honesty rules: nothing is invented. Fields GRID does not provide (patch, player roles,
 * objective timestamps in Series State) are either omitted or explicitly flagged in `warnings`.
 */
import { DEFAULT_CATALOG } from '../../src/data/champions.js';
import { DRAFT_SEQUENCE, ROLES } from '../../src/domain/constants.js';
import { describeZodError, parseSeries } from '../../src/domain/schemas.js';
import type {
  ChampionCatalog,
  ChampionId,
  DraftAction,
  DraftActionKind,
  Game,
  MapLane,
  ObjectiveEvent,
  ObjectiveKind,
  PlayerGameStat,
  Role,
  RosterPlayer,
  Series,
  Side,
  TeamId,
  TeamRoster,
} from '../../src/domain/types.js';

export type AdaptOptions = {
  readonly source: 'GRID_LIVE' | 'GRID_FILE';
  readonly catalog?: ChampionCatalog;
  readonly fetchedAt?: string;
  readonly patch?: string;
  readonly title?: string;
  readonly characterNames?: ReadonlyMap<string, string>;
};

export type AdaptErrorCode = 'GRID_SHAPE_UNRECOGNIZED' | 'GRID_SERIES_EMPTY' | 'GRID_TEAMS_UNSUPPORTED' | 'GRID_SERIES_NOT_FOUND';

export type AdaptResult =
  | { readonly ok: true; readonly series: Series; readonly warnings: readonly string[]; readonly parsedEvents: number }
  | { readonly ok: false; readonly code: AdaptErrorCode; readonly message: string };

// ---------------------------------------------------------------------------
// Unknown-value helpers
// ---------------------------------------------------------------------------

type Obj = Readonly<Record<string, unknown>>;
const asObj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const asArr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const asInt = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) {
    const parsed = Number.parseInt(v.trim(), 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
};
const asCount = (v: unknown, max = 200): number => Math.max(0, Math.min(max, Math.round(asNum(v) ?? 0)));
const bounded = (s: string, max: number): string => s.slice(0, max);
const safeId = (raw: string | null, fallback: string): string => {
  const cleaned = (raw ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
};

// ---------------------------------------------------------------------------
// Champion name mapping
// ---------------------------------------------------------------------------

/** Lowercase, strip accents/spaces/punctuation: "Kai'Sa" -> "kaisa", "Lee Sin" -> "leesin". */
export function normalizeChampionName(raw: string): string {
  return raw.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Riot-internal or common alternative spellings that differ from display names. */
const CHAMPION_ALIASES: Readonly<Record<string, ChampionId>> = {
  monkeyking: 'wukong',
  renataglasc: 'renata',
  mf: 'missfortune',
  xin: 'xinzhao',
  lee: 'leesin',
};

export type ChampionResolution = { readonly championId: ChampionId; readonly known: boolean; readonly label: string };

export function createChampionResolver(
  catalog: ChampionCatalog,
  characterNames?: ReadonlyMap<string, string> | undefined,
): (character: unknown) => ChampionResolution {
  const index = new Map<string, ChampionId>();
  for (const champ of catalog.champions) {
    index.set(normalizeChampionName(champ.id), champ.id);
    index.set(normalizeChampionName(champ.name), champ.id);
  }
  for (const [alias, id] of Object.entries(CHAMPION_ALIASES)) {
    if (!index.has(alias)) index.set(alias, id);
  }
  return (character) => {
    const obj = asObj(character);
    const stateObj = asObj(obj?.state ?? null);
    const id = asStr(obj?.id ?? stateObj?.id ?? null);
    const mappedName =
      (id !== null ? characterNames?.get(id) ?? characterNames?.get(normalizeChampionName(id)) : undefined) ?? null;
    const name = asStr(obj?.name ?? stateObj?.name ?? null) ?? mappedName ?? (obj === null ? asStr(character) : null);
    for (const candidate of [name, id]) {
      if (candidate === null) continue;
      const normalized = normalizeChampionName(candidate);
      const hit = index.get(normalized) ?? index.get(normalized.replace(/^char/, ''));
      if (hit !== undefined) return { championId: hit, known: true, label: candidate };
    }
    const label = name ?? id ?? 'unknown';
    const fallback = normalizeChampionName(label).slice(0, 40);
    return { championId: fallback.length > 0 ? fallback : 'unknown', known: false, label: bounded(label, 60) };
  };
}

// ---------------------------------------------------------------------------
// Intermediate model + shared assembler
// ---------------------------------------------------------------------------

type RawPlayer = { readonly id: string; readonly name: string; readonly character: unknown; readonly kills: number; readonly deaths: number; readonly assists: number };
type RawTeam = { readonly id: string; readonly name: string; readonly side: Side | null; readonly won: boolean | null; readonly players: readonly RawPlayer[] };
type RawDraft = { readonly kind: DraftActionKind | null; readonly drafterId: string | null; readonly character: unknown };
type RawObjective = Omit<ObjectiveEvent, 'id' | 'gameId'>;
type RawGame = {
  readonly number: number;
  readonly started: boolean;
  readonly finished: boolean;
  readonly teams: readonly RawTeam[];
  readonly draft: readonly RawDraft[];
  readonly objectives: readonly RawObjective[];
  readonly objectiveTotals: readonly string[];
  readonly durationMs?: number;
};

function rawPlayers(value: unknown): RawPlayer[] {
  return asArr(value).flatMap((p, i) => {
    const obj = asObj(p);
    if (obj === null) return [];
    return [{
      id: bounded(asStr(obj.id) ?? `player-${i + 1}`, 128),
      name: bounded(asStr(obj.name) ?? `Player ${i + 1}`, 80) || `Player ${i + 1}`,
      character: obj.character,
      kills: asCount(obj.kills, 200),
      deaths: asCount(obj.deaths, 200),
      assists: asCount(obj.assists, 400),
    }];
  });
}

function parseSide(v: unknown): Side | null {
  const s = asStr(v)?.toLowerCase();
  return s === 'blue' ? 'BLUE' : s === 'red' ? 'RED' : null;
}

function rawTeam(value: unknown): RawTeam | null {
  const obj = asObj(value);
  const id = asStr(obj?.id ?? null);
  if (obj === null || id === null) return null;
  return {
    id: bounded(id, 128),
    name: bounded(asStr(obj.name) ?? id, 80) || id,
    side: parseSide(obj.side),
    won: typeof obj.won === 'boolean' ? obj.won : null,
    players: rawPlayers(obj.players),
  };
}

function tagFor(name: string): string {
  const initials = name.split(/\s+/).map((w) => w.replace(/[^A-Za-z0-9]/g, '').charAt(0)).join('').toUpperCase();
  const tag = initials.length >= 2 ? initials : name.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return tag.slice(0, 4) || 'TEAM';
}

function rosterFor(team: { id: string; name: string }, games: readonly RawGame[]): { roster: TeamRoster; inferred: boolean } {
  const sample = games.flatMap((g) => g.teams).find((t) => t.id === team.id && t.players.length >= ROLES.length);
  const players = {} as Record<Role, RosterPlayer>;
  ROLES.forEach((role, i) => {
    const p = sample?.players[i];
    players[role] = p !== undefined ? { id: p.id, name: p.name } : { id: `${team.id}-${role.toLowerCase()}`, name: `${team.name} ${role}` };
  });
  return { roster: { id: team.id, name: team.name, tag: tagFor(team.name), players }, inferred: sample !== undefined };
}

function parseSeriesFormat(value: unknown): Series['format'] | null {
  const raw = asStr(asObj(value)?.name ?? value)?.toLowerCase().trim();
  if (!raw) return null;
  if (raw.includes('5') || raw.includes('bo5') || raw.includes('best-of-5') || raw.includes('best_of_5')) return 'BO5';
  if (raw.includes('3') || raw.includes('bo3') || raw.includes('best-of-3') || raw.includes('best_of_3')) return 'BO3';
  return null;
}

type AssembleInput = {
  readonly seriesId: string;
  readonly games: readonly RawGame[];
  readonly explicitFormat?: Series['format'] | null;
  readonly seriesFinished?: boolean | null;
  readonly options: AdaptOptions;
  readonly warnings: string[];
  readonly parsedEvents: number;
};

function assembleSeries({ seriesId, games, explicitFormat, seriesFinished, options, warnings, parsedEvents }: AssembleInput): AdaptResult {
  const resolve = createChampionResolver(options.catalog ?? DEFAULT_CATALOG, options.characterNames);
  const sorted = [...games].sort((a, b) => a.number - b.number);
  const usable = sorted.filter((g) => {
    const ok = Number.isInteger(g.number) && g.number >= 1 && g.number <= 5;
    if (!ok) warnings.push(`Skipped GRID game with sequenceNumber ${g.number}: only games 1-5 are supported.`);
    return ok;
  });
  const unique = usable.filter((g, i) => usable.findIndex((o) => o.number === g.number) === i);
  if (unique.length < usable.length) warnings.push('Duplicate GRID game sequence numbers were dropped (kept the first).');
  if (unique.length === 0) return { ok: false, code: 'GRID_SERIES_EMPTY', message: 'GRID payload contains no games numbered 1-5.' };

  const teamsById = new Map<string, { id: string; name: string }>();
  for (const g of unique) for (const t of g.teams) if (!teamsById.has(t.id)) teamsById.set(t.id, { id: t.id, name: t.name });
  const teamList = [...teamsById.values()];
  const [teamA, teamB] = teamList;
  if (teamList.length !== 2 || teamA === undefined || teamB === undefined) {
    return { ok: false, code: 'GRID_TEAMS_UNSUPPORTED', message: `Expected exactly 2 teams across the series, found ${teamList.length}.` };
  }

  const rosterA = rosterFor(teamA, unique);
  const rosterB = rosterFor(teamB, unique);
  if (rosterA.inferred || rosterB.inferred) {
    warnings.push('Player roles are inferred from GRID roster order (TOP, JUNGLE, MID, ADC, SUPPORT); GRID does not label roles.');
  }

  const outGames: Game[] = [];
  for (const g of unique) {
    const gameId = `${seriesId}-g${g.number}`;
    const label = `Game ${g.number}`;
    const sideTeams = new Map<Side, TeamId>();
    for (const t of g.teams) if (t.side !== null && !sideTeams.has(t.side)) sideTeams.set(t.side, t.id);
    let blueTeamId = sideTeams.get('BLUE');
    let redTeamId = sideTeams.get('RED');
    if (blueTeamId === undefined || redTeamId === undefined || blueTeamId === redTeamId) {
      blueTeamId = g.teams[0]?.id ?? teamA.id;
      redTeamId = blueTeamId === teamA.id ? teamB.id : teamA.id;
      warnings.push(`${label}: map sides missing in GRID data; assumed ${blueTeamId} is BLUE.`);
    }
    const sideOf = (teamId: TeamId): Side => (teamId === blueTeamId ? 'BLUE' : 'RED');

    let draftInput = g.draft;
    if (draftInput.length > DRAFT_SEQUENCE.length) {
      warnings.push(`${label}: ${draftInput.length} draft actions received; only the first ${DRAFT_SEQUENCE.length} are used.`);
      draftInput = draftInput.slice(0, DRAFT_SEQUENCE.length);
    }
    const firstDrafter = draftInput[0]?.drafterId;
    const firstPickTeamId = firstDrafter === blueTeamId || firstDrafter === redTeamId ? firstDrafter : blueTeamId;
    if (draftInput.length > 0 && firstPickTeamId !== firstDrafter) {
      warnings.push(`${label}: first drafter is not a series team; defaulted first selection to BLUE.`);
    }
    const secondPickTeamId = firstPickTeamId === blueTeamId ? redTeamId : blueTeamId;

    const draft: DraftAction[] = [];
    let mismatches = 0;
    draftInput.forEach((raw, slot) => {
      const spec = DRAFT_SEQUENCE[slot];
      if (spec === undefined) return;
      const expectedTeam = spec.orderTeam === 'FIRST' ? firstPickTeamId : secondPickTeamId;
      const teamId = raw.drafterId === blueTeamId || raw.drafterId === redTeamId ? raw.drafterId : expectedTeam;
      const kind = raw.kind ?? spec.kind;
      if (teamId !== expectedTeam || kind !== spec.kind) mismatches += 1;
      const champ = resolve(raw.character);
      if (!champ.known) warnings.push(`${label} slot ${slot}: unknown champion "${champ.label}" kept as "${champ.championId}".`);
      draft.push({ slot, side: sideOf(teamId), teamId, kind, championId: champ.championId });
    });
    if (mismatches > 0) {
      warnings.push(`${label}: ${mismatches} draft action(s) do not match the canonical 20-slot order; kept as reported by GRID.`);
    }

    const winner = g.teams.find((t) => t.won === true)?.id ?? null;
    const status: Game['status'] = g.finished ? 'FINISHED' : g.started ? 'LIVE' : draft.length > 0 ? 'DRAFT' : 'PENDING';

    const stats: PlayerGameStat[] = [];
    for (const t of g.teams) {
      if (t.id !== blueTeamId && t.id !== redTeamId) continue;
      t.players.slice(0, ROLES.length).forEach((p, i) => {
        const role = ROLES[i];
        if (role === undefined) return;
        const champ = resolve(p.character);
        if (!champ.known) warnings.push(`${label}: unknown champion "${champ.label}" on player ${p.name}.`);
        stats.push({ playerId: p.id, playerName: p.name, teamId: t.id, role, championId: champ.championId, kills: p.kills, deaths: p.deaths, assists: p.assists });
      });
    }
    if (g.objectiveTotals.length > 0) {
      warnings.push(`${label}: GRID Series State exposes objective totals only (${g.objectiveTotals.join('; ')}); no timestamps, so no positional objective events were created.`);
    }

    const objectives: ObjectiveEvent[] = g.objectives
      .filter((o) => o.teamId === null || o.teamId === blueTeamId || o.teamId === redTeamId)
      .slice(0, 400)
      .map((o, i) => ({ id: `${gameId}-obj-${String(i + 1).padStart(2, '0')}`, gameId, ...o }));

    outGames.push({
      id: gameId,
      number: g.number as Game['number'],
      status,
      blueTeamId,
      redTeamId,
      firstPickTeamId,
      winnerTeamId: status === 'FINISHED' ? winner : null,
      ...(g.durationMs !== undefined ? { durationMs: g.durationMs } : {}),
      draft,
      objectives,
      ...(stats.length > 0 ? { playerStats: stats } : {}),
    });
  }

  const maxNumber = Math.max(...outGames.map((g) => g.number));
  let format: Series['format'];
  if (explicitFormat === 'BO3' || explicitFormat === 'BO5') {
    format = explicitFormat;
  } else {
    // Avoid misclassifying an in-progress 2-0 Bo5 as a finished Bo3 when GRID omits format.
    format = maxNumber > 3 || seriesFinished === false ? 'BO5' : 'BO3';
    warnings.push(`Series format inferred as ${format} from ${outGames.length} game(s); GRID payload did not state best-of.`);
  }
  if (options.patch === undefined) warnings.push('Patch is not present in the GRID payload; recorded as "unknown".');

  const kindLabel = options.source === 'GRID_LIVE' ? 'GRID live' : 'GRID file';
  const candidate: Series = {
    id: `grid-${seriesId}`,
    title: bounded(`${teamA.name} vs ${teamB.name} (${kindLabel} ${seriesId})`, 200),
    patch: options.patch ?? 'unknown',
    format,
    teams: [rosterA.roster, rosterB.roster],
    teamIds: [teamA.id, teamB.id],
    games: outGames,
    source: options.source,
    fetchedAt: options.fetchedAt ?? new Date().toISOString(),
  };
  const checked = parseSeries(candidate);
  if (!checked.success) {
    return { ok: false, code: 'GRID_SHAPE_UNRECOGNIZED', message: `Adapted GRID series failed schema validation: ${describeZodError(checked.error)}` };
  }
  return {
    ok: true,
    series: checked.data,
    warnings: capWarnings(warnings),
    parsedEvents,
  };
}

const MAX_WARNINGS = 40;
function capWarnings(warnings: readonly string[]): readonly string[] {
  if (warnings.length <= MAX_WARNINGS) return warnings;
  return [...warnings.slice(0, MAX_WARNINGS), `(+${warnings.length - MAX_WARNINGS} more warnings truncated)`];
}

// ---------------------------------------------------------------------------
// Series State JSON
// ---------------------------------------------------------------------------

const OBJECTIVE_TOTAL_LABELS: Readonly<Record<string, string>> = {
  slayvoidgrub: 'voidgrubs',
  slaydragon: 'dragons',
  slayriftherald: 'heralds',
  slayatakhan: 'atakhan',
  slaybaron: 'barons',
  destroytower: 'towers',
};

function locateSeriesNode(json: unknown): Obj | null {
  const root = asObj(json);
  if (root === null) return null;
  const data = asObj(root.data);
  const candidates = [data?.seriesState, data?.series, root.seriesState, root.series];
  for (const c of candidates) {
    const obj = asObj(c);
    if (obj !== null) return obj;
  }
  return Array.isArray(root.games) ? root : null;
}

/** Returns true when the payload is a GraphQL envelope whose series node is explicitly null. */
export function isNullSeriesPayload(json: unknown): boolean {
  const data = asObj(asObj(json)?.data ?? null);
  return data !== null && (data.seriesState === null || data.series === null) && locateSeriesNode(json) === null;
}

export function adaptSeriesState(json: unknown, options: AdaptOptions): AdaptResult {
  const node = locateSeriesNode(json);
  if (node === null) {
    return isNullSeriesPayload(json)
      ? { ok: false, code: 'GRID_SERIES_NOT_FOUND', message: 'GRID returned no series for that id.' }
      : { ok: false, code: 'GRID_SHAPE_UNRECOGNIZED', message: 'Expected a GRID Series State payload ({ data: { seriesState: { games: [...] } } }).' };
  }
  const warnings: string[] = [];
  const seriesId = safeId(asStr(node.id), 'unknown');
  const explicitFormat = parseSeriesFormat(node.format);
  const seriesFinished = typeof node.finished === 'boolean' ? node.finished : null;
  let parsedEvents = 0;
  const games: RawGame[] = asArr(node.games).flatMap((value, idx) => {
    const g = asObj(value);
    if (g === null) return [];
    const number = asInt(g.sequenceNumber) ?? idx + 1;
    const teams = asArr(g.teams).flatMap((t) => {
      const raw = rawTeam(t);
      return raw === null ? [] : [raw];
    });
    const draft = asArr(g.draftActions)
      .flatMap((a, actionIdx) => {
        const obj = asObj(a);
        return obj === null ? [] : [{ obj, seq: asInt(obj.sequenceNumber) ?? actionIdx + 1, idx: actionIdx }];
      })
      .sort((a, b) => a.seq - b.seq || a.idx - b.idx)
      .map(({ obj: a }): RawDraft => {
        const type = asStr(a.type)?.toLowerCase();
        return {
          kind: type === 'ban' ? 'BAN' : type === 'pick' ? 'PICK' : null,
          drafterId: asStr(asObj(a.drafter)?.id ?? null),
          // Official GRID Series State uses `draftable`; keep `character` as fallback for custom/legacy files.
          character: a.draftable ?? a.character,
        };
      });
    const totals: string[] = [];
    for (const t of asArr(g.teams)) {
      const team = asObj(t);
      const parts = asArr(team?.objectives).flatMap((o) => {
        const obj = asObj(o);
        const type = normalizeChampionName(asStr(obj?.type ?? null) ?? '');
        const count = asCount(obj?.completionCount, 400);
        parsedEvents += 1;
        return count > 0 ? [`${count} ${OBJECTIVE_TOTAL_LABELS[type] ?? type}`] : [];
      });
      if (parts.length > 0) totals.push(`${bounded(asStr(team?.name ?? null) ?? 'team', 40)}: ${parts.join(', ')}`);
    }
    parsedEvents += draft.length + teams.reduce((n, t) => n + t.players.length, 0);
    return [{ number, started: g.started === true, finished: g.finished === true, teams, draft, objectives: [], objectiveTotals: totals }];
  });
  if (games.length === 0) return { ok: false, code: 'GRID_SERIES_EMPTY', message: 'GRID series contains no games.' };
  return assembleSeries({ seriesId, games, explicitFormat, seriesFinished, options, warnings, parsedEvents });
}

// ---------------------------------------------------------------------------
// Series events JSONL
// ---------------------------------------------------------------------------

/** GRID map units span ~0..14870 with the origin at the blue base (bottom-left). */
const GRID_MAP_SIZE = 14_870;
const toNeutral = (v: number): number => Math.round(Math.max(0, Math.min(100, (v / GRID_MAP_SIZE) * 100)) * 10) / 10;

const EVENT_OBJECTIVE_KIND: Readonly<Record<string, ObjectiveKind>> = {
  'team-completed-slayvoidgrub': 'VOIDGRUBS',
  'team-completed-slaydragon': 'DRAGON',
  'team-completed-slayriftherald': 'HERALD',
  'team-completed-slayatakhan': 'ATAKHAN',
  'team-completed-slaybaron': 'BARON',
  'team-destroyed-tower': 'TOWER',
};

function matchObjectiveKind(eventType: string): ObjectiveKind | undefined {
  const direct = EVENT_OBJECTIVE_KIND[eventType];
  if (direct !== undefined) return direct;
  if (/^team-completed-slay.*(dragon|drake)$/.test(eventType)) return 'DRAGON';
  if (/^team-completed-slay.*grub/.test(eventType)) return 'VOIDGRUBS';
  if (/^team-completed-slay.*herald/.test(eventType)) return 'HERALD';
  if (/^team-completed-slay.*baron/.test(eventType)) return 'BARON';
  if (/^team-completed-slay.*atakhan/.test(eventType)) return 'ATAKHAN';
  return undefined;
}

const LANES: Readonly<Record<string, MapLane>> = { top: 'TOP', mid: 'MID', middle: 'MID', bot: 'BOT', bottom: 'BOT', river: 'RIVER' };

type FlatEvent = { readonly type: string; readonly actor: Obj | null; readonly target: Obj | null; readonly atMs: number | null; readonly raw: Obj };

type Bucket = { events: FlatEvent[] };

export function adaptEventsJsonl(lines: readonly unknown[], options: AdaptOptions): AdaptResult {
  const warnings: string[] = [];
  const buckets: Bucket[] = [{ events: [] }];
  let seriesIdRaw: string | null = null;
  let parsedEvents = 0;
  let envelopes = 0;

  for (const line of lines) {
    const env = asObj(line);
    if (env === null) continue;
    envelopes += 1;
    seriesIdRaw ??= asStr(env.seriesId);
    const envAt = Date.parse(asStr(env.occurredAt) ?? '');
    const inner = Array.isArray(env.events) ? env.events : typeof env.type === 'string' ? [env] : [];
    for (const e of inner) {
      const ev = asObj(e);
      const type = asStr(ev?.type ?? null)?.toLowerCase();
      if (ev === null || type === undefined) continue;
      parsedEvents += 1;
      const evAt = Date.parse(asStr(ev.occurredAt) ?? '');
      const atMs = Number.isFinite(evAt) ? evAt : Number.isFinite(envAt) ? envAt : null;
      const current = buckets[buckets.length - 1];
      current?.events.push({ type, actor: asObj(ev.actor), target: asObj(ev.target), atMs, raw: ev });
      if (type === 'series-ended-game') buckets.push({ events: [] });
    }
  }
  if (envelopes === 0) return { ok: false, code: 'GRID_SHAPE_UNRECOGNIZED', message: 'No GRID event envelopes found in JSONL.' };

  const unknownTypes = new Map<string, number>();
  const games: RawGame[] = [];
  buckets.forEach((bucket, idx) => {
    if (bucket.events.length === 0) return;
    const started = bucket.events.find((e) => e.type === 'series-started-game');
    const ended = bucket.events.find((e) => e.type === 'series-ended-game');
    const startState = asObj(started?.target?.state ?? null);
    const endState = asObj(ended?.target?.state ?? null);
    const number = asNum(startState?.sequenceNumber) ?? asNum(endState?.sequenceNumber) ?? idx + 1;
    const clockZero = started?.atMs ?? null;

    const teamMap = new Map<string, RawTeam>();
    for (const t of [...asArr(startState?.teams), ...asArr(endState?.teams)]) {
      const raw = rawTeam(t);
      if (raw === null) continue;
      const prev = teamMap.get(raw.id);
      teamMap.set(raw.id, {
        id: raw.id,
        name: prev?.name ?? raw.name,
        side: prev?.side ?? raw.side,
        won: raw.won ?? prev?.won ?? null,
        players: raw.players.length > 0 ? raw.players : prev?.players ?? [],
      });
    }

    const draft: RawDraft[] = [];
    const objectives: RawObjective[] = [];
    for (const e of bucket.events) {
      if (e.type === 'team-banned-character' || e.type === 'team-picked-character') {
        draft.push({ kind: e.type === 'team-banned-character' ? 'BAN' : 'PICK', drafterId: asStr(e.actor?.id ?? null), character: e.target });
        continue;
      }
      const kind = matchObjectiveKind(e.type);
      if (kind !== undefined) {
        if (clockZero === null || e.atMs === null) {
          unknownTypes.set(`${e.type} (no game clock)`, (unknownTypes.get(`${e.type} (no game clock)`) ?? 0) + 1);
          continue;
        }
        const position = asObj(
          e.target?.position ??
            asObj(e.target?.state ?? null)?.position ??
            asObj(e.actor?.state ?? null)?.position ??
            e.raw.position ??
            null,
        );
        const px = asNum(position?.x);
        const py = asNum(position?.y);
        const lane = LANES[asStr(e.target?.lane ?? null)?.toLowerCase() ?? ''];
        objectives.push({
          atMs: Math.max(0, Math.round(e.atMs - clockZero)),
          kind,
          teamId: asStr(e.actor?.id ?? null),
          ...(lane !== undefined ? { lane } : {}),
          ...(px !== null && py !== null ? { x: toNeutral(px), y: Math.round((100 - toNeutral(py)) * 10) / 10 } : {}),
        });
        continue;
      }
      if (e.type !== 'series-started-game' && e.type !== 'series-ended-game') {
        unknownTypes.set(e.type, (unknownTypes.get(e.type) ?? 0) + 1);
      }
    }
    if (teamMap.size === 0) {
      warnings.push(`Event block ${idx + 1}: no series-started-game/series-ended-game team state; block skipped.`);
      return;
    }
    const durationMs = clockZero !== null && ended?.atMs != null ? Math.max(0, Math.round(ended.atMs - clockZero)) : undefined;
    games.push({
      number,
      started: started !== undefined,
      finished: ended !== undefined,
      teams: [...teamMap.values()],
      draft,
      objectives: objectives.sort((a, b) => a.atMs - b.atMs),
      objectiveTotals: [],
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  });

  const ignored = [...unknownTypes.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (ignored.length > 0) {
    warnings.push(`Ignored unsupported GRID event types: ${ignored.slice(0, 10).map(([t, n]) => `${t} x${n}`).join(', ')}${ignored.length > 10 ? ', …' : ''}.`);
  }
  if (games.length === 0) return { ok: false, code: 'GRID_SERIES_EMPTY', message: 'GRID events contain no recognizable games.' };
  return assembleSeries({ seriesId: safeId(seriesIdRaw, 'events'), games, options, warnings, parsedEvents });
}
