/**
 * Frozen shared domain contracts for RiftLedger (Cloud9 x JetBrains Category 2).
 * All modules (engine, server GRID adapters, web UI, tests) consume these immutable types.
 */

export type TeamId = string;
export type ChampionId = string;
export type Role = 'TOP' | 'JUNGLE' | 'MID' | 'ADC' | 'SUPPORT';
export type Side = 'BLUE' | 'RED';
export type DraftActionKind = 'BAN' | 'PICK';
export type DraftPhase = 'BAN_1' | 'PICK_1' | 'BAN_2' | 'PICK_2';
export type FearlessMode = 'HARD' | 'NONE' | 'CUSTOM';
export type DataSourceKind = 'DEMO' | 'GRID_LIVE' | 'GRID_FILE';
export type ObjectiveKind = 'VOIDGRUBS' | 'DRAGON' | 'HERALD' | 'ATAKHAN' | 'BARON' | 'TOWER';
export type MapLane = 'TOP' | 'MID' | 'BOT' | 'RIVER';
export type ConfidenceTier = 'INSUFFICIENT' | 'THIN' | 'LOW' | 'SOLID';

export interface DraftSlotSpec {
  readonly slot: number; // 0..19
  readonly phase: DraftPhase;
  readonly orderTeam: 'FIRST' | 'SECOND';
  readonly kind: DraftActionKind;
  readonly label: string; // e.g. B1, R1, B2, R4
}

export interface DraftAction {
  readonly slot: number;
  readonly side: Side;
  readonly teamId: TeamId;
  readonly kind: DraftActionKind;
  readonly championId: ChampionId;
}

export interface ObjectiveEvent {
  readonly id: string;
  readonly gameId: string;
  readonly atMs: number;
  readonly kind: ObjectiveKind;
  readonly teamId: TeamId | null;
  readonly lane?: MapLane;
  readonly x?: number; // 0..100 normalized neutral rift coordinate
  readonly y?: number; // 0..100 normalized neutral rift coordinate
}

export interface JungleEvent {
  readonly id: string;
  readonly gameId: string;
  readonly atMs: number;
  readonly teamId: TeamId;
  readonly kind: 'START_SIDE' | 'FIRST_GANK' | 'WARD_PRE_OBJ';
  readonly lane: MapLane;
  readonly startSide?: 'TOP_SIDE' | 'BOT_SIDE';
  readonly targetObjective?: ObjectiveKind;
  readonly leadTimeSec?: number;
  readonly x: number; // 0..100
  readonly y: number; // 0..100
}

export interface PlayerGameStat {
  readonly playerId: string;
  readonly playerName: string;
  readonly teamId: TeamId;
  readonly role: Role;
  readonly championId: ChampionId;
  readonly kills: number;
  readonly deaths: number;
  readonly assists: number;
  readonly goldAt10?: number;
  readonly goldDiffAt10?: number;
  readonly goldAt15?: number;
  readonly goldDiffAt15?: number;
}

export interface Game {
  readonly id: string;
  readonly number: 1 | 2 | 3 | 4 | 5;
  readonly status: 'PENDING' | 'DRAFT' | 'LIVE' | 'FINISHED';
  readonly blueTeamId: TeamId;
  readonly redTeamId: TeamId;
  /** 2026 First Selection support: decouples draft pick order from map side when configured. */
  readonly firstPickTeamId: TeamId;
  readonly winnerTeamId: TeamId | null;
  readonly durationMs?: number;
  readonly draft: readonly DraftAction[];
  readonly objectives: readonly ObjectiveEvent[];
  readonly jungleEvents?: readonly JungleEvent[];
  readonly playerStats?: readonly PlayerGameStat[];
}

export interface RosterPlayer {
  readonly id: string;
  readonly name: string;
}

export interface TeamRoster {
  readonly id: TeamId;
  readonly name: string;
  readonly tag: string;
  readonly players: Readonly<Record<Role, RosterPlayer>>;
}

export interface Series {
  readonly id: string;
  readonly title: string;
  readonly patch: string;
  readonly format: 'BO3' | 'BO5';
  readonly teams: readonly [TeamRoster, TeamRoster];
  readonly teamIds: readonly [TeamId, TeamId];
  readonly games: readonly Game[];
  readonly source: DataSourceKind;
  readonly fetchedAt: string;
}

export interface FearlessRuleset {
  readonly mode: FearlessMode;
  /** Only used when mode === 'CUSTOM': clears prior locks before this game number. */
  readonly resetBeforeGame?: 2 | 3 | 4 | 5;
}

export interface FearlessSeriesState {
  readonly series: Series;
  readonly ruleset: FearlessRuleset;
  readonly currentGame: 1 | 2 | 3 | 4 | 5;
  readonly lockedChampionIds: readonly ChampionId[];
  readonly lockedByGame: Readonly<Record<number, readonly ChampionId[]>>;
  readonly nextSlot: number;
  readonly wins: readonly [number, number];
  readonly complete: boolean;
}

