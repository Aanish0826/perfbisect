# PerfBisect Dashboard & Read-Only API

The PerfBisect dashboard (`apps/web`, built with React 18, TypeScript, and Vite) pairs with a read-only JSON API (`apps/server/src/api`) served by the existing Fastify server.

## Architecture Overview

- **Backend API (`apps/server/src/api/`)**:
  - `GET /api/health` — liveness and configuration flags (`status`, `databaseConfigured`, `publicDemoReposCount`).
  - `GET /api/overview` — tracked repositories with pull request counts and latest verdicts.
  - `GET /api/repos/:owner/:name/pulls` — pull requests for a repository with latest comparison verdict, benchmark count, regression count, and bisect status.
  - `GET /api/repos/:owner/:name/pulls/:number` — detailed comparison rows (base/head medians, percent change, 95% confidence interval, adjusted p-value, verdict), raw per-side sample arrays, environment fingerprint summary, bisect run + per-probe timeline, and latest queue job status.
  - `GET /api/repos/:owner/:name/history?benchmark=...` — benchmark history across commits in first-parent order (median, 95% CI bounds, and regression flags), plus available benchmark names.
  - `GET /api/evaluation` — aggregates the latest published JSONL files and `metadata.json` from `<repo-root>/eval-results/published/<run-id>/` (or `EVAL_PUBLISHED_DIR`, resolved relative to the repository root when relative) using `clopperPearsonInterval` from `@perfbisect/stats` (never parses `REPORT.md`). Every published run directory requires `metadata.json` plus at least one populated `.jsonl` file (`calibration.jsonl`, `noise.jsonl`, `aa.jsonl`, `power.jsonl`, or `bisect.jsonl`); when none are loadable, the API reports `searchedDir`, `emptyReason`, and per-run `runDiagnostics`.
- **Frontend SPA (`apps/web/`)**:
  - React Router v6 client views for **Overview** (`/`), **PR Detail** (`/repos/:owner/:name/pulls/:number`), **History** (`/repos/:owner/:name/history`), and **Evaluation** (`/evaluation`).
  - Hand-written CSS using design tokens (`apps/web/src/styles.css`), dark theme by default with light theme support via `@media (prefers-color-scheme: light)`, `:focus-visible` outlines, skip link, and responsive desktop-to-phone layouts.
  - Plain SVG charts (`SampleDotPlot`, `HistoryChart`, `EvaluationCharts`) with zero external runtime CDNs or chart services.
  - Every verdict indicator pairs color, symbol, and text label (`Regression`, `Improvement`, `No change`, `Inconclusive`, `Bisect`).

## Security Model

The `/api` routes are strictly read-only (`GET` / `HEAD` / `OPTIONS` preflight only; other methods receive HTTP `405`).

1. **Visibility & Authorization (`PUBLIC_DEMO_REPOS` + `ADMIN_TOKEN`)**:
   - Unauthenticated visitors can only list and inspect repositories listed in `PUBLIC_DEMO_REPOS` (comma-separated `owner/name` entries).
   - Accessing any non-public repository requires `Authorization: Bearer <ADMIN_TOKEN>`.
   - Token verification hashes both values with SHA-256 and uses `crypto.timingSafeEqual`. If `ADMIN_TOKEN` is unset or empty, admin access fails closed (`401` on protected repo routes; `/api/overview` returns only `PUBLIC_DEMO_REPOS`).
2. **Secret & Internal Path Redaction**:
   - API DTOs expose only public repository/benchmark fields and never return `.env` values, private keys, webhook secrets, GitHub App `installation_id`, `check_run_id`, `comment_id`, raw `jobs.payload`, or local `repo_path` filesystem paths.
3. **Abuse & Browser Protections**:
   - All URL path segments (`owner`, `name`), `number`, and `?benchmark=...` parameters are strictly validated before querying Postgres with parameterized Kysely queries.
   - Per-IP fixed-window rate limiting (`120` requests / `60s` by default, returning `429` with `Retry-After`).
   - Strict CORS: only reflects `Access-Control-Allow-Origin` when `Origin` matches the origin parsed from `DASHBOARD_BASE_URL` (preflight from disallowed origins receives `403`).
   - Security headers on all API and static responses (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, strict `Content-Security-Policy` with `default-src 'self'`).
   - Response payload guard (default 2 MiB max; returns `413` if exceeded).

## Development & Production Serving

- **Development (Vite HMR + API proxy)**:
  - Vite runs on `http://127.0.0.1:5173` and proxies `/api/*` requests to `http://127.0.0.1:3000`.
  - If you only want Postgres + dashboard routes without configuring GitHub App credentials (`.pem` / webhook secret), use `npm run dev:api` (`node --env-file=.env apps/server/dist/server.js --api-only`).
  - Run `npm run dev:web` in a second terminal and open `http://localhost:5173`.
- **Production Static Serving**:
  - Build both server and web bundle with `npm run build` (or `npm run build:web` for the web bundle alone into `apps/web/dist`).
  - When `apps/web/dist` exists, Fastify serves `/assets/*` with `Cache-Control: public, max-age=31536000, immutable` and serves `index.html` with `Cache-Control: no-cache` for SPA client-side routes (never intercepting `/api/*`, `/webhook`, or `/healthz`).

## Local Setup with Docker Postgres

1. Start PostgreSQL using the provided Compose file:
   ```powershell
   docker compose -f deploy/docker-compose.yml up -d postgres
   ```
2. Configure `.env` with `DATABASE_URL=postgres://perfbisect:perfbisect@localhost:5432/perfbisect` (and optionally `PUBLIC_DEMO_REPOS`, `ADMIN_TOKEN`, and `DASHBOARD_BASE_URL=http://localhost:5173`).
3. Build workspaces and apply migrations if starting the API standalone:
   ```powershell
   npm run build
   ```
4. Seed demo data into Postgres using the demo repo generator + CLI (`compare` / `bisect`), then run the API and Vite dev server:
   ```powershell
   npm run dev:api
   npm run dev:web
   ```
