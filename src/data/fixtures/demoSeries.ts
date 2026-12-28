/**
 * Synthetic DEMO fixtures (clearly labelled `source: 'DEMO'`). These are NOT real match results:
 * drafts, objectives, jungle pathing and gold numbers are hand-authored / seeded to exercise the
 * Hard Fearless engine and the macro scout. Every series is generated from the compact per-game
 * spec tables below; legality (slot owners, Hard Fearless locks, role coverage) is proven in
 * tests/server.test.ts rather than asserted at import time.
 */
import { DRAFT_SEQUENCE, ROLES } from '../../domain/constants.js';
import type {
  DraftAction,
  Game,
  JungleEvent,
  MapLane,
  ObjectiveEvent,
  ObjectiveKind,
  PlayerGameStat,
  Role,
  Series,
  Side,
  TeamId,
  TeamRoster,
} from '../../domain/types.js';

// ---------------------------------------------------------------------------
// Rosters (placeholder handles: demo data never claims to describe real players)
// ---------------------------------------------------------------------------

function roster(id: TeamId, name: string, tag: string): TeamRoster {
  const label: Record<Role, string> = { TOP: 'Top', JUNGLE: 'Jungle', MID: 'Mid', ADC: 'ADC', SUPPORT: 'Support' };
  const player = (role: Role) => ({ id: `${id}-${role.toLowerCase()}`, name: `${tag} ${label[role]}` });
  return {
    id,
    name,
    tag,
    players: {
      TOP: player('TOP'),
      JUNGLE: player('JUNGLE'),
      MID: player('MID'),
      ADC: player('ADC'),
      SUPPORT: player('SUPPORT'),
    },
  };
}

const ROSTERS = {
  c9: roster('c9', 'Cloud9', 'C9'),
  fly: roster('fly', 'FlyQuest', 'FLY'),
  tl: roster('tl', 'Team Liquid', 'TL'),
  g2: roster('g2', 'G2 Esports', 'G2'),
} as const;

type TeamKey = keyof typeof ROSTERS;
type SideCode = 'B' | 'R';
type RoleCode = 'T' | 'J' | 'M' | 'A' | 'S';
type LaneCode = 'TOP' | 'MID' | 'BOT';

const ROLE_BY_CODE: Readonly<Record<RoleCode, Role>> = { T: 'TOP', J: 'JUNGLE', M: 'MID', A: 'ADC', S: 'SUPPORT' };

// ---------------------------------------------------------------------------
// Compact spec tables
// ---------------------------------------------------------------------------

type MacroSpec = {
  /** Team that secures the first voidgrub camp, and when (seconds). */
  readonly grubs: readonly [SideCode, number];
  /** Dragon takers in order (e.g. 'BRB') and first dragon time in seconds. */
  readonly drakes: string;
  readonly firstDrakeAt: number;
  readonly herald: readonly [SideCode, LaneCode];
  readonly atakhan?: SideCode;
  readonly barons: string;
  /** Space separated destroyer+lane tokens, e.g. 'BB RT BM' (B destroys a bot tower, ...). */
  readonly towers: string;
  readonly start: readonly ['TOP_SIDE' | 'BOT_SIDE', 'TOP_SIDE' | 'BOT_SIDE'];
  /** First gank lane + second for blue then red. */
  readonly ganks: readonly [readonly [LaneCode, number], readonly [LaneCode, number]];
  /** Vision lead (seconds) before the first contested objective, blue then red. */
  readonly wardLead: readonly [number, number];
};

type GameSpec = {
  readonly n: 1 | 2 | 3 | 4 | 5;
  readonly blue: TeamKey;
  readonly red: TeamKey;
  /** Which map side owns FIRST in DRAFT_SEQUENCE (2026 First Selection: may be RED). */
  readonly first: SideCode;
  /** Present => FINISHED game; absent => DRAFT game truncated at `draftUntil`. */
  readonly winner?: SideCode;
  readonly minutes?: number;
  readonly draftUntil?: number;
  /** FIRST team's five bans, in its ban-slot order (slots 0, 2, 4, 13, 15). */
  readonly firstBans: string;
  /** SECOND team's five bans, in its ban-slot order (slots 1, 3, 5, 12, 14). */
  readonly secondBans: string;
  /** FIRST team's picks `champ/RoleCode` in pick-slot order (6, 9, 10, 17, 18). */
  readonly firstPicks: string;
  /** SECOND team's picks `champ/RoleCode` in pick-slot order (7, 8, 11, 16, 19). */
  readonly secondPicks: string;
  readonly macro?: MacroSpec;
};

