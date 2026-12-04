# Changelog

All notable changes in PerfBisect, summarized from repository git history and tags.

## [Unreleased]

- Added `npm run demo:seed` (`--runner docker|fake`) with strict `perfbisect` / `*_demo` DB guards and visible `"Demo data"` UI indicators when seeded via `FakeRunner`.
- Separated `perfbisect bisect` CLI exit code `3` (`inconclusive`) from exit code `2` (usage/runtime errors).
- Reworded evaluation limitations to strictly report measured scope vs unmeasured environments.
- Hardened webhook delivery and worker retry handling: zero git/network calls during webhook HTTP handling (`202` fast enqueue), deferred delivery recording for redelivery safety, transient error classification (`Could not resolve host`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, GitHub `5xx`/`429`), exponential backoff with jitter, and neutral fetch-failure check runs on retry exhaustion.
- Added `npm run verify:all`, `docs/architecture.md`, `SECURITY.md`, `LICENSE`, GitHub issue templates, and portfolio `README.md`.

## [v0.6.0] — Phase 6: Read-Only API & React Dashboard

- (`915dfe3`, `a220d67`, `4f11e5a`, `514f891`) Implemented read-only Fastify `/api/*` endpoints (`/health`, `/overview`, `/repos/:owner/:name/pulls`, `/pulls/:number`, `/history`, `/evaluation`) with explicit `Visibility` access control, fail-closed `ADMIN_TOKEN`, `PUBLIC_DEMO_REPOS` scoping, strict CORS, rate limiting, security headers, and static SPA serving.
- Built React 18 + TypeScript + Vite dashboard (`apps/web`) with custom dark/light design tokens, Overview, PR Detail, Commit History, Evaluation charts (`SampleDotPlot`, `HistoryChart`, `FprChart`, `RecallChart`, `BisectAccuracyChart`), copy-on-click Docker digest truncation, Testing Library + `axe-core` tests, and `EVAL_PUBLISHED_DIR` diagnostics.
- (`1225175`) Published initial real Docker evaluation dataset (`eval-results/published/docker-eval-v1`).

## [v0.5.0] — Phase 5 & Phase 7: Auto-Bisect & Evaluation Harness

- (`aaca74d`) Added statistical auto-bisect over first-parent commits (`runBisectPipeline`) with head verification, adaptive borderline/contradiction resampling, probe budget caps, PostgreSQL probe memoization (`bisect_probes`, `bisect_runs`, `bisect_run_probes`), `perfbisect bisect` CLI, and PR/Check Run bisect summaries.
- Added `@perfbisect/eval` (`perfbisect-eval`) resumable JSONL evaluation harness for A/A FPR, calibrated recall sweeps, noise CV characterization, bisect accuracy, and exact Clopper-Pearson intervals.

## [v0.4.0] — Phase 4: GitHub App Integration & DB Test Isolation

- (`8493cb6`) Added raw-body HMAC-SHA256 webhook receiver, delivery idempotency (`webhook_deliveries`), short-lived RS256 JWT -> installation token manager, fork gating (`perfbisect:run`), PR comment upserts, Check Run lifecycle updates, duplicate PR webhook handling, structured Pino logs, Windows `dev:smee` / `dev:server` scripts, and dedicated `_test` Postgres isolation for `test:db`.

## [v0.3.0] — Phase 3 Architecture & Demo Benchmark Fix

- (`1f46382`) Fixed Docker compare execution on Windows (`--workspace` permissions & path handling) and added the deterministic demo benchmark (`examples/demo-bench`) plus reproducible git repo generator (`scripts/make-demo-repo.mjs`).

## [v0.2.1] — Container Setup Ownership Fix

- (`3ba0fba`, `68a611a`, `72497cb`) Hardened workspace export cleanup, container timeout hard-kill verification, and Linux setup UID/GID ownership normalization.

## [v0.2] — Phase 2: Benchmark Contract, Runners & Interleaved Executor

- (`8750869`) Implemented `perfbisect.yml` parser/validator (`@perfbisect/shared`), `GitService` bare mirror/worktree isolation, `LocalRunner`, `DockerRunner` sandboxing, `FakeRunner`, interleaved A/B benchmark execution, PostgreSQL schema/queue/worker, and `perfbisect compare` CLI.

## [v0.1] — Phase 1: Monorepo & Statistical Engine

- (`b5211aa`) Bootstrapped npm workspaces, CI workflow, `@perfbisect/stats` (Mann-Whitney U with tie/continuity correction, Holm-Bonferroni correction, seeded percentile bootstrap CIs, three-condition verdict rule), SciPy reference tests, and Monte Carlo simulation harness (`npm run simulate`).
