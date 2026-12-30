# RiftLedger — Hard Fearless Draft & Macro Scouting War Room

RiftLedger is a coach-side war room for League of Legends best-of series played under **Hard Fearless** rules. It tracks which champions each game has locked, warns when a team's role pool is about to run out (a "pool cliff"), and ranks bans and picks with a bounded G1–G5 lookahead. It also builds an opponent macro profile where **every rate metric carries its sample size, a Wilson 90% interval, and a confidence tier** (alongside median/IQR role gold diffs, median pre-objective vision lead times, and Voidgrubs-vs-Dragon trade ratios).

Built for the Cloud9 x JetBrains hackathon (Category 2) on GRID Esports data schemas. It is an independent hackathon project and is not endorsed by Cloud9, GRID or Riot Games.

It runs with **zero keys** on synthetic demo data. If you set a GRID API key, it can also pull live GRID Series State data through an allowlisted server-side proxy. If you point `STL_DATA_DIR` at a local clone of Cloud9's official **2025–2026 GRID Data Starter** (745 LoL series / 1,741 games, including Cloud9 Kia), it can load real official series straight from disk — see [Official Cloud9 STL data](#official-cloud9-stl-data-optional-local).

**Live demo (zero-key edge Worker):** https://riftledger-c9.langcochiquy.workers.dev

**How it was built:** [`AI_SHOWCASE.md`](AI_SHOWCASE.md) covers the frozen contract, the parallel agent waves, three bugs that independent cross-review caught (with before/after code from git), and three shortcuts we turned down.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Vite build, dist/public)"]
    UI["web/main.ts<br/>Fearless board · Macro scout · Import · Brief"]
  end
  subgraph Server["Node 22 + Express (server/)"]
    MW["Security headers · requestId · CORS (opt-in)<br/>per-IP sliding-window rate limits"]
    R["routes.ts<br/>Zod strict schemas → ApiEnvelope"]
    UP["uploads/parse.ts<br/>size · lines · depth limits"]
    AD["grid/adapters.ts<br/>GRID JSON/JSONL → Series"]
    GC["grid/client.ts<br/>allowlist · 8s timeout · 2 MiB cap · 15s LRU"]
    STL["stl/loader.ts<br/>seriesId pattern · path containment · zstd"]
  end
  subgraph Core["Pure TypeScript core (src/)"]
    D["domain/types.ts + constants.ts (frozen)"]
    FE["engine/fearlessEngine.ts"]
    MS["engine/macroScout.ts"]
    FX["data/fixtures/demoSeries.ts (DEMO)"]
  end
  GRID[("GRID Open Access<br/>Series State / Central Data")]
  DISK[("STL_DATA_DIR (local, never committed)<br/>Cloud9 GRID Data Starter")]
  UI -- "/api/* JSON" --> MW --> R
  R --> FE & MS & FX
  R --> UP --> AD
  R --> GC -- "x-api-key (server only)" --> GRID
  GC --> AD
  R --> STL -- "read-only fs" --> DISK
  STL --> AD
