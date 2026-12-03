# PerfBisect

**PerfBisect** runs pull-request benchmarks in hardened Docker containers, detects performance regressions with a two-sided Mann-Whitney U test + Holm correction + seeded bootstrap confidence intervals, and stores durable job queues, raw sample arrays, and comparison verdicts in PostgreSQL.

## Current Status

Implemented through **Phase 4**:

- **Phase 1 & 1.5 (`@perfbisect/stats`, `@perfbisect/shared`)**: Mann-Whitney U (average tie-ranking, tie-corrected variance, 0.5 continuity correction), median ratio effect size with seeded bootstrap 95% CI, Holm-Bonferroni correction, direction-aware decision rule, SciPy 1.18.1 reference test suite, and Monte Carlo simulation report ([docs/stats.md](docs/stats.md)).
- **Phase 2 (`@perfbisect/server`)**: Zod-validated `perfbisect.yml` and `$PERFBISECT_OUT` contracts, `DockerRunner` (argument-array spawning, `--network none` for `run`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit`, `--memory`/`--cpus`, non-root user, `--tmpfs /tmp`, `:ro` `.git`-free exported workspace, output size cap, `SIGKILL` timeout removal), `LocalRunner` (`PERFBISECT_UNSAFE_LOCAL=1` opt-in), `FakeRunner`, `GitService`, and interleaved A/B executor.
- **Phase 3 (`@perfbisect/server`, `deploy/`)**: PostgreSQL 16 Docker Compose stack, plain SQL migrations, `SELECT ... FOR UPDATE SKIP LOCKED` job queue with leases/heartbeats/backoff/dead-lettering/idempotency ([docs/queue.md](docs/queue.md)), worker loop with `SIGTERM` drain/release, and the `perfbisect compare` CLI.
- **Phase 4 (`@perfbisect/server`)**: Fastify GitHub App webhook receiver (raw-body HMAC-SHA256 verification, `X-GitHub-Delivery` replay protection, `pull_request` routing with `merge-base` baseline and older-job cancellation, fork gating via `perfbisect:run`), RS256 App JWT + cached installation tokens via `@octokit/rest` (throttling + retry), Checks API lifecycle (`queued` → `in_progress` → `completed`), single upserted PR comment (`<!-- perfbisect:v1 -->`), and `npm run dev:smee` ([docs/github-app.md](docs/github-app.md)).

## Try it in 2 minutes

Generate a self-contained demo git repository from [examples/demo-bench](examples/demo-bench) with three commits (`C1` baseline, `C2` harmless refactor, `C3` ~30% CPU slowdown in `src/workload.mjs`):

```powershell
npm install
npm run build
docker pull node:20-bookworm-slim
npm run demo:repo -- ./tmp-demo-repo
```

The command prints the three commit SHAs (`C1`, `C2`, `C3`) and the exact commands to run. Compare `C1` vs `C2` and `C1` vs `C3` inside isolated Docker containers:

```powershell
# Expected verdict: no_change (exit code 0)
npm run cli -- compare ./tmp-demo-repo <C1> <C2> --runner docker

# Expected verdict: regression (exit code 1)
npm run cli -- compare ./tmp-demo-repo <C1> <C3> --runner docker
```

## Quick Start

1. **Install dependencies and build workspaces** (Node 20+):

   ```powershell
   npm install
   npm run build
   ```

2. **Start PostgreSQL locally** (optional; required for DB persistence and `npm run test:db`):

   ```powershell
   Copy-Item .env.example .env
   docker compose -f deploy/docker-compose.yml up -d
   ```

3. **Run a local comparison via the CLI**:
   ```powershell
   # Using FakeRunner (no Docker required)
   npm run cli -- compare <repoPath> <baseSha> <headSha> --runner fake

   # Using DockerRunner (requires Docker and a repo with perfbisect.yml)
   npm run cli -- compare <repoPath> <baseSha> <headSha> --runner docker
   ```
   When `DATABASE_URL` is set in the environment, `perfbisect compare` automatically runs pending SQL migrations and persists runs, sample arrays, environment fingerprints, and comparison verdicts to Postgres. Exit code is `0` for `no_change`/`improvement`, `1` when a regression is detected, and `2` on usage or runtime error.

## GitHub App Local Dev

After filling in `.env` (see [docs/github-app.md](docs/github-app.md)):

```powershell
npm run build
npm run dev:server
```

In a second terminal, forward your `smee.io` channel (read from `.env`):

```powershell
npm run dev:smee
```

> **Windows note (`localhost` vs `127.0.0.1`)**: On Windows, `localhost` may resolve to IPv6 `::1` while the server listens on IPv4 (`0.0.0.0`). `npm run dev:smee` targets `http://127.0.0.1:<PORT>/webhook` directly to avoid `ECONNREFUSED ::1`.

## Verification Suites

- **Unit & non-Docker integration tests**:
  ```powershell
  npm test
  ```
- **PostgreSQL & job queue integration tests** (requires `DATABASE_URL` pointing to a running Postgres instance; automatically derives and creates an isolated `_test` database such as `perfbisect_test` via the `postgres` maintenance database, runs migrations, truncates its tables at startup, and refuses to run unless the resolved database name ends with `_test` so a running dev server is never affected):
  ```powershell
  $env:DATABASE_URL="postgres://perfbisect:perfbisect@localhost:5432/perfbisect"
  npm run test:db
  ```
- **Docker container isolation tests** (requires Docker):
  ```powershell
  docker pull node:20-bookworm-slim
  npm run test:docker
  ```
- **Formatting, lint, and typecheck**:
  ```powershell
  npm run format:check
  npm run lint
  npm run typecheck
  ```

## Dashboard Screenshots

> Add captured screenshots from `http://localhost:5173` into `docs/images/` once you run the dashboard locally against seeded demo data:
>
> - Overview: `docs/images/dashboard-overview.png` (repository cards, PR counts, latest verdicts)
> - PR Detail: `docs/images/dashboard-pr-detail.png` (comparison table, sample dot plot, environment fingerprint, bisect timeline)
> - Benchmark History: `docs/images/dashboard-history.png` (first-parent median + 95% CI bands + regression markers)
> - Evaluation Harness: `docs/images/dashboard-evaluation.png` (published FPR / recall / noise CV / bisect charts & limitations)

## Documentation

- [Statistical Engine Simulation Report](docs/stats.md) — measured synthetic FPR, CV power sweep, SciPy reference verification, and normal-approximation caveats.
- [PostgreSQL Schema & Job Queue](docs/queue.md) — schema, `FOR UPDATE SKIP LOCKED` claiming, lease recovery, and failure modes.
- [GitHub App Setup & Security Model](docs/github-app.md) — permissions, events, `.env` secrets, `smee.io` local forwarding, fork gating, and container isolation.
- [Statistical Auto-Bisect](docs/bisect.md) — binary search over first-parent commits, borderline extra sampling, probe memoization, budgets, and inconclusive failure modes.
- [Evaluation Harness](docs/evaluation.md) — resumable A/A FPR, calibrated recall curve, noise CV, and bisect accuracy evaluation (`apps/eval`).
- [Dashboard & Read-Only API](docs/dashboard.md) — `/api/*` endpoints, `PUBLIC_DEMO_REPOS` and `ADMIN_TOKEN` security model, React/SVG UI, and local setup.
