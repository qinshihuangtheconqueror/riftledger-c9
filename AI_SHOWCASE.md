# AI Showcase: how RiftLedger was built with agents

*Entry for Cloud9's **Best AI-Powered Workflow Story** bonus prize.*

Every claim here links to a commit, file or test in this repository, and you can check each one with `git show`. Where the repo doesn't record something (prompt text, which model did what, how long a step took), this page says so and leaves it out.

## The commits

Times are git author timestamps (UTC+7). They record when each commit was made, not how long the work took.

| Commit | When | What landed | Tests in repo* |
|---|---|---|---|
| `c9b3e92` | 2026-12-28 10:38 | **Contract freeze:** `src/domain/types.ts`, `src/domain/constants.ts`, `.junie/guidelines.md`, build/test config, 3 `.run/` configs | 0 |
| `0e4ce19` | 2026-12-28 11:08 | **Wave 1:** engine, macro scout, GRID client/adapters, Express API, UI, deploy files. 25 files, **all new**; no frozen file modified | 58 |
| `e264a43` | 2026-12-28 11:26 | **Wave 2:** "resolve all 24 Wave 2 dual cross-review findings (ban scoring, GRID draftable, Custom Fearless, UI & security)" | 60 |
| `ae3d902` | 2026-12-28 15:12 | IntelliJ IDEA **Community Edition** shell run configs and a `build:start` script | 60 |
| `ce07e2c` | 2026-12-29 11:00 | Official Cloud9 `STL_DATA_DIR` streaming loader (`server/stl/loader.ts`), Tab 4 selector | **82** |
| *(this commit)* | 2026-12-30 | Cloudflare Workers target (`worker/index.ts`, `wrangler.jsonc`, `tests/worker.test.ts`), `AI_SHOWCASE.md` | **116** (82 + 34 Worker) |

\*Counted from `it(` / `it.skipIf(` declarations in `git show <sha>:tests/*.ts`. The HEAD count was also checked by running the suite: `vitest run tests/engine.test.ts tests/server.test.ts tests/stlLoader.test.ts` gave **82 passed, 0 failed**.

Confirm the contract really stayed frozen:

```bash
git diff --quiet c9b3e92 HEAD -- src/domain/types.ts src/domain/constants.ts && echo UNCHANGED   # → UNCHANGED
git show --diff-filter=M --name-only --format= 0e4ce19                                           # → (empty: Wave 1 only added files)
```

## The workflow

```mermaid
flowchart LR
  A["Freeze contract<br/>types.ts · constants.ts<br/>.junie/guidelines.md<br/>c9b3e92"] --> B["Disjoint file ownership<br/>engine · server · web · tests"]
  B --> C["Parallel agents<br/>Wave 1 · 0e4ce19"]
  C --> G1{"Gate<br/>pnpm run check"}
  G1 --> D["Dual independent<br/>cross-review"]
  D --> E["24 findings fixed<br/>Wave 2 · e264a43"]
  E --> G2{"Gate<br/>pnpm run check"}
  G2 --> F["Later waves<br/>ae3d902 · ce07e2c<br/>Workers target"]
  F -.->|"same frozen contract"| B
```

## 1. The prompt that worked: write the contract first

The prompt text isn't committed. What the repo does keep is the contract it set up. `.junie/guidelines.md` landed in the **same commit** as the frozen types (`c9b3e92`), before any implementation existed. Its rules are concrete and testable:

> **Frozen Domain Contract (`src/domain/types.ts` & `src/domain/constants.ts`)**: Never break canonical 20-slot tournament draft order (`BAN F,S,F,S,F,S | PICK F,S,S,F,F,S | BAN S,F,S,F | PICK S,F,F,S`) or 2026 First Selection (`firstPickTeamId` decoupled from map `blueTeamId`/`redTeamId`).

> `BAN` actions NEVER lock into subsequent games. · No recommendation may return a locked or already-used champion. · Deterministic tie-breaking (`championId` ascending, then `ROLES` order) so identical inputs produce byte-identical output.

> Every macro KPI must carry `sampleGames` (`n`), Wilson 90% confidence intervals where applicable, `ConfidenceTier` (`INSUFFICIENT` < 3, `THIN` < 5, `LOW` < 10, `SOLID` >= 10), and `sourceGameIds`.

> `GRID_API_KEY` stays strictly server-side … Only call fixed GRID HTTPS endpoints in `GRID_ALLOWLIST` (no caller-supplied URLs).

> Run `pnpm run check` (`tsc --noEmit` + `vitest run`) and `pnpm run build` before finishing any task.

**Why it unlocked parallel work.** The shared vocabulary existed before any agent wrote code: `DraftAction`, `Series`, `RecommendResponse`, `ConfidenceTier`, `DRAFT_SEQUENCE`, `GRID_ALLOWLIST`. Each agent could therefore own a separate set of files (engine, server, web, tests) and write against types that would not move. Git shows the result. Wave 1 added 25 files and modified none, and the two contract files have not changed in any later commit.

**What git can't show.** Wave 1 is one commit, so the split between agents survives only as file-ownership boundaries, not as separate per-agent commits.