export interface ChampionMeta {
  readonly id: ChampionId;
  readonly name: string;
  readonly shortCode: string; // 3-char text token (zero copyrighted Riot art)
  readonly primaryRole: Role;
  readonly roleViability: Readonly<Partial<Record<Role, number>>>; // 0..1
  readonly apRatio: number; // apRatio + adRatio === 1
  readonly adRatio: number;
  readonly engage: number; // 0..1
  readonly frontline: number; // 0..1
  readonly scaling: number; // 0..1
  readonly tags: readonly string[];
}

export interface ChampionCatalog {
  readonly version: string;
  readonly champions: readonly ChampionMeta[];
  /** Key format: sorted `${a}|${b}` -> synergy in [-1, 1]. */
  readonly pairSynergy: Readonly<Record<string, number>>;
  /** teamId -> championId -> role -> comfort in [0, 1]. Missing defaults to 0.5 (disclosed). */
  readonly teamComfort: Readonly<
    Record<TeamId, Readonly<Record<ChampionId, Readonly<Partial<Record<Role, number>>>>>>
  >;
}

export interface PoolCliffAlert {
  readonly teamId: TeamId;
  readonly teamName: string;
  readonly role: Role;
  readonly playerName: string;
  readonly remainingViable: number;
  readonly remainingChampionIds: readonly ChampionId[];
  readonly severity: 'OK' | 'WATCH' | 'CLIFF';
  readonly projectedGame: number;
  readonly recommendation: string;
}

export interface CoachRecommendation {
  readonly championId: ChampionId;
  readonly championName: string;
  readonly action: DraftActionKind;
  readonly role: Role | null;
  readonly score: number; // 0..100
  readonly components: Readonly<{
    poolExhaustion: number;
    pinchBan: number;
    flex: number;
    synergy: number;
    horizon: number;
  }>;
  readonly reasons: readonly string[];
}

export interface RecommendResponse {
  readonly legalCount: number;
  readonly activeTeamId: TeamId | null;
  readonly activeSide: Side | null;
  readonly nextActionKind: DraftActionKind | null;
  readonly nextSlotLabel: string | null;
  readonly selfPei: number;
  readonly opponentPei: number;
  readonly recommendations: readonly CoachRecommendation[];
  readonly cliffs: readonly PoolCliffAlert[];
  readonly warnings: readonly string[];
  readonly computeMs: number;
}

export interface RateMetric {
  readonly rate: number | null;
  readonly count: number;
  readonly total: number;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly confidence: ConfidenceTier;
  readonly sourceGameIds: readonly string[];
}

export interface RoleGoldMetric {
  readonly role: Role;
  readonly sampleGames: number;
  readonly medianGoldDiff10: number | null;
  readonly iqrGoldDiff10: number | null;
  readonly medianGoldDiff15: number | null;
  readonly iqrGoldDiff15: number | null;
  readonly confidence: ConfidenceTier;
}

export interface PrepSheetBullet {
  readonly category: 'DRAFT' | 'EARLY_MACRO' | 'OBJECTIVES';
  readonly headline: string;
  readonly detail: string;
  readonly actionCallout: string;
  readonly confidence: ConfidenceTier;
  readonly sampleGames: number;
  readonly sourceGameIds: readonly string[];
}

export interface HeatmapPoint {
  readonly x: number;
  readonly y: number;
  readonly atMs: number;
  readonly kind: 'FIRST_GANK' | 'WARD_PRE_OBJ' | 'OBJECTIVE';
  readonly label: string;
  readonly gameId: string;
}

export interface MacroProfile {
  readonly teamId: TeamId;
  readonly teamName: string;
  readonly sampleGames: number;
  readonly patchFilter: string | null;
  readonly blueSideWinRate: RateMetric;
  readonly redSideWinRate: RateMetric;
  readonly firstObjectiveRate: RateMetric;
  readonly botStartRate: RateMetric;
  readonly firstGankLaneDist: Readonly<Record<'TOP' | 'MID' | 'BOT', RateMetric>>;
  readonly grubsVsFirstDrakeRatio: Readonly<{
    grubsFirst: number;
    drakeFirst: number;
    ratioText: string;
    sampleGames: number;
    confidence: ConfidenceTier;
    sourceGameIds: readonly string[];
  }>;
  readonly heraldLaneDist: Readonly<Record<'TOP' | 'MID' | 'BOT', number>>;
  readonly preObjVisionLeadSec: Readonly<{
    medianSec: number | null;
    sampleEvents: number;
    confidence: ConfidenceTier;
  }>;
  readonly dragonShare: number | null;
  readonly baronShare: number | null;
  readonly meanFirstObjectiveMs: number | null;
  readonly roleGold: readonly RoleGoldMetric[];
  readonly heatmapPoints: readonly HeatmapPoint[];
  readonly prepSheet: readonly PrepSheetBullet[];
  readonly warnings: readonly string[];
}

export interface ApiEnvelope<T> {
  readonly ok: true;
  readonly data: T;
  readonly source: DataSourceKind;
  readonly warnings: readonly string[];
  readonly fetchedAt: string;
}

export interface ApiErrorEnvelope {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly requestId: string;
}
