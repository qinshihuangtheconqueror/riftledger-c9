# RiftLedger — Devpost Submission Copy (Cloud9 x JetBrains, Category 2)

> Owner note: this is draft copy. Before you paste it into Devpost, check every claim against the running build (see the runbook at the end). RiftLedger is an independent hackathon entry. Nothing here says or implies that Cloud9, GRID, JetBrains or Riot Games endorses it.

**Tagline:** A Hard Fearless draft war room and honest macro scout for League of Legends coaches, built on GRID esports data schemas.

---

## Inspiration

Fearless draft changes the coach's job. Under **Hard Fearless**, every champion picked in Game 1 is gone for the rest of the series, for both teams. By Game 4 of a BO5, 30 champions are locked, and the main question is no longer "what is strongest?" It is "what will we still have in Game 5, and what can we take away from them now?"

Most draft tools still treat each game on its own. We wanted to see the whole series at once: which role pools are about to collapse, which bans hurt the opponent most, and which macro tendencies are backed by enough games to act on.

## What it does

- **Fearless board:** tracks all 20 slots of the tournament draft for Games 1–5. It supports the 2026 First Selection rule, where Red can hold first pick, and the HARD, NONE and CUSTOM (reset-before-game) Fearless modes. Locked champions are grouped by the game that locked them. Bans never lock.
- **Pool cliff alerts:** for every team and role, the tool counts the comfortable champions still legal and raises a `WATCH` or `CLIFF` alert, for example "C9 ADC: only Caitlyn and Miss Fortune remain".
- **Recommendations:** ranks bans and picks on a 0–100 score with a visible breakdown (pool conservation, pinch-ban pressure, flex, synergy, and a bounded lookahead to Game 5). Tie-breaks are deterministic, so the same draft always gives the same answer.
- **Macro scout:** shows the opponent's side win rates, first-objective rate, voidgrubs-vs-dragon priority, jungle start side, first-gank lane, vision lead time before objectives, role gold diffs at 10 and 15 minutes, and a heatmap. **Every rate metric shows `n`, a Wilson 90% interval, and a confidence tier; gold diffs report median/IQR, and pre-objective vision reports median lead time with event counts.**
- **Coach brief export:** a one-click Markdown dossier for the stage.
- **GRID data in:** you can upload GRID Series State JSON or series-events JSONL, or fetch live series through a fail-closed, allowlisted server proxy.
- **Official Cloud9 STL data:** point `STL_DATA_DIR` at a local clone of Cloud9's official 2025–2026 GRID Data Starter (745 LoL series / 1,741 games, including Cloud9 Kia), search by team in the **Official Cloud9 STL Data (Local)** card, and load any official series onto the Fearless board and macro scout. The UI shows each series' valid/total game count and whether a feed file exists, then reports whether the feed stream was used, how many events were parsed, and every provenance warning.
- **Zero-key demo mode:** three synthetic, clearly labelled `[DEMO]` BO5 series, so judges can try everything without credentials.

## How we built it