## 2. Three bugs the independent cross-review caught

The Wave 2 commit subject says 24 findings, but the list itself isn't committed: the message is a subject line only. Below are three fixes that show up clearly in `git show e264a43`, each with the test that now pins it.

### Bug 1: bans were scored by *our* comfort, and bans shrank next game's pool

**Before (`0e4ce19`).** BAN candidates used the same scoring path as picks, so they were ranked by the scouting team's own comfort and own-pick synergy:

```ts
const bestComfort = assignment && role ? comfort(catalog,perspective,champion,role)
  : Math.max(0,...availableRoles.map(r => comfort(catalog,perspective,champion,r)));
const pairs = ownPicks.length ? ownPicks.reduce((sum,c) => sum+getPairSynergy(catalog,c.id,champion.id),0)/ownPicks.length : 0;
```

The engine would recommend banning your own best champions and your own synergy partners. It's a quiet bug: the output still looks plausible.

**After (`e264a43`).** Bans now score opponent comfort on the opponent's open roles and synergy with the opponent's picks, minus a penalty for banning out one of our own thin roles:

```ts
// BAN action: score against the OPPONENT's comfort, open roles, and existing picks (never ban own synergy!).
const bestOppComfort = Math.max(0,...candidateOppRoles.map(r => comfort(catalog,opponent,champion,r)));
const selfHarm = Math.max(0,...ownCounts.filter(r => r.count > 0 && r.count <= 2).map(r => 35*comfort(catalog,perspective,champion,r.role)/r.count));
const pinchBan = clamp(rawPinch - selfHarm);
const synergy = compSynergyScore(oppPicks, champion);
```

**The second half of this bug was written into a test.** `detectPoolCliffs` projected next-game pools from `legalChampions(state)`, which removes *current-game bans*. That broke the guideline "BAN actions NEVER lock into subsequent games". The Wave 1 test asserted that broken behaviour, and the review rewrote it:

```diff
- it('excludes current bans as well as locked picks from pool-cliff counts',() => {
-   expect(count(after)).toBe(count(before)-1);
+ it('excludes current picks from next-game pool cliffs while current bans never carry over',() => {
+   // Ban in Game 1 must NOT shrink Game 2 projected pool!
+   expect(count(afterBan,'JUNGLE')).toBe(count(before,'JUNGLE'));
```

There is also a new test, `'scores BAN actions against opponent comfort & opponent picks, not own synergy partners'` (`tests/engine.test.ts`). In it, `azir` (opponent comfort 0.98) must rank above `kalista` (our comfort 0.98).

### Bug 2: picks could strand a role (`canCoverOpenRoles`)

**Before.** A PICK candidate was only checked for whether *our picks plus this champion* could take distinct roles. Nothing checked whether the champions still legal afterwards could fill the roles left open. Under Hard Fearless that matters: by Game 4, 30 champions are locked (the 60-champion catalog is noted in README "Honest limits").

**After (`e264a43`).** A backtracking bipartite match that tries the most constrained role first:

```ts
/** Bipartite matching check: verifies distinct remaining legal champions can fill every open role. */
function canCoverOpenRoles(openRoles: readonly Role[], remainingPool: readonly ChampionMeta[]): boolean {
```

It runs behind a small-pool guard. When fewer legal champions remain than there are open roles, no candidate could pass, so the filter is skipped instead of returning an empty list:

```ts
if (remainingPool.length >= openAfter.length && !canCoverOpenRoles(openAfter, remainingPool)) return [];
```

*Gap:* `tests/` has no dedicated unit test for `canCoverOpenRoles`. It's covered only indirectly by the recommendation tests.

### Bug 3: API-key redaction ran after truncation

**Before (`0e4ce19`, `server/grid/client.ts`):**

```ts
const bounded = text.slice(0, 200);
return apiKey.length > 0 ? bounded.split(apiKey).join('[redacted]') : bounded;
```

If the upstream error echoed the key so that it crossed character 200, the slice cut the key in half. The partial key then didn't match `split(apiKey)` and leaked unredacted.

**After (`e264a43`):**

```ts
/** Never let upstream text echo the key back (redact full text BEFORE bounding length). */
const redacted = apiKey.length > 0 ? text.split(apiKey).join('[redacted]') : text;
return redacted.slice(0, 200);
```

The regression test puts the key exactly on that boundary, with 190 `x` characters followed by the key, and asserts that neither half appears in the response:

```ts
case 'late-key-error':
  return json({ data: null, errors: [{ message: `${'x'.repeat(190)}${GRID_KEY}` }] });
…
expect(lateKey.text).not.toContain('test-grid-key');
expect(lateKey.text).not.toContain('DO-NOT-LEAK');
```

**Related hardening, in a different commit.** The `realpath` containment and `__proto__` guard in `server/stl/loader.ts` were not Wave 2 fixes. That file was created in `ce07e2c`, and the hardening shipped in its first version. The repo doesn't record whether it came from a review:

```ts
const resolved = await realpath(candidate);
if (!inside(root, resolved) || !(await stat(resolved)).isFile()) throw new Error('Unsafe local data file');
…
if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
```

