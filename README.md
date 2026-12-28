# RiftLedger — Hard Fearless Draft & Macro Scouting War Room

RiftLedger is a coach-side war room for League of Legends best-of series played under **Hard Fearless** rules. It tracks which champions each game has locked, warns when a team's role pool is about to run out (a "pool cliff"), and ranks bans and picks with a bounded G1–G5 lookahead. It also builds an opponent macro profile where **every rate metric carries its sample size, a Wilson 90% interval, and a confidence tier** (alongside median/IQR role gold diffs, median pre-objective vision lead times, and Voidgrubs-vs-Dragon trade ratios).

Built for the Cloud9 x JetBrains hackathon (Category 2) on GRID Esports data schemas. It is an independent hackathon project and is not endorsed by Cloud9, GRID or Riot Games.

It runs with **zero keys** on synthetic demo data. If you set a GRID API key, it can also pull live GRID Series State data through an allowlisted server-side proxy.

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
  end
  subgraph Core["Pure TypeScript core (src/)"]
    D["domain/types.ts + constants.ts (frozen)"]
    FE["engine/fearlessEngine.ts"]
    MS["engine/macroScout.ts"]
    FX["data/fixtures/demoSeries.ts (DEMO)"]
  end
  GRID[("GRID Open Access<br/>Series State / Central Data")]
  UI -- "/api/* JSON" --> MW --> R
  R --> FE & MS & FX
  R --> UP --> AD
  R --> GC -- "x-api-key (server only)" --> GRID
  GC --> AD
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

### API

All success responses use `{ ok: true, data, source, warnings, fetchedAt }`. Errors use `{ ok: false, code, message, requestId }`.

| Method & path | Body | Returns |
|---|---|---|
| `GET /healthz` | — | `{ ok, service, mode, hasGridKey }` |
| `GET /api/demo` | — | demo series, catalog, GRID samples (`DEMO`) |
| `POST /api/recommend` | `{ series, currentGame, ruleset?, teamId? }` | `RecommendResponse` |
| `POST /api/macro` | `{ seriesList, teamId, patchFilter? }` | `MacroProfile` |
| `POST /api/export/brief` | `{ series, currentGame, ruleset?, teamId }` | `{ markdown, filename }` |
| `POST /api/import` | `{ filename, content }` | `{ series, detectedFormat, parsedEvents }` (`GRID_FILE`) |
| `POST /api/grid/series` | `{ seriesId }` | `Series` (`GRID_LIVE`) or 503 |

Rate limits are per IP over a sliding 60-second window: 60 requests for `/api/*`, 10 for `/api/import` and 20 for `/api/grid/*`.

## JetBrains workflow

- **Run configurations** (`.run/`): *Start War Room (Community)* and *Check & Tests (Community)* work out of the box in **IntelliJ IDEA Community Edition** via the bundled Shell Script runner; *API Server*, *Web UI (Vite)* and *Typecheck & Tests* appear in **WebStorm / IntelliJ IDEA Ultimate**.
- **HTTP Client:** open `http/riftledger.http`, choose the `local` or `docker` environment, then **Run All** (WebStorm / IntelliJ IDEA Ultimate). The requests chain demo data into recommend, macro, brief and import calls, and each one has `client.test` assertions. Put private values in `http/http-client.private.env.json`, which is gitignored.
- **Junie:** `.junie/guidelines.md` holds the non-negotiable rules: the frozen domain contract, the Hard Fearless invariants, honest statistics and key hygiene. Junie follows them for every task.

## Deploy

- **Docker:** `docker build -t riftledger . && docker run -p 3300:3300 -e GRID_API_KEY=… riftledger`. The image is a multi-stage `node:22-slim` build that runs as a non-root user, with a `/healthz` HEALTHCHECK.
- **Render:** `render.yaml` is a Docker blueprint. Enter `GRID_API_KEY` in the dashboard (`sync: false`).
- **Fly.io:** `fly launch --copy-config`, then `fly secrets set GRID_API_KEY=…` and `fly deploy` (`internal_port 3300`, `/healthz` check).
- Set `TRUST_PROXY=1` behind a platform proxy so rate limits see real client IPs. Set `ALLOWED_ORIGIN` only if the UI is hosted on another origin.

## Honest limits

- **The demo data is synthetic.** The three `[DEMO]` series are hand-written drafts with seeded objectives, pathing and gold numbers. They do not describe real matches, and the demo rosters use placeholder handles.
- **Champion comfort values are deterministic estimates**, not scouting data. Missing values default to 0.5, and the engine says so in its warnings.
- **GRID Series State exposes objective totals but not timestamps**, so live imports have no positional objective events. The adapter reports this in `warnings` instead of inventing timings. Player roles are inferred from roster order, and best-of format and patch are inferred too. Every inference is flagged.
- **The JSONL adapter supports only a documented subset of GRID event types.** Other types are counted and reported, not silently dropped.
- **The champion pool is a 60-champion competitive subset.** Unknown champion names from GRID are kept and flagged.

## License

MIT. Champions appear only as 3-character text tokens, and the map is drawn with neutral geometric shapes. No Riot artwork is included.