type SeriesSpec = {
  readonly id: string;
  readonly title: string;
  readonly patch: string;
  readonly teams: readonly [TeamKey, TeamKey];
  readonly games: readonly GameSpec[];
};

const SERIES_SPECS: readonly SeriesSpec[] = [
  {
    id: 'demo-c9-fly-bo5',
    title: '[DEMO] Cloud9 vs FlyQuest — synthetic BO5 (Game 4 draft live)',
    patch: '26.1',
    teams: ['c9', 'fly'],
    games: [
      {
        n: 1, blue: 'c9', red: 'fly', first: 'B', winner: 'B', minutes: 31,
        firstBans: 'tristana skarner ahri leona sejuani',
        secondBans: 'corki xayah taliyah nautilus jax',
        firstPicks: 'azir/M vi/J varus/A rell/S ksante/T',
        secondPicks: 'orianna/M kalista/A maokai/J rakan/S rumble/T',
        macro: {
          grubs: ['B', 372], drakes: 'BRB', firstDrakeAt: 455, herald: ['B', 'TOP'], barons: 'B',
          towers: 'BT RB BM BT BB BM', start: ['BOT_SIDE', 'TOP_SIDE'],
          ganks: [['TOP', 205], ['BOT', 248]], wardLead: [62, 41],
        },
      },
      {
        n: 2, blue: 'fly', red: 'c9', first: 'B', winner: 'B', minutes: 34,
        firstBans: 'corki aurora jhin leona viego',
        secondBans: 'tristana ashe syndra alistar wukong',
        firstPicks: 'taliyah/M ezreal/A skarner/J braum/S gnar/T',
        secondPicks: 'ahri/M xayah/A sejuani/J nautilus/S jax/T',
        macro: {
          grubs: ['B', 366], drakes: 'BBRB', firstDrakeAt: 318, herald: ['B', 'MID'], atakhan: 'B', barons: 'B',
          towers: 'BB BM RT BB BT BM BB', start: ['TOP_SIDE', 'BOT_SIDE'],
          ganks: [['MID', 180], ['TOP', 226]], wardLead: [48, 55],
        },
      },
      {
        n: 3, blue: 'c9', red: 'fly', first: 'R', winner: 'B', minutes: 29,
        firstBans: 'corki tristana kaisa thresh leesin',
        secondBans: 'yone zeri lucian bard xinzhao',
        firstPicks: 'aurora/M jhin/A viego/J leona/S aatrox/T',
        secondPicks: 'syndra/M ashe/A wukong/J alistar/S renekton/T',
        macro: {
          grubs: ['B', 381], drakes: 'BB', firstDrakeAt: 470, herald: ['B', 'BOT'], barons: 'B',
          towers: 'BB BM BT RT BB BM', start: ['BOT_SIDE', 'BOT_SIDE'],
          ganks: [['BOT', 192], ['MID', 260]], wardLead: [70, 38],
        },
      },
      {
        n: 4, blue: 'fly', red: 'c9', first: 'R', draftUntil: 8,
        firstBans: 'corki tristana zeri',
        secondBans: 'kaisa lucian sivir',
        firstPicks: 'smolder/A',
        secondPicks: 'xinzhao/J',
      },
    ],
  },
  {
    id: 'demo-c9-tl-bo5',
    title: '[DEMO] Cloud9 vs Team Liquid — synthetic BO5 (Game 5 decider, First Selection)',
    patch: '26.1',
    teams: ['c9', 'tl'],
    games: [
      {
        n: 1, blue: 'c9', red: 'tl', first: 'B', winner: 'B', minutes: 30,
        firstBans: 'yone aurora ashe leona skarner',
        secondBans: 'corki xayah jax braum viego',
        firstPicks: 'azir/M vi/J kalista/A rell/S ksante/T',
        secondPicks: 'orianna/M varus/A sejuani/J nautilus/S renekton/T',
        macro: {
          grubs: ['B', 368], drakes: 'RBB', firstDrakeAt: 330, herald: ['B', 'TOP'], barons: 'B',
          towers: 'BT BM RB BT BM BB', start: ['TOP_SIDE', 'BOT_SIDE'],
          ganks: [['TOP', 198], ['BOT', 236]], wardLead: [58, 44],
        },
      },
      {
        n: 2, blue: 'tl', red: 'c9', first: 'R', winner: 'B', minutes: 36,
        firstBans: 'corki ahri jhin leona wukong',
        secondBans: 'yone tristana kaisa alistar leesin',
        firstPicks: 'aurora/M skarner/J xayah/A rakan/S gnar/T',
        secondPicks: 'syndra/M ezreal/A viego/J braum/S jax/T',
        macro: {
          grubs: ['R', 375], drakes: 'BBRB', firstDrakeAt: 312, herald: ['B', 'BOT'], atakhan: 'B', barons: 'B',
          towers: 'BB RT BM BB BT BM RB BB', start: ['BOT_SIDE', 'TOP_SIDE'],
          ganks: [['BOT', 172], ['TOP', 214]], wardLead: [66, 51],
        },
      },
      {
        n: 3, blue: 'c9', red: 'tl', first: 'R', winner: 'B', minutes: 32,
        firstBans: 'corki kaisa xinzhao lulu yone',
        secondBans: 'viktor lucian leesin milio jayce',
        firstPicks: 'ahri/M jhin/A wukong/J alistar/S aatrox/T',
        secondPicks: 'taliyah/M ashe/A maokai/J leona/S rumble/T',
        macro: {
          grubs: ['B', 364], drakes: 'BRB', firstDrakeAt: 440, herald: ['B', 'MID'], barons: 'B',
          towers: 'BM BT RB BB BM BT', start: ['TOP_SIDE', 'TOP_SIDE'],
          ganks: [['MID', 188], ['MID', 241]], wardLead: [72, 40],
        },
      },
      {
        n: 4, blue: 'tl', red: 'c9', first: 'B', winner: 'B', minutes: 33,
        firstBans: 'yone tristana zeri thresh poppy',
        secondBans: 'leblanc akali caitlyn bard gragas',
        firstPicks: 'viktor/M lucian/A leesin/J milio/S ambessa/T',
        secondPicks: 'corki/M kaisa/A xinzhao/J renata/S jayce/T',
        macro: {
          grubs: ['R', 378], drakes: 'BBB', firstDrakeAt: 322, herald: ['R', 'TOP'], atakhan: 'B', barons: 'B',
          towers: 'BB RT BM BB BT BB', start: ['BOT_SIDE', 'BOT_SIDE'],
          ganks: [['BOT', 176], ['TOP', 230]], wardLead: [54, 60],
        },
      },
      {
        n: 5, blue: 'tl', red: 'c9', first: 'R', draftUntil: 9,
        firstBans: 'zeri leblanc bard',
        secondBans: 'caitlyn akali thresh',
        firstPicks: 'yone/M',
        secondPicks: 'missfortune/A lulu/S',
      },
    ],
  },
  {
    id: 'demo-c9-g2-bo5',
    title: '[DEMO] Cloud9 vs G2 Esports — synthetic BO5 (flex-heavy, Game 3 draft)',
    patch: '26.2',
    teams: ['c9', 'g2'],
    games: [
      {
        n: 1, blue: 'c9', red: 'g2', first: 'B', winner: 'R', minutes: 32,
        firstBans: 'azir corki kalista rell sylas',
        secondBans: 'ksante vi taliyah nautilus jayce',
        firstPicks: 'aurora/T poppy/J neeko/M smolder/A karma/S',
        secondPicks: 'gragas/T yone/M maokai/J tristana/A brand/S',
        macro: {
          grubs: ['R', 362], drakes: 'RRB', firstDrakeAt: 468, herald: ['R', 'TOP'], atakhan: 'R', barons: 'R',
          towers: 'RT RT BB RM RT RB RM', start: ['BOT_SIDE', 'TOP_SIDE'],
          ganks: [['BOT', 210], ['TOP', 168]], wardLead: [37, 74],
        },
      },
      {
        n: 2, blue: 'g2', red: 'c9', first: 'R', winner: 'R', minutes: 35,
        firstBans: 'azir kalista leblanc nautilus ksante',
        secondBans: 'vi orianna xayah rell skarner',
        firstPicks: 'hwei/M kaisa/A taliyah/J rakan/S sylas/T',
        secondPicks: 'corki/M lucian/A wukong/J zyra/S rumble/T',
        macro: {
          grubs: ['B', 364], drakes: 'RRBR', firstDrakeAt: 452, herald: ['B', 'TOP'], barons: 'R',
          towers: 'BT RB RM BT RB RM RT', start: ['TOP_SIDE', 'BOT_SIDE'],
          ganks: [['TOP', 171], ['BOT', 222]], wardLead: [70, 46],
        },
      },
      {
        n: 3, blue: 'c9', red: 'g2', first: 'R', draftUntil: 9,
        firstBans: 'azir ksante kalista',
        secondBans: 'varus xayah viego',
        firstPicks: 'jayce/M',
        secondPicks: 'vi/J nautilus/S',
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Generator helpers
// ---------------------------------------------------------------------------

const DEMO_FETCHED_AT = '2026-01-15T00:00:00.000Z';

const words = (text: string): string[] => text.split(/\s+/).filter((w) => w.length > 0);

type PickSpec = { readonly championId: string; readonly role: Role };

function parsePicks(text: string): PickSpec[] {
  const out: PickSpec[] = [];
  for (const token of words(text)) {
    const [championId, code] = token.split('/');
    const role = code !== undefined && code in ROLE_BY_CODE ? ROLE_BY_CODE[code as RoleCode] : undefined;
    if (championId !== undefined && role !== undefined) out.push({ championId, role });
  }
  return out;
}

const otherSide = (side: Side): Side => (side === 'BLUE' ? 'RED' : 'BLUE');
const sideOf = (code: SideCode): Side => (code === 'B' ? 'BLUE' : 'RED');

/** mulberry32 seeded from a string: deterministic, dependency-free PRNG for synthetic stats. */
function seededRandom(seedText: string): () => number {
  let seed = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    seed = Math.imul(seed ^ seedText.charCodeAt(i), 16777619);
  }
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildDraft(spec: GameSpec, blueId: TeamId, redId: TeamId): DraftAction[] {
  const firstSide = sideOf(spec.first);
  const queues = {
    FIRST: { BAN: words(spec.firstBans), PICK: parsePicks(spec.firstPicks).map((p) => p.championId) },
    SECOND: { BAN: words(spec.secondBans), PICK: parsePicks(spec.secondPicks).map((p) => p.championId) },
  };
  const limit = spec.draftUntil ?? DRAFT_SEQUENCE.length;
  const actions: DraftAction[] = [];
  for (const slotSpec of DRAFT_SEQUENCE) {
    if (actions.length >= limit) break;
    const championId = queues[slotSpec.orderTeam][slotSpec.kind].shift();
    if (championId === undefined) break;
    const side = slotSpec.orderTeam === 'FIRST' ? firstSide : otherSide(firstSide);
    actions.push({
      slot: slotSpec.slot,
      side,
      teamId: side === 'BLUE' ? blueId : redId,
      kind: slotSpec.kind,
      championId,
    });
  }
  return actions;
}

// Neutral normalized rift: x grows to the right, y grows downward; blue base bottom-left.
const PIT = { TOP_RIVER: { x: 32, y: 30 }, BOT_RIVER: { x: 68, y: 70 }, ATAKHAN: { x: 46, y: 46 } } as const;
const RED_TOWERS: Readonly<Record<LaneCode, readonly { x: number; y: number }[]>> = {
  TOP: [{ x: 30, y: 6 }, { x: 55, y: 8 }, { x: 72, y: 10 }],
  MID: [{ x: 58, y: 42 }, { x: 64, y: 34 }, { x: 72, y: 26 }],
  BOT: [{ x: 94, y: 70 }, { x: 92, y: 45 }, { x: 90, y: 28 }],
};
const LANE_OF_CODE: Readonly<Record<string, LaneCode>> = { T: 'TOP', M: 'MID', B: 'BOT' };
const MIRROR_LANE: Readonly<Record<LaneCode, LaneCode>> = { TOP: 'BOT', MID: 'MID', BOT: 'TOP' };

/** Position of the n-th tower (0-based) lost by `owner` in `lane`; blue towers are the point-reflection. */
function towerPosition(owner: Side, lane: LaneCode, index: number): { x: number; y: number } {
  const tier = Math.min(index, 2);
  if (owner === 'RED') return RED_TOWERS[lane][tier] ?? { x: 50, y: 50 };
  const mirrored = RED_TOWERS[MIRROR_LANE[lane]][tier] ?? { x: 50, y: 50 };
  return { x: 100 - mirrored.x, y: 100 - mirrored.y };
}

function buildObjectives(gameId: string, macro: MacroSpec, teamOf: (c: SideCode) => TeamId): ObjectiveEvent[] {
  const events: Omit<ObjectiveEvent, 'id'>[] = [];
  const push = (atSec: number, kind: ObjectiveKind, taker: SideCode, extra: { lane?: MapLane; x: number; y: number }) => {
    events.push({ gameId, atMs: atSec * 1000, kind, teamId: teamOf(taker), ...extra });
  };

  push(macro.grubs[1], 'VOIDGRUBS', macro.grubs[0], { lane: 'TOP', ...PIT.TOP_RIVER });
  [...macro.drakes].forEach((code, i) => {
    if (code === 'B' || code === 'R') push(macro.firstDrakeAt + i * 330, 'DRAGON', code, { lane: 'BOT', ...PIT.BOT_RIVER });
  });
  push(870, 'HERALD', macro.herald[0], { lane: macro.herald[1], ...PIT.TOP_RIVER });
  if (macro.atakhan !== undefined) push(1245, 'ATAKHAN', macro.atakhan, { lane: 'RIVER', ...PIT.ATAKHAN });
  [...macro.barons].forEach((code, i) => {
    if (code === 'B' || code === 'R') push(1580 + i * 420, 'BARON', code, { lane: 'TOP', ...PIT.TOP_RIVER });
  });

  const lost: Record<string, number> = {};
  words(macro.towers).forEach((token, i) => {
    const destroyer = token[0] === 'B' || token[0] === 'R' ? (token[0] as SideCode) : undefined;
    const lane = LANE_OF_CODE[token[1] ?? ''];
    if (destroyer === undefined || lane === undefined) return;
    const owner = otherSide(sideOf(destroyer));
    const key = `${owner}:${lane}`;
    const index = lost[key] ?? 0;
    lost[key] = index + 1;
    push(640 + i * 140, 'TOWER', destroyer, { lane, ...towerPosition(owner, lane, index) });
  });

  return events
    .sort((a, b) => a.atMs - b.atMs)
    .map((event, i) => ({ id: `${gameId}-obj-${String(i + 1).padStart(2, '0')}`, ...event }));
}

const GANK_SPOT: Readonly<Record<LaneCode, { x: number; y: number }>> = {
  TOP: { x: 12, y: 14 },
  MID: { x: 50, y: 50 },
  BOT: { x: 86, y: 88 },
};
const START_SPOT: Readonly<Record<Side, Record<'TOP_SIDE' | 'BOT_SIDE', { x: number; y: number }>>> = {
  BLUE: { TOP_SIDE: { x: 24, y: 46 }, BOT_SIDE: { x: 52, y: 76 } },
  RED: { TOP_SIDE: { x: 48, y: 24 }, BOT_SIDE: { x: 76, y: 54 } },
};

function buildJungleEvents(gameId: string, macro: MacroSpec, objectives: readonly ObjectiveEvent[], blueId: TeamId, redId: TeamId): JungleEvent[] {
  const events: Omit<JungleEvent, 'id'>[] = [];
  const firstGrubs = objectives.find((o) => o.kind === 'VOIDGRUBS');
  const firstDrake = objectives.find((o) => o.kind === 'DRAGON');
  ([['BLUE', blueId, 0], ['RED', redId, 1]] as const).forEach(([side, teamId, idx]) => {
    const startSide = macro.start[idx];
    events.push({
      gameId, atMs: 90_000, teamId, kind: 'START_SIDE', lane: startSide === 'TOP_SIDE' ? 'TOP' : 'BOT', startSide,
      ...START_SPOT[side][startSide],
    });
    const [gankLane, gankSec] = macro.ganks[idx];
    const offset = side === 'BLUE' ? -2 : 2;
    events.push({
      gameId, atMs: gankSec * 1000, teamId, kind: 'FIRST_GANK', lane: gankLane,
      x: GANK_SPOT[gankLane].x + offset, y: GANK_SPOT[gankLane].y - offset,
    });
    const lead = macro.wardLead[idx];
    for (const [target, extra] of [[firstDrake, 0], [firstGrubs, 12]] as const) {
      if (target === undefined) continue;
      const leadTimeSec = lead + extra;
      const pit = target.kind === 'DRAGON' ? PIT.BOT_RIVER : PIT.TOP_RIVER;
      events.push({
        gameId, atMs: Math.max(0, target.atMs - leadTimeSec * 1000), teamId, kind: 'WARD_PRE_OBJ', lane: 'RIVER',
        targetObjective: target.kind, leadTimeSec, x: pit.x + (side === 'BLUE' ? -6 : 6), y: pit.y + (side === 'BLUE' ? 4 : -4),
      });
    }
  });
  return events
    .sort((a, b) => a.atMs - b.atMs)
    .map((event, i) => ({ id: `${gameId}-jg-${String(i + 1).padStart(2, '0')}`, ...event }));
}

const GOLD_BASE_AT_10: Readonly<Record<Role, number>> = { TOP: 3400, JUNGLE: 3150, MID: 3550, ADC: 3600, SUPPORT: 2350 };

function buildPlayerStats(gameId: string, spec: GameSpec, blue: TeamRoster, red: TeamRoster): PlayerGameStat[] {
  const rand = seededRandom(gameId);
  const firstIsBlue = spec.first === 'B';
  const bluePicks = parsePicks(firstIsBlue ? spec.firstPicks : spec.secondPicks);
  const redPicks = parsePicks(firstIsBlue ? spec.secondPicks : spec.firstPicks);
  const blueWon = spec.winner === 'B';
  const stats: PlayerGameStat[] = [];
  const diffs = new Map<Role, { d10: number; d15: number }>();
  for (const role of ROLES) {
    const bias = blueWon ? 140 : -140;
    const d10 = Math.round((rand() - 0.5) * 1100 + bias);
    const d15 = Math.round(d10 * 1.55 + (rand() - 0.5) * 500 + bias);
    diffs.set(role, { d10, d15 });
  }
  const emit = (team: TeamRoster, picks: readonly PickSpec[], isBlue: boolean) => {
    const won = isBlue === blueWon;
    for (const pick of picks) {
      const diff = diffs.get(pick.role) ?? { d10: 0, d15: 0 };
      const sign = isBlue ? 1 : -1;
      const base10 = GOLD_BASE_AT_10[pick.role];
      const player = team.players[pick.role];
      stats.push({
        playerId: player.id,
        playerName: player.name,
        teamId: team.id,
        role: pick.role,
        championId: pick.championId,
        kills: Math.floor(rand() * (won ? 8 : 4)) + (pick.role === 'SUPPORT' ? 0 : 1),
        deaths: Math.floor(rand() * (won ? 3 : 6)) + (won ? 0 : 1),
        assists: Math.floor(rand() * (won ? 12 : 7)) + 2,
        goldAt10: Math.round(base10 + (sign * diff.d10) / 2),
        goldDiffAt10: sign * diff.d10,
        goldAt15: Math.round(base10 * 1.62 + (sign * diff.d15) / 2),
        goldDiffAt15: sign * diff.d15,
      });
    }
  };
  emit(blue, bluePicks, true);
  emit(red, redPicks, false);
  return stats;
}

function buildGame(seriesId: string, spec: GameSpec): Game {
  const blue = ROSTERS[spec.blue];
  const red = ROSTERS[spec.red];
  const id = `${seriesId}-g${spec.n}`;
  const teamOf = (code: SideCode): TeamId => (code === 'B' ? blue.id : red.id);
  const draft = buildDraft(spec, blue.id, red.id);
  const base = {
    id,
    number: spec.n,
    blueTeamId: blue.id,
    redTeamId: red.id,
    firstPickTeamId: teamOf(spec.first),
    draft,
  };
  if (spec.winner === undefined || spec.macro === undefined) {
    return { ...base, status: 'DRAFT', winnerTeamId: null, objectives: [] };
  }
  const objectives = buildObjectives(id, spec.macro, teamOf);
  return {
    ...base,
    status: 'FINISHED',
    winnerTeamId: teamOf(spec.winner),
    durationMs: (spec.minutes ?? 32) * 60_000,
    objectives,
    jungleEvents: buildJungleEvents(id, spec.macro, objectives, blue.id, red.id),
    playerStats: buildPlayerStats(id, spec, blue, red),
  };
}

function buildSeries(spec: SeriesSpec): Series {
  const [a, b] = spec.teams;
  return {
    id: spec.id,
    title: spec.title,
    patch: spec.patch,
    format: 'BO5',
    teams: [ROSTERS[a], ROSTERS[b]],
    teamIds: [a, b],
    games: spec.games.map((g) => buildGame(spec.id, g)),
    source: 'DEMO',
    fetchedAt: DEMO_FETCHED_AT,
  };
}

export const DEMO_SERIES: readonly Series[] = SERIES_SPECS.map(buildSeries);

export const DEMO_WARNINGS: readonly string[] = [
  'DEMO fixtures are synthetic (hand-authored drafts, seeded stats) and do not describe real matches.',
  'Team comfort values in the champion catalog are estimates, not scraped data.',
];

// ---------------------------------------------------------------------------
// GRID-shaped samples (synthetic, used by the import demo buttons and adapter tests)
// ---------------------------------------------------------------------------

const GRID_TEAMS = {
  c9: { id: 'grid-team-c9', name: 'Cloud9' },
  tl: { id: 'grid-team-tl', name: 'Team Liquid' },
} as const;

type GridSampleGame = {
  readonly n: number;
  readonly blue: keyof typeof GRID_TEAMS;
  readonly red: keyof typeof GRID_TEAMS;
  readonly firstIsBlue: boolean;
  readonly blueWon: boolean;
  readonly firstBans: readonly string[];
  readonly secondBans: readonly string[];
  readonly firstPicks: readonly string[];
  readonly secondPicks: readonly string[];
  /** Picks for blue then red in roster order TOP, JUNGLE, MID, ADC, SUPPORT. */
  readonly blueRoster: readonly string[];
  readonly redRoster: readonly string[];
  readonly blueObjectives: Readonly<Record<string, number>>;
  readonly redObjectives: Readonly<Record<string, number>>;
};

const GRID_SAMPLE_GAMES: readonly GridSampleGame[] = [
  {
    n: 1, blue: 'c9', red: 'tl', firstIsBlue: true, blueWon: true,
    firstBans: ['Aurora', 'Yone', 'Corki', 'Kalista', 'Skarner'],
    secondBans: ['Vi', 'Ahri', 'Varus', 'Rakan', 'Jax'],
    firstPicks: ['Azir', "Kai'Sa", 'Lee Sin', 'Rell', "K'Sante"],
    secondPicks: ['Orianna', 'Miss Fortune', 'Xin Zhao', 'Nautilus', 'Rumble'],
    blueRoster: ["K'Sante", 'Lee Sin', 'Azir', "Kai'Sa", 'Rell'],
    redRoster: ['Rumble', 'Xin Zhao', 'Orianna', 'Miss Fortune', 'Nautilus'],
    blueObjectives: { slayVoidGrub: 3, slayDragon: 3, slayRiftHerald: 1, slayBaron: 1, destroyTower: 8 },
    redObjectives: { slayVoidGrub: 3, slayDragon: 1, destroyTower: 3 },
  },
  {
    n: 2, blue: 'tl', red: 'c9', firstIsBlue: false, blueWon: true,
    firstBans: ['Aurora', 'Corki', 'Kalista', 'Wukong', 'Alistar'],
    secondBans: ['Yone', 'Ahri', 'Varus', 'Viego', 'Thresh'],
    firstPicks: ['Syndra', 'Ezreal', 'Sejuani', 'Braum', 'Gnar'],
    secondPicks: ['Taliyah', 'Xayah', 'Vi', 'Leona', 'Jayce'],
    blueRoster: ['Jayce', 'Vi', 'Taliyah', 'Xayah', 'Leona'],
    redRoster: ['Gnar', 'Sejuani', 'Syndra', 'Ezreal', 'Braum'],
    blueObjectives: { slayVoidGrub: 6, slayDragon: 4, slayRiftHerald: 1, slayAtakhan: 1, slayBaron: 1, destroyTower: 9 },
    redObjectives: { slayDragon: 1, destroyTower: 2 },
  },
];

function gridDraftActions(game: GridSampleGame) {
  const firstTeam = GRID_TEAMS[game.firstIsBlue ? game.blue : game.red];
  const secondTeam = GRID_TEAMS[game.firstIsBlue ? game.red : game.blue];
  const queues = {
    FIRST: { BAN: [...game.firstBans], PICK: [...game.firstPicks] },
    SECOND: { BAN: [...game.secondBans], PICK: [...game.secondPicks] },
  };
  return DRAFT_SEQUENCE.map((slotSpec) => {
    const name = queues[slotSpec.orderTeam][slotSpec.kind].shift() ?? 'Unknown';
    const team = slotSpec.orderTeam === 'FIRST' ? firstTeam : secondTeam;
    return {
      type: slotSpec.kind === 'BAN' ? 'ban' : 'pick',
      sequenceNumber: String(slotSpec.slot + 1),
      drafter: { id: team.id, type: 'team' },
      draftable: { id: `char-${name.toLowerCase().replace(/[^a-z0-9]/g, '')}`, type: 'champion', name },
    };
  });
}

function gridTeam(key: keyof typeof GRID_TEAMS, side: 'blue' | 'red', won: boolean, picks: readonly string[], objectives: Readonly<Record<string, number>>, seed: string) {
  const team = GRID_TEAMS[key];
  const rand = seededRandom(seed);
  const roleNames = ['Top', 'Jungle', 'Mid', 'Bot', 'Support'];
  return {
    id: team.id,
    name: team.name,
    side,
    won,
    objectives: Object.entries(objectives).map(([type, completionCount]) => ({ type, completionCount })),
    players: picks.map((name, i) => ({
      id: `${team.id}-p${i + 1}`,
      name: `${team.name} ${roleNames[i] ?? 'Sub'}`,
      character: { id: `char-${name.toLowerCase().replace(/[^a-z0-9]/g, '')}`, name },
      kills: Math.floor(rand() * (won ? 7 : 3)) + 1,
      deaths: Math.floor(rand() * (won ? 3 : 6)),
      assists: Math.floor(rand() * 10) + 2,
      netWorth: Math.round(9000 + rand() * 6000 + (won ? 2500 : 0)),
    })),
  };
}

/** Synthetic GRID Series State GraphQL response (`{ data: { seriesState } }`) for import/demo. */
export const SAMPLE_GRID_STATE = {
  data: {
    seriesState: {
      id: 'sample-0001',
      format: 'best-of-5',
      started: true,
      finished: false,
      games: GRID_SAMPLE_GAMES.map((game) => ({
        sequenceNumber: game.n,
        started: true,
        finished: true,
        draftActions: gridDraftActions(game),
        teams: [
          gridTeam(game.blue, 'blue', game.blueWon, game.blueRoster, game.blueObjectives, `sample-${game.n}-blue`),
          gridTeam(game.red, 'red', !game.blueWon, game.redRoster, game.redObjectives, `sample-${game.n}-red`),
        ],
      })),
    },
  },
} as const;

/** Pretty-printed `SAMPLE_GRID_STATE` ready for one-click upload testing. */
export const SAMPLE_GRID_STATE_JSON: string = JSON.stringify(SAMPLE_GRID_STATE, null, 2);

/** Synthetic GRID series events (JSONL, one envelope per line) for a single finished game. */
export const SAMPLE_GRID_EVENTS_JSONL: string = (() => {
  const seriesId = 'sample-0002';
  const start = Date.parse('2026-01-10T18:00:00.000Z');
  const game = GRID_SAMPLE_GAMES[0];
  if (game === undefined) return '';
  const lines: unknown[] = [];
  let seq = 0;
  const line = (offsetSec: number, event: Record<string, unknown>) => {
    seq += 1;
    lines.push({
      id: `${seriesId}-evt-${String(seq).padStart(3, '0')}`,
      occurredAt: new Date(start + offsetSec * 1000).toISOString(),
      sequenceNumber: seq,
      seriesId,
      events: [{ id: `${seriesId}-e${seq}`, ...event }],
    });
  };
  const blue = GRID_TEAMS[game.blue];
  const red = GRID_TEAMS[game.red];
  // GRID map units: ~0..14870 on both axes, origin bottom-left (blue base).
  const pos = (x: number, y: number) => ({ x, y });

  // Draft happens in champion select, before the game clock starts (negative offsets).
  gridDraftActions(game).forEach((action, i) => {
    line(-300 + i * 10, {
      type: action.type === 'ban' ? 'team-banned-character' : 'team-picked-character',
      actor: { type: 'team', id: action.drafter.id },
      target: { type: 'character', id: action.draftable.id, name: action.draftable.name },
    });
  });
  line(0, {
    type: 'series-started-game',
    actor: { type: 'series', id: seriesId },
    target: {
      type: 'game', id: `${seriesId}-g1`,
      state: { sequenceNumber: 1, teams: [{ ...blue, side: 'blue' }, { ...red, side: 'red' }] },
    },
  });
  const objective = (sec: number, type: string, team: { id: string }, x: number, y: number, lane?: string) =>
    line(sec, { type, actor: { type: 'team', id: team.id }, target: { type: 'objective', ...(lane ? { lane } : {}), position: pos(x, y) } });
  objective(372, 'team-completed-slayVoidGrub', blue, 4760, 10400);
  objective(455, 'team-completed-slayDragon', blue, 9860, 4400);
  line(512, { type: 'player-killed-player', actor: { type: 'player', id: 'grid-team-c9-p2' }, target: { type: 'player', id: 'grid-team-tl-p1' } });
  objective(640, 'team-destroyed-tower', blue, 13900, 4300, 'bot');
  objective(785, 'team-completed-slayDragon', red, 9860, 4400);
  objective(870, 'team-completed-slayRiftHerald', blue, 4760, 10400, 'top');
  objective(1115, 'team-completed-slayDragon', blue, 9860, 4400);
  objective(1580, 'team-completed-slayBaron', blue, 4760, 10400);
  objective(1720, 'team-destroyed-tower', blue, 8800, 8600, 'mid');
  line(1860, {
    type: 'series-ended-game',
    actor: { type: 'series', id: seriesId },
    target: {
      type: 'game', id: `${seriesId}-g1`,
      state: {
        sequenceNumber: 1,
        teams: [
          gridTeam(game.blue, 'blue', true, game.blueRoster, {}, 'jsonl-blue'),
          gridTeam(game.red, 'red', false, game.redRoster, {}, 'jsonl-red'),
        ],
      },
    },
  });
  return lines.map((l) => JSON.stringify(l)).join('\n');
})();
