/**
 * Strict Zod boundary schemas for every request body RiftLedger accepts.
 *
 * Type note: Zod 3 infers optional props as `x?: T | undefined`, which is not assignable to the
 * frozen domain types under `exactOptionalPropertyTypes`. At runtime Zod never materialises an
 * absent key (JSON cannot carry `undefined`), so the `parse*` helpers below cast the parsed value
 * to the frozen domain type exactly once, at the HTTP boundary. Nothing else in the codebase casts.
 */
import { z } from 'zod';
import { UPLOAD_LIMITS } from './constants.js';
import type { FearlessRuleset, Series, TeamId } from './types.js';

const MAX_ID = 128;
const MAX_NAME = 80;
const MAX_TITLE = 200;
const MAX_OBJECTIVES_PER_GAME = 400;
const MAX_JUNGLE_EVENTS_PER_GAME = 200;
const MAX_SERIES_PER_REQUEST = 50;

const idString = z.string().min(1).max(MAX_ID);
const nameString = z.string().min(1).max(MAX_NAME);
export const championIdSchema = z.string().regex(/^[a-z0-9_-]{1,40}$/, 'championId must be lowercase alphanumeric');
const coordinate = z.number().finite().min(0).max(100);
const timeMs = z.number().int().min(0).max(4 * 60 * 60 * 1000);
const gameNumber = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]);

const roleSchema = z.enum(['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT']);
const sideSchema = z.enum(['BLUE', 'RED']);
const objectiveKindSchema = z.enum(['VOIDGRUBS', 'DRAGON', 'HERALD', 'ATAKHAN', 'BARON', 'TOWER']);
const mapLaneSchema = z.enum(['TOP', 'MID', 'BOT', 'RIVER']);

export const draftActionSchema = z
  .object({
    slot: z.number().int().min(0).max(19),
    side: sideSchema,
    teamId: idString,
    kind: z.enum(['BAN', 'PICK']),
    championId: championIdSchema,
  })
  .strict();

export const objectiveEventSchema = z
  .object({
    id: idString,
    gameId: idString,
    atMs: timeMs,
    kind: objectiveKindSchema,
    teamId: idString.nullable(),
    lane: mapLaneSchema.optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
  })
  .strict();

export const jungleEventSchema = z
  .object({
    id: idString,
    gameId: idString,
    atMs: timeMs,
    teamId: idString,
    kind: z.enum(['START_SIDE', 'FIRST_GANK', 'WARD_PRE_OBJ']),
    lane: mapLaneSchema,
    startSide: z.enum(['TOP_SIDE', 'BOT_SIDE']).optional(),
    targetObjective: objectiveKindSchema.optional(),
    leadTimeSec: z.number().finite().min(0).max(600).optional(),
    x: coordinate,
    y: coordinate,
  })
  .strict();

const goldValue = z.number().int().min(0).max(100_000);
const goldDiff = z.number().int().min(-50_000).max(50_000);

export const playerGameStatSchema = z
  .object({
    playerId: idString,
    playerName: nameString,
    teamId: idString,
    role: roleSchema,
    championId: championIdSchema,
    kills: z.number().int().min(0).max(200),
    deaths: z.number().int().min(0).max(200),
    assists: z.number().int().min(0).max(400),
    goldAt10: goldValue.optional(),
    goldDiffAt10: goldDiff.optional(),
    goldAt15: goldValue.optional(),
    goldDiffAt15: goldDiff.optional(),
  })
  .strict();

export const gameSchema = z
  .object({
    id: idString,
    number: gameNumber,
    status: z.enum(['PENDING', 'DRAFT', 'LIVE', 'FINISHED']),
    blueTeamId: idString,
    redTeamId: idString,
    firstPickTeamId: idString,
    winnerTeamId: idString.nullable(),
    durationMs: timeMs.optional(),
    draft: z.array(draftActionSchema).max(20),
    objectives: z.array(objectiveEventSchema).max(MAX_OBJECTIVES_PER_GAME),
    jungleEvents: z.array(jungleEventSchema).max(MAX_JUNGLE_EVENTS_PER_GAME).optional(),
    playerStats: z.array(playerGameStatSchema).max(10).optional(),
  })
  .strict()
  .superRefine((game, ctx) => {
    if (game.blueTeamId === game.redTeamId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['redTeamId'], message: 'blueTeamId and redTeamId must be distinct' });
    }
    if (game.firstPickTeamId !== game.blueTeamId && game.firstPickTeamId !== game.redTeamId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['firstPickTeamId'], message: 'firstPickTeamId must be blueTeamId or redTeamId' });
    }
    if (game.winnerTeamId !== null && game.winnerTeamId !== game.blueTeamId && game.winnerTeamId !== game.redTeamId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['winnerTeamId'], message: 'winnerTeamId must be blueTeamId, redTeamId, or null' });
    }
  });

const rosterPlayerSchema = z.object({ id: idString, name: nameString }).strict();

export const teamRosterSchema = z
  .object({
    id: idString,
    name: nameString,
    tag: z.string().min(1).max(8),
    players: z
      .object({
        TOP: rosterPlayerSchema,
        JUNGLE: rosterPlayerSchema,
        MID: rosterPlayerSchema,
        ADC: rosterPlayerSchema,
        SUPPORT: rosterPlayerSchema,
      })
      .strict(),
  })
  .strict();