- **TypeScript strict end to end:** `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on. A frozen domain contract (`src/domain/types.ts` and `constants.ts`) is shared by the engine, server, UI and tests.
- **Pure engine** (`src/engine/`): Fearless lock derivation, slot ownership, prefix validation, PEI, cliff detection, scoring with greedy lookahead, and macro aggregation using Wilson intervals.
- **Express server** (`server/`) with:
  - strict Zod schemas on every request body
  - per-IP sliding-window rate limits
  - security headers and CSP
  - opt-in exact-origin CORS
  - a GRID client that calls only the two allowlisted URLs, with an 8-second timeout, a 2 MiB streamed body cap and a 15-second LRU cache
  - bounded upload parsing (size, line count, per-line bytes, and an iterative JSON depth check that runs before `JSON.parse`)
  - a read-only local STL loader: `seriesId` pattern validation plus real-path containment inside `STL_DATA_DIR`, zstd decoding via Node's built-in zstd → the `zstd` CLI → a `meta/*.csv`-only fallback with an explicit provenance warning, and a fail-closed 503 `STL_DATA_NOT_CONFIGURED` when the directory is not configured (never demo substitution)
- **Vite frontend:** builds the DOM with `textContent` only (no `innerHTML`), uses 3-character champion tokens and a neutral geometric map, and includes no Riot art.
- **Tests:** Vitest suites cover engine invariants and the HTTP API. The API tests start a real server on port 0 and include mocked GRID upstream tests. They also check that the API key never appears in a response body or in console output.

## Challenges we ran into

- **Proving the demo data is legal.** Fixtures are generated from compact per-game tables. Tests then check every game against the engine: slot owners match the 20-slot order and First Selection, no champion repeats within a game, no pick reuses an earlier pick, and each team's five picks cover five roles.
- **Honesty with sparse data.** GRID Series State gives objective totals, not timestamps. We chose to surface that gap as a warning rather than invent timings, and to flag inferred roles, format and patch.
- **Respecting the data license.** The GRID Data Starter's `LICENSE.md` forbids redistribution, so the data stays in a local directory referenced by `STL_DATA_DIR`. `.gitignore` blocks `stl-hackathon-2026-grid-starter/`, `*.zst`, `*.jsonl`, `*.parquet`, `*.sqlite`, `*.duckdb` and `.stl-cache/`, and the tests use only synthetic fixtures generated in a temp directory.
- **Keeping the API key server-side.** The key lives in one config module, is redacted in `toJSON`, never goes into error messages, and is checked for leaks by tests.
- **Bounded lookahead.** Scoring the effect of a pick on Games 4–5 needs a greedy simulation that stays fast and deterministic.

## Accomplishments that we're proud of

- A Hard Fearless engine that models 2026 First Selection correctly and explains its rankings.
- Macro metrics that show their sample size. "2 of 2 games, INSUFFICIENT" is displayed as exactly that.
- A fail-closed live proxy. If no key is set, it returns 503 and never shows demo data labelled as live.
- Real official series from Cloud9's GRID Data Starter on the same board, with zero starter data committed to the repo.
- One-command checks (`pnpm run check`) and a complete JetBrains HTTP Client suite with assertions.

## What we learned

- Under Fearless, denial (bans that cause a cliff) can be worth more than raw pick strength.
- Showing uncertainty tiers makes coaches trust a tool more, not less.
- A frozen domain contract let several AI agents and humans work in parallel without breaking each other's code.

## What's next for RiftLedger

- Timed objective events from GRID live event streams in the live proxy (only totals are used today).
- Per-player comfort learned from historical GRID data, replacing the estimated comfort table.
- Multi-series scouting across a split, with patch-aware weighting.
- Collaborative draft rooms for analyst and coach.

---

## 2:45 video storyboard

| Time | Scene | Voice-over / on-screen |
|------|-------|------------------------|
| 0:00–0:15 | Title card, then the war room loads in zero-key DEMO mode | "Game 4 of a Fearless BO5. Thirty champions are gone. What do you ban?" Point out the `DEMO FIXTURES` pill. |
| 0:15–0:40 | Fearless board: C9 vs FLY, Game 4 | Show the lockout groups by game and the "bans never lock" hint. Toggle 2026 First Selection to show that Red can pick first. |
| 0:40–1:05 | Pool cliff panel | The C9 and FLY ADC pools hit **CLIFF**. Read out the recommendation: "Target-ban / deny …". |
| 1:05–1:30 | Recommendation list | Open a card to show the PE, PB, Flex, Synergy and Horizon breakdown. Click a champion to fill the next slot. The list updates live and stays deterministic. |
| 1:30–1:55 | Macro scout: G2 | The voidgrubs-first signature, with "n = 2 · INSUFFICIENT" shown next to the rate. Show the heatmap and vision lead time. "We never hide the sample size." |
| 1:55–2:15 | Import | Use the GRID Series State sample, then the JSONL sample. The series is labelled `GRID FILE`, and the warnings explain what GRID does not provide. |
| 2:15–2:30 | Official STL data + live proxy | With `STL_DATA_DIR` set, filter "Cloud9 Kia", load an official series, and point at `usedFeedStream` / parsed events / warnings. Without a key, the live proxy returns 503 `GRID_NOT_CONFIGURED`: fail-closed, no fake "live" data. |
| 2:30–2:45 | JetBrains workflow and close | Run configs, HTTP Client **Run All** turning green, and Junie guidelines. Export the coach brief. End card: repo URL and MIT license. |

---

## Bonus: AI-powered workflow (story outline)

1. **Contract first:** humans froze `types.ts` and `constants.ts`, and wrote the rules into `.junie/guidelines.md`.
2. **Parallel agents:** an engine agent built the Fearless engine, the macro scout and the champion catalog. A server/docs agent built the schemas, fixtures, GRID adapters, Express API, deploy files and docs. Each agent owned a disjoint set of files and wrote against a pinned API.
3. **Verification gate:** `tsc --noEmit` and Vitest had to pass. Demo fixtures were checked against the real engine, which found a fixture that produced only a `WATCH` instead of the `CLIFF` we intended, and we fixed the data rather than the engine.
4. **Junie in the IDE:** used for targeted refactors and test additions inside the guideline guardrails, and to exercise `http/riftledger.http`.
5. **Human review:** we read every AI-written claim in this document against the running app before submitting.

> Owner: replace this outline with the real chronology and tool names you used. Do not claim Junie or AI involvement that did not happen.

---

## Owner runbook — pre-submit checklist

- [ ] `pnpm install && pnpm run check` passes (typecheck and all tests).
- [ ] `pnpm run build && pnpm start` serves the UI at `http://127.0.0.1:3300` and `/healthz` returns `mode: demo`.
- [ ] In the JetBrains HTTP Client, `http/riftledger.http` **Run All** passes in the `local` environment.
- [ ] `docker build -t riftledger . && docker run -p 3300:3300 riftledger` is healthy (`docker ps` shows `healthy`).
- [ ] The deployed URL (Render or Fly) works without a key, and `GRID_API_KEY` is set only as a platform secret if you use one.
- [ ] `git grep -n "GRID_API_KEY="` shows no real key values, and `.env` is not committed.
- [ ] **STL data license:** `git ls-files | grep -E '\.(zst|jsonl|parquet|sqlite|duckdb)$'` prints nothing, no `meta/*.csv` or `lol/series.csv` from the starter is tracked, and the starter clone lives outside the repo or in the gitignored `stl-hackathon-2026-grid-starter/`.
- [ ] With `STL_DATA_DIR` set, `/healthz` shows `hasStlDataDir: true` and the **Official Cloud9 STL Data (Local)** card lists and loads Cloud9 Kia series; with it unset, the card shows setup guidance and the endpoints return 503 `STL_DATA_NOT_CONFIGURED`.
- [ ] The UI shows `DEMO` labels on all demo series, and the live proxy returns 503 without a key.
- [ ] The video is at most 2:45, follows the storyboard above, and is uploaded publicly (YouTube or Vimeo).
- [ ] The repo is public, MIT LICENSE is present, and the README links to the video and deployed URL.
- [ ] The Devpost "Built with" list includes TypeScript, Node.js, Express, Zod, Vite, Vitest, GRID esports data (incl. Cloud9's official GRID Data Starter), and JetBrains IDE, HTTP Client and Junie (only if actually used).
- [ ] No Riot artwork or logos are used, and the submission claims no official Cloud9, GRID or Riot endorsement.
- [ ] Re-read every claim in this document against the build. Delete anything that is not true.