```

## Fearless rules modelled

| Mode | Behaviour |
|------|-----------|
| `HARD` | Every champion **picked** by either team in an earlier game is locked for the rest of the series. |
| `NONE` | Standard draft, no locks. |
| `CUSTOM` | Like HARD, but locks are cleared before `resetBeforeGame` (e.g. a fresh pool for Game 5). |

- **Bans never lock.** A champion banned in Game 1 can still be picked in Game 2.
- **2026 First Selection:** `game.firstPickTeamId` is separate from map side. The 20-slot order (`BAN F,S,F,S,F,S · PICK F,S,S,F,F,S · BAN S,F,S,F · PICK S,F,F,S`) belongs to the FIRST/SECOND team, so Red can have first pick. The demo TL series uses this in Games 2, 3 and 5.

## Scoring overview

These are summaries. The exact formulas and tie-breaks are in [`src/engine/fearlessEngine.ts`](src/engine/fearlessEngine.ts) and [`src/engine/macroScout.ts`](src/engine/macroScout.ts).

- **Pool Exhaustion Index (PEI):** `100 × (1 − legal comfort mass / total comfort mass)`, summed over the five roles for one team. Higher means fewer comfortable picks remain.
- **Pool cliffs:** for each team and role, count the legal champions with comfort ≥ 0.65. Fewer than 3 is `CLIFF`, exactly 3 is `WATCH`.
- **Recommendation score (0–100):** a weighted blend of five components:
  - pool conservation
  - pinch-ban pressure on the opponent's thinnest pools
  - flex value
  - composition synergy (pairs, damage balance, engage and frontline)
  - a bounded **horizon** term, which greedily simulates future games to the latest possible series decision
- **Determinism:** ties break by `championId`, then by `ROLES` order, so the same input always gives byte-identical output.
- **Macro honesty:** each rate reports its sample size, a Wilson 90% interval and a tier: `INSUFFICIENT` (< 3 games), `THIN` (< 5), `LOW` (< 10) or `SOLID` (≥ 10). It also lists the `sourceGameIds` it came from.

## Quick start

```bash
corepack enable
pnpm install
pnpm run dev:server     # API on http://127.0.0.1:3300 (zero-key DEMO mode)
pnpm run dev:web        # Vite UI on http://127.0.0.1:5175 (proxies /api and /healthz)
pnpm run check          # tsc --noEmit + vitest
pnpm run build && pnpm start
```

### GRID setup (optional)

1. Copy `.env.example` to `.env` and set `GRID_API_KEY=` to your GRID Open Access key.
2. Restart the server. `/healthz` should now report `"mode":"live","hasGridKey":true`. It shows only a boolean, never the key.
3. In the UI, use **Live GRID**, or call `POST /api/grid/series {"seriesId":"…"}`.

How the proxy works:

- It calls only the two `GRID_ALLOWLIST` URLs. Callers cannot pass a URL, and `seriesId` must match `^[A-Za-z0-9_-]{1,64}$`.
- It sends a fixed, persisted query to Series State first. If that has no record, it falls back to Central Data.
- If no key is set, it returns **503 `GRID_NOT_CONFIGURED`**. It never substitutes demo data.
- File imports (`POST /api/import`) accept GRID Series State JSON and series-events JSONL. Imports are capped at 10 MiB, 50k lines, 256 KiB per line and a JSON depth of 32.

### Official Cloud9 STL data (optional, local)

RiftLedger can read Cloud9's official **2025–2026 GRID Data Starter** ([`cloud9esports/stl-hackathon-2026-grid-starter`](https://github.com/cloud9esports/stl-hackathon-2026-grid-starter): 745 LoL series / 1,741 games, including Cloud9 Kia) from a local directory. The data never passes through git and never reaches the browser as raw files.

1. Clone the starter **outside this repository** (recommended), or into `stl-hackathon-2026-grid-starter/` at the repo root, which is gitignored:
   ```bash
   git clone https://github.com/cloud9esports/stl-hackathon-2026-grid-starter.git ../stl-hackathon-2026-grid-starter
   ```
2. In `.env`, set the absolute path: `STL_DATA_DIR=/absolute/path/to/stl-hackathon-2026-grid-starter`.
3. Restart the server. `/healthz` now reports `"hasStlDataDir": true` (a boolean only; the path is never exposed).
4. In the UI, open **04 GRID Sync & Data Health → Official Cloud9 STL Data (Local)**, filter by team (default `Cloud9 Kia`), pick a series, and press **Load Official STL Series**. The series replaces the active board exactly like an upload, labelled `GRID_FILE`.

Files read from `STL_DATA_DIR`: `lol/series.csv`, `meta/games.csv`, `meta/rosters.csv` and, when present, `lol/events_{seriesId}_grid.jsonl.zst`.

How the loader stays safe and honest:

- **Fail-closed:** if `STL_DATA_DIR` is unset or missing, both STL endpoints return **503 `STL_DATA_NOT_CONFIGURED`**. They never substitute demo data.
- **seriesId validation and path containment:** `seriesId` must match the same `^[A-Za-z0-9_-]{1,64}$` pattern as the live proxy (so `../etc` is a 400 `VALIDATION_FAILED`), and every resolved path is checked to stay inside the real path of `STL_DATA_DIR`. Unknown ids return **404 `STL_SERIES_NOT_FOUND`**.
- **zstd handling, in order:** Node's built-in zstd decompressor (when the runtime has `zlib.createZstdDecompress`) → the `zstd` CLI (`zstd -dc`, with a timeout and output cap) → a **`meta/*.csv`-only fallback**. The fallback rebuilds the series from `meta/games.csv` and `meta/rosters.csv`, sets `usedFeedStream: false`, and adds a provenance warning so nobody mistakes it for full feed data.
- Invalid sessions in `meta/games.csv` are excluded from finished-game counts, and the UI shows `validGameCount/gameCount` for every series.

#### LICENSE.md compliance: the data is never committed

The starter's `LICENSE.md` forbids redistributing its data, so **zero `.zst`, `.jsonl` or `meta/*.csv` files from it may ever be committed** to this repo. `.gitignore` enforces this with:

```gitignore
stl-hackathon-2026-grid-starter/
*.zst
*.jsonl
*.parquet
*.sqlite
*.duckdb
.stl-cache/
```

The automated tests never touch the real starter: they build small **synthetic fixtures in a temporary directory** (`os.tmpdir()`) that only mimic the file layout. Before pushing, `git status --ignored` and `git ls-files | grep -E '\.(zst|jsonl)$'` should show no starter data tracked.

### API

All success responses use `{ ok: true, data, source, warnings, fetchedAt }`. Errors use `{ ok: false, code, message, requestId }`.

| Method & path | Body | Returns |
|---|---|---|
| `GET /healthz` | — | `{ ok, service, mode, hasGridKey, hasStlDataDir }` (booleans only, no paths) |
| `GET /api/demo` | — | demo series, catalog, GRID samples (`DEMO`) |
| `POST /api/recommend` | `{ series, currentGame, ruleset?, teamId? }` | `RecommendResponse` |
| `POST /api/macro` | `{ seriesList, teamId, patchFilter? }` | `MacroProfile` |
| `POST /api/export/brief` | `{ series, currentGame, ruleset?, teamId }` | `{ markdown, filename }` |
| `POST /api/import` | `{ filename, content }` | `{ series, detectedFormat, parsedEvents }` (`GRID_FILE`) |
| `POST /api/grid/series` | `{ seriesId }` | `Series` (`GRID_LIVE`) or 503 |
| `GET /api/stl/series?team=&event=&limit=` | — | `{ items: [{ seriesId, event, stage, scheduledStart, teams, gameCount, validGameCount, hasFeedFile }] }` (`GRID_FILE`) or 503 `STL_DATA_NOT_CONFIGURED` |
| `POST /api/stl/load` | `{ seriesId }` | `{ series, usedFeedStream, parsedEvents }` (`GRID_FILE`); 400 `VALIDATION_FAILED`, 404 `STL_SERIES_NOT_FOUND`, 503 `STL_DATA_NOT_CONFIGURED` |

Rate limits are per IP over a sliding 60-second window: 60 requests for `/api/*`, 10 for `/api/import` and 20 for `/api/grid/*`.

## JetBrains workflow

- **Run configurations** (`.run/`): *Start War Room (Community)* and *Check & Tests (Community)* work out of the box in **IntelliJ IDEA Community Edition** via the bundled Shell Script runner; *API Server*, *Web UI (Vite)* and *Typecheck & Tests* appear in **WebStorm / IntelliJ IDEA Ultimate**.
- **HTTP Client:** open `http/riftledger.http`, choose the `local` or `docker` environment, then **Run All** (WebStorm / IntelliJ IDEA Ultimate). The requests chain demo data into recommend, macro, brief and import calls, then exercise the official STL endpoints (accepting 200 or the fail-closed 503 when `STL_DATA_DIR` is unset, and a 400 for a `../etc` traversal id). Each request has `client.test` assertions. Put private values in `http/http-client.private.env.json`, which is gitignored.
- **Junie:** `.junie/guidelines.md` holds the non-negotiable rules: the frozen domain contract, the Hard Fearless invariants, honest statistics and key hygiene. Junie follows them for every task.

## Deploy

- **Docker:** `docker build -t riftledger . && docker run -p 3300:3300 -e GRID_API_KEY=… riftledger`. The image is a multi-stage `node:22-slim` build that runs as a non-root user, with a `/healthz` HEALTHCHECK.
- **Render:** `render.yaml` is a Docker blueprint. Enter `GRID_API_KEY` in the dashboard (`sync: false`).
- **Fly.io:** `fly launch --copy-config`, then `fly secrets set GRID_API_KEY=…` and `fly deploy` (`internal_port 3300`, `/healthz` check).
- Set `TRUST_PROXY=1` behind a platform proxy so rate limits see real client IPs. Set `ALLOWED_ORIGIN` only if the UI is hosted on another origin.

### Deploy to Cloudflare Workers (24/7, zero cold start)

`worker/index.ts` is an edge target configured by `wrangler.jsonc`. It serves the built UI from `dist/public` through the Static Assets binding `ASSETS`, with single-page-app fallback. `/healthz` and `/api/*` run in the Worker first. `wrangler` is not a project dependency, so run it with `npx`.

```bash
pnpm install && pnpm run build:web     # builds dist/public for the ASSETS binding
npx wrangler login
npx wrangler secret put GRID_API_KEY   # optional; never commit the key
npx wrangler deploy                    # → https://riftledger-c9.<your-subdomain>.workers.dev
npx wrangler tail                      # stream live logs
```

- **No key, honest demo mode:** without `GRID_API_KEY` the app runs on the `[DEMO]` fixtures, and `POST /api/grid/series` fails closed with **503 `GRID_NOT_CONFIGURED`**.
- **No STL data at the edge:** a Worker has no local disk for `STL_DATA_DIR`, so `/api/stl/*` returns **503 `STL_DATA_NOT_CONFIGURED`**. To load the official Cloud9 STL data, use the Node or Docker target.
- **Rate limiting:** the in-memory per-IP limiter only runs on the Node server. On Workers, set Cloudflare rate-limiting rules at the edge.

## Honest limits

- **The demo data is synthetic.** The three `[DEMO]` series are hand-written drafts with seeded objectives, pathing and gold numbers. They do not describe real matches, and the demo rosters use placeholder handles.
- **Champion comfort values are deterministic estimates**, not scouting data. Missing values default to 0.5, and the engine says so in its warnings.
- **GRID Series State exposes objective totals but not timestamps**, so live imports have no positional objective events. The adapter reports this in `warnings` instead of inventing timings. Player roles are inferred from roster order, and best-of format and patch are inferred too. Every inference is flagged.
- **The JSONL adapter supports only a documented subset of GRID event types.** Other types are counted and reported, not silently dropped.
- **The champion pool is a 60-champion competitive subset.** Unknown champion names from GRID are kept and flagged.
- **Official STL data is only as complete as the local files.** Series loaded without a decodable feed stream come from `meta/*.csv` only and say so in `warnings`; player roles are inferred from roster order and flagged.

## License

MIT. Champions appear only as 3-character text tokens, and the map is drawn with neutral geometric shapes. No Riot artwork is included.

The MIT license covers this repository's code only. Cloud9's GRID Data Starter is governed by its own `LICENSE.md`, is not redistributed here, and must be obtained from its official repository.