export const seriesSchema = z
  .object({
    id: idString,
    title: z.string().min(1).max(MAX_TITLE),
    patch: z.string().min(1).max(32),
    format: z.enum(['BO3', 'BO5']),
    teams: z.tuple([teamRosterSchema, teamRosterSchema]),
    teamIds: z.tuple([idString, idString]),
    games: z.array(gameSchema).min(1).max(5),
    source: z.enum(['DEMO', 'GRID_LIVE', 'GRID_FILE']),
    fetchedAt: z.string().min(1).max(64),
  })
  .strict()
  .superRefine((series, ctx) => {
    if (series.teamIds[0] === series.teamIds[1]) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['teamIds'], message: 'Series teamIds must be distinct' });
    }
    if (series.teams[0].id !== series.teamIds[0] || series.teams[1].id !== series.teamIds[1]) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['teams'], message: 'teams[i].id must match teamIds[i]' });
    }
    const seenGames = new Set<number>();
    series.games.forEach((g, idx) => {
      if (seenGames.has(g.number)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['games', idx, 'number'], message: `Duplicate game number ${g.number}` });
      }
      seenGames.add(g.number);
      if (!series.teamIds.includes(g.blueTeamId) || !series.teamIds.includes(g.redTeamId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['games', idx], message: 'Game blueTeamId/redTeamId must belong to series teamIds' });
      }
    });
  });

export const fearlessRulesetSchema = z
  .object({
    mode: z.enum(['HARD', 'NONE', 'CUSTOM']),
    resetBeforeGame: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
  })
  .strict();

export const recommendRequestSchema = z
  .object({
    series: seriesSchema,
    currentGame: gameNumber,
    ruleset: fearlessRulesetSchema.optional(),
    teamId: idString.optional(),
  })
  .strict();

export const macroRequestSchema = z
  .object({
    seriesList: z.array(seriesSchema).min(1).max(MAX_SERIES_PER_REQUEST),
    teamId: idString,
    patchFilter: z.string().min(1).max(32).optional(),
  })
  .strict();

export const exportBriefRequestSchema = z
  .object({
    series: seriesSchema,
    seriesList: z.array(seriesSchema).min(1).max(MAX_SERIES_PER_REQUEST).optional(),
    currentGame: gameNumber,
    ruleset: fearlessRulesetSchema.optional(),
    teamId: idString,
  })
  .strict();

export const importRequestSchema = z
  .object({
    filename: z.string().min(1).max(255),
    // Character bound only; the exact UTF-8 byte limit is enforced by parseUpload (413).
    content: z.string().min(1).max(UPLOAD_LIMITS.MAX_BYTES * 4),
  })
  .strict();

export const GRID_SERIES_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const StlLoadRequestSchema = z.object({
  seriesId: z.string().regex(GRID_SERIES_ID_PATTERN, 'seriesId must match [A-Za-z0-9_-]{1,64}'),
}).strict();

export const StlListQuerySchema = z.object({
  team: z.string().max(200).optional(),
  event: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

export const gridSeriesRequestSchema = z
  .object({
    seriesId: z.string().regex(GRID_SERIES_ID_PATTERN, 'seriesId must match [A-Za-z0-9_-]{1,64}'),
  })
  .strict();

// ---------------------------------------------------------------------------
// Domain-typed request shapes (see the type note at the top of this file).
// ---------------------------------------------------------------------------

type GameNumber = 1 | 2 | 3 | 4 | 5;

export type RecommendRequest = {
  readonly series: Series;
  readonly currentGame: GameNumber;
  readonly ruleset?: FearlessRuleset;
  readonly teamId?: TeamId;
};

export type MacroRequest = {
  readonly seriesList: readonly Series[];
  readonly teamId: TeamId;
  readonly patchFilter?: string;
};

export type ExportBriefRequest = {
  readonly series: Series;
  readonly seriesList?: readonly Series[];
  readonly currentGame: GameNumber;
  readonly ruleset?: FearlessRuleset;
  readonly teamId: TeamId;
};

export type ImportRequest = z.infer<typeof importRequestSchema>;
export type GridSeriesRequest = z.infer<typeof gridSeriesRequestSchema>;

export type SafeParse<T> = { readonly success: true; readonly data: T } | { readonly success: false; readonly error: z.ZodError };

function typedSafeParse<T>(schema: z.ZodTypeAny, input: unknown): SafeParse<T> {
  const result = schema.safeParse(input);
  return result.success ? { success: true, data: result.data as T } : { success: false, error: result.error };
}

export const parseSeries = (input: unknown): SafeParse<Series> => typedSafeParse<Series>(seriesSchema, input);
export const parseRecommendRequest = (input: unknown): SafeParse<RecommendRequest> =>
  typedSafeParse<RecommendRequest>(recommendRequestSchema, input);
export const parseMacroRequest = (input: unknown): SafeParse<MacroRequest> =>
  typedSafeParse<MacroRequest>(macroRequestSchema, input);
export const parseExportBriefRequest = (input: unknown): SafeParse<ExportBriefRequest> =>
  typedSafeParse<ExportBriefRequest>(exportBriefRequestSchema, input);
export const parseImportRequest = (input: unknown): SafeParse<ImportRequest> =>
  typedSafeParse<ImportRequest>(importRequestSchema, input);
export const parseGridSeriesRequest = (input: unknown): SafeParse<GridSeriesRequest> =>
  typedSafeParse<GridSeriesRequest>(gridSeriesRequestSchema, input);

/** Human-readable, bounded summary of a ZodError (paths + messages, never input values). */
export function describeZodError(error: z.ZodError, maxIssues = 5): string {
  const parts = error.issues.slice(0, maxIssues).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(body)';
    return `${path}: ${issue.message}`;
  });
  const extra = error.issues.length > maxIssues ? ` (+${error.issues.length - maxIssues} more)` : '';
  return `${parts.join('; ')}${extra}`;
}
