import type { DraftSlotSpec, Role } from './types.js';

export const ROLES: readonly Role[] = ['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT'] as const;

/**
 * Canonical 20-slot pro tournament draft order:
 * BAN 1:  F, S, F, S, F, S
 * PICK 1: F, S, S, F, F, S
 * BAN 2:  S, F, S, F
 * PICK 2: S, F, F, S
 * Under standard rules FIRST = BLUE, SECOND = RED; under 2026 First Selection rules
 * `game.firstPickTeamId` can be set to either side independently of map side.
 */
export const DRAFT_SEQUENCE: readonly DraftSlotSpec[] = [
  { slot: 0, phase: 'BAN_1', orderTeam: 'FIRST', kind: 'BAN', label: 'BAN 1' },
  { slot: 1, phase: 'BAN_1', orderTeam: 'SECOND', kind: 'BAN', label: 'BAN 1' },
  { slot: 2, phase: 'BAN_1', orderTeam: 'FIRST', kind: 'BAN', label: 'BAN 2' },
  { slot: 3, phase: 'BAN_1', orderTeam: 'SECOND', kind: 'BAN', label: 'BAN 2' },
  { slot: 4, phase: 'BAN_1', orderTeam: 'FIRST', kind: 'BAN', label: 'BAN 3' },
  { slot: 5, phase: 'BAN_1', orderTeam: 'SECOND', kind: 'BAN', label: 'BAN 3' },
  { slot: 6, phase: 'PICK_1', orderTeam: 'FIRST', kind: 'PICK', label: 'P1' },
  { slot: 7, phase: 'PICK_1', orderTeam: 'SECOND', kind: 'PICK', label: 'P1' },
  { slot: 8, phase: 'PICK_1', orderTeam: 'SECOND', kind: 'PICK', label: 'P2' },
  { slot: 9, phase: 'PICK_1', orderTeam: 'FIRST', kind: 'PICK', label: 'P2' },
  { slot: 10, phase: 'PICK_1', orderTeam: 'FIRST', kind: 'PICK', label: 'P3' },
  { slot: 11, phase: 'PICK_1', orderTeam: 'SECOND', kind: 'PICK', label: 'P3' },
  { slot: 12, phase: 'BAN_2', orderTeam: 'SECOND', kind: 'BAN', label: 'BAN 4' },
  { slot: 13, phase: 'BAN_2', orderTeam: 'FIRST', kind: 'BAN', label: 'BAN 4' },
  { slot: 14, phase: 'BAN_2', orderTeam: 'SECOND', kind: 'BAN', label: 'BAN 5' },
  { slot: 15, phase: 'BAN_2', orderTeam: 'FIRST', kind: 'BAN', label: 'BAN 5' },
  { slot: 16, phase: 'PICK_2', orderTeam: 'SECOND', kind: 'PICK', label: 'P4' },
  { slot: 17, phase: 'PICK_2', orderTeam: 'FIRST', kind: 'PICK', label: 'P4' },
  { slot: 18, phase: 'PICK_2', orderTeam: 'FIRST', kind: 'PICK', label: 'P5' },
  { slot: 19, phase: 'PICK_2', orderTeam: 'SECOND', kind: 'PICK', label: 'P5' },
] as const;

export const OBJECTIVE_TIMINGS_MS = {
  DRAGON_FIRST_SPAWN: 300_000, // 5:00
  VOIDGRUBS_FIRST_SPAWN: 360_000, // 6:00
  VOIDGRUBS_DESPAWN: 825_000, // 13:45
  HERALD_SPAWN: 840_000, // 14:00
  BARON_SPAWN: 1_500_000, // 25:00
} as const;

export const GRID_ALLOWLIST = {
  CENTRAL_DATA: 'https://api-op.grid.gg/central-data/graphql',
  SERIES_STATE: 'https://api-op.grid.gg/live-data-feed/series-state/graphql',
} as const;

export const UPLOAD_LIMITS = {
  MAX_BYTES: 10 * 1024 * 1024, // 10 MiB
  MAX_JSONL_LINES: 50_000,
  MAX_LINE_BYTES: 256 * 1024, // 256 KiB
  MAX_JSON_DEPTH: 32,
} as const;