`tests/stlLoader.test.ts` covers traversal (`'returns typed failures for missing roots, unknown ids and traversal'`).

### Other fixes visible in the same diff

| Area | Before → after (`e264a43`) | Test |
|---|---|---|
| GraphQL partial errors | `errors` accepted when `data` was non-null, so missing `draftActions` could silently drop Fearless locks → any `errors` now fails as `502 GRID_UPSTREAM` | `partial-error` mock in `tests/server.test.ts` |
| CUSTOM Fearless | games before `resetBeforeGame` never locked anything (with reset before Game 3, Game 2 saw no Game 1 locks) → behaves like HARD until the reset game | `deriveFearlessLocks` CUSTOM cases |
| Out-of-catalog GRID champions | hard validation error → warning when the source isn't `DEMO`; still counted for Fearless locks | `ornn_new` case |
| Coach brief | always printed `HARD rules` → prints the real ruleset and macro scope | `'Game 2; NONE rules. Locked champions: none.'` |

### What the review missed

The new BAN-direction test builds an 8-action `prefix` draft and then only asserts `expect(prefix.length).toBe(8)`. That setup is dead code and is still in `tests/engine.test.ts`.

## 3. Three shortcuts we turned down

### Shortcut 1: committing the official dataset

The quickest demo would have been to commit `stl-hackathon-2026-grid-starter` extracts next to the code. We didn't. The dataset has its own license, which this repo does not vendor. `README.md` and the Devpost doc treat the data as not redistributable. `ce07e2c` added these lines to `.gitignore`:

```gitignore
stl-hackathon-2026-grid-starter/
*.zst
*.jsonl
*.parquet
*.sqlite
*.duckdb
.stl-cache/
```

The loader reads from a local `STL_DATA_DIR` and returns `503 STL_DATA_NOT_CONFIGURED` when it isn't set. Tests build synthetic fixtures with `mkdtemp(path.join(os.tmpdir(), 'riftledger-stl-'))`. The check `git ls-files | grep -E '\.(zst|jsonl|parquet|sqlite|duckdb)$' | wc -l` gives `0`.

### Shortcut 2: inventing timestamps or hiding small samples

GRID Series State has objective totals but no timestamps. A heatmap would look better with made-up timings. `server/grid/adapters.ts` states the rule in its header ("Honesty rules: nothing is invented."). Objective events without a game clock are counted under `(no game clock)` and reported; they never get a guessed `atMs`.

Small samples aren't hidden either. Every rate goes through a Wilson 90% interval (`z = 1.64485`, `src/engine/macroScout.ts`) and is tiered by distinct source games:

```ts
export function classifyConfidence(sampleGames: number): ConfidenceTier {
  return sampleGames < 3 ? 'INSUFFICIENT' : sampleGames < 5 ? 'THIN' : sampleGames < 10 ? 'LOW' : 'SOLID';
}
```

The test fixes `n = 2` as `INSUFFICIENT`: `expect([0,2,3,4,5,9,10,100].map(classifyConfidence)).toEqual(['INSUFFICIENT','INSUFFICIENT','THIN',…])`. Low-confidence prep-sheet bullets are sorted last, never dropped.

### Shortcut 3: overstating the JetBrains tooling

The three original `.run/` configs are `type="js.build_tools.npm"`. Before `ae3d902`, the README said they "appear in the run widget" without naming an IDE edition. `ae3d902` fixed the setup and the claim together:

- It added two `ShConfigurationType` configs, which run through the Shell Script runner: *Start War Room (Community)* (`pnpm run build:start`) and *Check & Tests (Community)* (`pnpm run check`).
- It added the `build:start` script to `package.json`.
- It rewrote the README to scope each claim: the Community configs work "in **IntelliJ IDEA Community Edition**"; the npm configs and the HTTP Client **Run All** are labelled "WebStorm / IntelliJ IDEA Ultimate".

## 4. Cloudflare Workers edge target (in progress)

The current uncommitted wave adds a Worker target: `worker/index.ts`, `wrangler.jsonc` and `tests/worker.test.ts`.
- The Worker serves `dist/public` through the `ASSETS` Static Assets binding with SPA fallback. `/healthz` and `/api/*` run worker-first.
- Without a `GRID_API_KEY` secret, `/api/grid/series` fails closed with `503 GRID_NOT_CONFIGURED`. `/api/stl/*` returns `503 STL_DATA_NOT_CONFIGURED`, because a Worker has no local `STL_DATA_DIR` disk.
- Static assets are served before the Worker runs, so `web/public/_headers` (copied to `dist/public`) repeats the Worker's security headers for them.
- Test total after this wave: **116 passed** (`pnpm run check`: 82 existing + 34 in `tests/worker.test.ts`).

Deploy steps are in [README → Deploy to Cloudflare Workers](README.md#deploy-to-cloudflare-workers-247-zero-cold-start).

## Not claimed

These are left out because the repo doesn't record them: the prompt text itself, which models or tools ran each wave, token counts, how long each step took beyond commit timestamps, the full list of 24 findings, and whether Junie was used for any specific change.
