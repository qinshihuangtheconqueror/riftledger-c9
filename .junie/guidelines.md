# JetBrains Junie Guidelines — RiftLedger (Cloud9 x JetBrains Hackathon)

## Project Mission
RiftLedger is a League of Legends **Macro Scouting & Hard Fearless Draft Management System** built on official **GRID Esports Data** schemas (`api-op.grid.gg` Central Data GraphQL, Series State GraphQL, and GRID File Download JSON/JSONL).

## Non-Negotiable Engineering Rules
1. **Frozen Domain Contract (`src/domain/types.ts` & `src/domain/constants.ts`)**: Never break canonical 20-slot tournament draft order (`BAN F,S,F,S,F,S | PICK F,S,S,F,F,S | BAN S,F,S,F | PICK S,F,F,S`) or 2026 First Selection (`firstPickTeamId` decoupled from map `blueTeamId`/`redTeamId`).
2. **Hard Fearless Invariants**:
   - Previous-game `PICK` champions from EITHER team lock globally across Games 1..5 (`HARD` mode).
   - `BAN` actions NEVER lock into subsequent games.
   - No recommendation may return a locked or already-used champion.
   - Deterministic tie-breaking (`championId` ascending, then `ROLES` order) so identical inputs produce byte-identical output.
3. **Honest Statistics & Provenance**:
   - Every macro KPI must carry `sampleGames` (`n`), Wilson 90% confidence intervals where applicable, `ConfidenceTier` (`INSUFFICIENT` < 3, `THIN` < 5, `LOW` < 10, `SOLID` >= 10), and `sourceGameIds`.
   - Never mislabel `DEMO` fixtures as `GRID_LIVE` match data.
4. **Security & Zero IP Infringement**:
   - `GRID_API_KEY` stays strictly server-side (`server/config.ts`); never expose it to Vite/browser bundles or `/api/*` responses.
   - Only call fixed GRID HTTPS endpoints in `GRID_ALLOWLIST` (no caller-supplied URLs).
   - Use neutral geometric SVG map diagrams and 3-character text champion tokens only — zero Riot copyrighted artwork or splash assets.
5. **Verification Gate**:
   - Run `pnpm run check` (`tsc --noEmit` + `vitest run`) and `pnpm run build` before finishing any task.
   - Exercise API routes via JetBrains HTTP Client (`http/riftledger.http`).
