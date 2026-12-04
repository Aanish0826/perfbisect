# PerfBisect

[![CI](https://github.com/Aanish0826/perfbisect/actions/workflows/ci.yml/badge.svg)](https://github.com/Aanish0826/perfbisect/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A GitHub App and statistical regression-detection platform that runs interleaved A/B microbenchmarks inside sandboxed Docker containers on pull requests, isolates culprit commits via automated statistical bisect, and publishes results to Check Runs, PR comments, and a read-only React dashboard.

---

## Why PerfBisect Exists

Running benchmarks back-to-back on shared hosts conflates real code slowdowns with host CPU drift, background load, and arbitrary percentage thresholds. PerfBisect pairs **interleaved A/B sampling inside isolated Docker containers** with a **three-gate non-parametric decision rule** (Holm-adjusted Mann-Whitney U, practical effect-size threshold, and seeded percentile bootstrap confidence intervals), then binary-searches multi-commit PRs with probe memoization so teams get attributable culprit commits without noisy false alarms.

---

## Architecture

```mermaid
flowchart LR
  GH["GitHub App Webhook\n(X-Hub-Signature-256)"] -->|HMAC verify & fast 202\nno git/network in request| Q[("PostgreSQL Queue\nFOR UPDATE SKIP LOCKED")]
  Q -->|Claim + lease + backoff/jitter| W["Job Worker"]
  W -->|Short-lived RS256 token\n& .git-free export| D["Docker Sandbox\n(--network=none, --read-only,\n--cap-drop=ALL, 1 CPU, 512MB)"]
  D -->|Raw samples & fingerprint| S["@perfbisect/stats\n(Mann-Whitney U, Holm, Bootstrap CI)"]
  S -->|Verdicts & culprit commit| P[("PostgreSQL Results\n& Bisect Probe Cache")]
  W -->|Completed Check Run\n& Upserted PR Comment| GHO["GitHub Checks & PR"]
  P -->|Fail-closed API /api/*| UI["React 18 Dashboard\n(apps/web)"]
```

See [docs/architecture.md](docs/architecture.md) for the full component layout, PR sequence flow, and job state machine diagrams.

---

## Features

- **Interleaved A/B Benchmark Executor**: Alternates `base` and `head` container rounds (`A/B` vs `B/A` ordering), discards warmup pairs, refuses mismatched OS/CPU/image fingerprints, and enforces base-commit `perfbisect.yml` parsing so PR changes cannot weaken thresholds or commands.
- **Statistical Decision Engine (`@perfbisect/stats`)**: Two-sided Mann-Whitney U test (tie & continuity corrected), Holm-Bonferroni correction across benchmarks, and seeded 95% percentile bootstrap confidence intervals.
- **Statistical Auto-Bisect**: Automatically isolates the first offending first-parent commit on multi-commit regressions, adapts sample counts on borderline/contradictory probes (`BISECT_MAX_EXTRA_ROUNDS`), caps ranges at `MAX_BISECT_COMMITS`, and memoizes probes in `bisect_probes`.
- **Durable PostgreSQL Job Queue & Transient Hardening**: `FOR UPDATE SKIP LOCKED` claiming, lease expiration recovery, exponential backoff with jitter on transient DNS/socket/5xx/429 failures, neutral fetch-failure Check Runs on retry exhaustion, and delivery recording deferred until safe enqueue (`202 Accepted`).
- **GitHub App Integration**: Short-lived RS256 JWT exchanged for installation tokens, raw-body `X-Hub-Signature-256` verification, fork PR gating (`perfbisect:run` maintainer label), upserted PR comments, and Check Run transitions.
- **Read-Only Dashboard & Evaluation Harness**: React 18 + TypeScript + Vite SPA with hand-written SVG charts, dark/light system theme, `EVAL_PUBLISHED_DIR` JSONL reader, and resumable `perfbisect-eval` suite with exact Clopper-Pearson intervals.

---

## How the Statistics Work

For a benchmark with direction `lower_is_better` (or symmetric check for `higher_is_better`), PerfBisect classifies a change as a **regression** only when **all three conditions** hold simultaneously:

1. **Statistical significance**: Holm-Bonferroni-adjusted two-sided Mann-Whitney U $p < \alpha$ (default $\alpha = 0.01$).
2. **Practical significance**: Relative median shift crosses the configured `threshold_pct` (default $\ge 5\%$).
3. **Bootstrap confidence**: The seeded 95% percentile bootstrap confidence interval for median ratio shift excludes $0$ (`ciLower > 0`).

Two-sided Mann-Whitney U p-values use the asymptotic normal approximation (`MIN_SAMPLE_SIZE = 5` at the stats API layer, `samples >= 10` enforced by `perfbisect.yml`). Full methodology, normal-approximation caveats, SciPy cross-checks, and synthetic Monte Carlo sweeps (`0/1000` Normal & Drifting FPR, `<= 0.37%` 95% Clopper-Pearson upper bound; `1/1000` Lognormal & Bimodal FPR, `<= 0.56%`) are documented in [docs/stats.md](docs/stats.md).

---

## Measured Results (`docker-eval-v1`)

Every figure below comes directly from the published real Docker evaluation run in [eval-results/published/docker-eval-v1/REPORT.md](eval-results/published/docker-eval-v1/REPORT.md) and [metadata.json](eval-results/published/docker-eval-v1/metadata.json) (commit `aaca74d8237e`, seed `20261203`, Node `v24.13.1`, `samples=20`, `warmup=3`, `alpha=0.01`, `threshold=5%`):

- **Environment**: Docker (`node:20-bookworm-slim`, digest `node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`, `1 CPU`, `512 MB RAM`, `64 PIDs`) on a single `linux/x64` host (`13th Gen Intel(R) Core(TM) i5-1335U`, 12 cores).
- **Noise Characterization** (`170` sample arrays, `3425` baseline points on `sort_seeded_array` in `examples/demo-bench`): baseline median `10.353 ms`, pooled CV `7.90%`, median per-array CV `6.41%` (min `2.31%`, max `23.29%`).
- **A/A False-Positive Rate (`N = 30`)**:
  - Configured $\alpha = 0.01$: **`0 / 30`** (`0.00%`, exact 95% Clopper-Pearson CI `[0.00%, 11.57%]`, `~11.6%` upper bound).
  - Full three-gate decision rule: **`0 / 30`** (`0.00%`, exact 95% Clopper-Pearson CI `[0.00%, 11.57%]`, mean `26819 ms` per comparison).
- **Calibrated Detection Power (`N = 100` trials, 20 per bucket)**:

| Nominal Slowdown | Calibrated Measured Effect | Detected / Trials |   Recall | Exact 95% Clopper-Pearson CI | Mean Trial Time |
| ---------------: | -------------------------: | ----------------: | -------: | ---------------------------: | --------------: |
|          `+2.0%` |                   `+2.61%` |          `0 / 20` |   `0.0%` |              `[0.0%, 16.8%]` |      `26455 ms` |
|          `+5.0%` |                   `+4.52%` |          `6 / 20` |  `30.0%` |             `[11.9%, 54.3%]` |      `27600 ms` |
|         `+10.0%` |                   `+9.18%` |         `19 / 20` |  `95.0%` |             `[75.1%, 99.9%]` |      `25850 ms` |
|         `+20.0%` |                  `+18.66%` |         `20 / 20` | `100.0%` |            `[83.2%, 100.0%]` |      `24933 ms` |
|         `+30.0%` |                  `+27.21%` |         `20 / 20` | `100.0%` |            `[83.2%, 100.0%]` |      `25572 ms` |

- **Observed Minimum Detectable Effect (`>= 90%` recall)**: **`+9.18%`** measured slowdown.
- **Caveats & Scope**:
  - `0 / 30` A/A false positives yields an exact 95% Clopper-Pearson upper bound of `11.57%` (`11.6%`), not proof of `0%` long-run FPR.
  - Detections below the `5%` `threshold_pct` gate (`+4.52%` calibrated measured effect had `6 / 20` detections) reflect sample noise exceeding the 5% gate rather than the tool reliably detecting sub-threshold slowdowns.
  - All measurements come from one host running CPU-bound array sorting (`examples/demo-bench`); shared cloud CI VMs, I/O/GC workloads, and end-to-end Docker auto-bisect accuracy (`Not yet measured in this run`) were not measured here.

---

## Security Model

- **Webhook Authentication**: `POST /webhook` verifies `X-Hub-Signature-256` over the exact raw `Buffer` body using `crypto.timingSafeEqual` before parsing JSON (`401` on missing/invalid signatures) and enforces a `1 MiB` body cap (`413`).
- **Fork Gating**: Pull requests from forks post a `neutral` Check Run + instruction comment and never execute until a collaborator with `write`, `maintain`, or `admin` permission applies the `perfbisect:run` label.
- **Container & Secret Isolation**: Benchmarks execute in Docker with `--network none` (`run` step), `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 64`, `--memory 512m`, `--cpus 1`, UID/GID `65534:65534`, `:ro` clean `.git`-free exports, and zero host/GitHub/DB tokens in container env or arguments.
- **Read-Only API Visibility**: Unauthenticated viewers see only repositories listed in `PUBLIC_DEMO_REPOS`. All private repository access requires `Authorization: Bearer <ADMIN_TOKEN>` (SHA-256 + `timingSafeEqual`, fail-closed whenever unset). Every `ApiReadStore` method requires a `Visibility` discriminated union at compile time, and strict CORS, security headers, rate limiting (`429`), and response size caps (`413`) are enabled.

See [SECURITY.md](SECURITY.md) and [docs/github-app.md](docs/github-app.md) for threat model details and private disclosure instructions.

---

## CLI & Exit Codes

Run local comparisons or commit bisection directly via `npm run cli`:

```powershell
npm run cli -- compare <repoPath> <baseSha> <headSha> --runner docker
npm run cli -- bisect <repoPath> <goodSha> <badSha> --runner docker
```

| Command              | Exit `0`                     | Exit `1`        | Exit `2`               | Exit `3`       |
| -------------------- | ---------------------------- | --------------- | ---------------------- | -------------- |
| `perfbisect compare` | `no_change` or `improvement` | `regression`    | Usage or runtime error | —              |
| `perfbisect bisect`  | `no_regression`              | `culprit_found` | Usage or runtime error | `inconclusive` |

---

## Quickstart

Prerequisites: **Node.js >= 20**, **Git**, **Docker** (for container benchmarks, `test:docker`, and Postgres Compose), and **Docker Compose** (or local PostgreSQL 16).

### Windows PowerShell

```powershell
npm ci
npm run build
docker pull node:20-bookworm-slim
docker compose -f deploy/docker-compose.yml up -d postgres

# Optional: seed dev Postgres (database "perfbisect" or "*_demo") with the demo repo outside this folder
$env:DATABASE_URL="postgres://perfbisect:perfbisect@localhost:5432/perfbisect"
$env:PUBLIC_DEMO_REPOS="demo/perfbisect-demo"
npm run demo:seed -- --runner docker   # or --runner fake to seed synthetic demo data without Docker

# Terminal 1: API + static/dev backend (no GitHub App .pem required)
npm run dev:api
# Terminal 2: React dashboard (http://localhost:5173)
npm run dev:web
```

### Bash (Linux / macOS / WSL)

```bash
npm ci
npm run build
docker pull node:20-bookworm-slim
docker compose -f deploy/docker-compose.yml up -d postgres

export DATABASE_URL="postgres://perfbisect:perfbisect@localhost:5432/perfbisect"
export PUBLIC_DEMO_REPOS="demo/perfbisect-demo"
npm run demo:seed -- --runner docker   # or --runner fake without Docker

npm run dev:api &
npm run dev:web
```

To run the full GitHub App webhook server + `smee.io` local forwarding, configure `.env` from [.env.example](.env.example) and run `npm run dev:server` and `npm run dev:smee` (use `http://127.0.0.1:3000/webhook`, not `localhost`, on Windows IPv4 listeners; see [docs/github-app.md](docs/github-app.md)).

---

## Design Decisions & Trade-Offs

- **Asymptotic Mann-Whitney + Holm + Bootstrap CI over t-tests**: Latency distributions are skewed and multimodal; rank-based tests resist outliers without assuming normality, while seeded bootstrap CIs quantify practical shift size. Trade-off: normal approximation loses accuracy below ~10 samples per group, so `perfbisect.yml` enforces `samples >= 10`.
- **Docker Container Sandbox over Bare-Host Execution**: Running untrusted PR commands as unprivileged UID `65534` with `--network none` and `:ro` `.git`-free exports prevents credential exfiltration and cross-commit workspace tampering. Trade-off: container startup/teardown adds per-round overhead (~25–28 s per 20-pair comparison in `docker-eval-v1`).
- **Two-Stage Enqueue & Deferred Delivery Recording**: Doing git clone/fetch and GitHub token/check calls in the worker lets `POST /webhook` verify HMAC signatures, enqueue jobs, record `webhook_deliveries`, and return `202` fast, allowing transient errors to be retried safely via queue backoff/jitter or GitHub redelivery.
- **Dedicated `_test` Database & `Visibility` Discriminated Union**: `npm run test:db` isolates migrations/truncation to `<db>_test` so a running dev server is never disturbed, and requiring `Visibility` on every `ApiReadStore` method eliminates fail-open omissions at compile time.

---

## Limitations & Roadmap

- **Current Limitations**:
  - `docker-eval-v1` measured `0/30` A/A trials (`11.57%` upper bound) and `20` power trials per effect bucket on one Windows/Docker Desktop host running CPU-bound `sort_seeded_array`; shared cloud CI VMs, I/O/GC workloads, and Docker bisect accuracy were not measured in that run.
  - Per-IP rate limiting in `apps/server/src/api` is in-memory per process (`InMemoryIpRateLimiter`).
  - Only `node:20-bookworm-slim` runtime workflows are exercised end to end in `examples/demo-bench`.
- **Roadmap**:
  - Run and publish full Docker auto-bisect trials (`--experiments bisect`) into `eval-results/published/`.
  - Add multi-host / shared-runner baseline measurements (`noise` + `aa` + `power` on GitHub-hosted runners).
  - Optional Redis-backed rate limiting and multi-installation worker sharding.

---

## Verification

- **Fast local suite (no Docker or Postgres required)**:
  ```powershell
  npm run verify:all
  ```
  Runs `format:check`, `lint`, `typecheck`, `build`, and `npm test` (unit + component + accessibility + webhook/API integration tests).
- **PostgreSQL & queue integration tests (`test:db`, requires running PostgreSQL / Docker Compose)**:
  ```powershell
  docker compose -f deploy/docker-compose.yml up -d postgres
  $env:DATABASE_URL="postgres://perfbisect:perfbisect@localhost:5432/perfbisect"
  npm run test:db
  ```
- **Docker isolation integration tests (`test:docker`, requires running Docker daemon)**:
  ```powershell
  docker pull node:20-bookworm-slim
  npm run test:docker
  ```

---

## Screenshots

Place captured dashboard and GitHub PR screenshots in `docs/img/`:

- `docs/img/overview.png` — Repository overview & PR list (`/`)
- `docs/img/pr-detail.png` — PR comparison table, raw sample strip plot, environment & bisect timeline (`/repos/:owner/:name/pulls/:number`)
- `docs/img/history.png` — Benchmark commit history & regression markers (`/repos/:owner/:name/history`)
- `docs/img/evaluation.png` — Published evaluation metrics, FPR/recall/CV charts & provenance card (`/evaluation`)
- `docs/img/pr-comment.png` — GitHub PR comment & Check Run summary

---

## Documentation

- [Architecture & Sequence Diagrams](docs/architecture.md)
- [Statistical Engine Simulation Report](docs/stats.md)
- [PostgreSQL Schema & Job Queue](docs/queue.md)
- [GitHub App Setup & Security Model](docs/github-app.md)
- [Statistical Auto-Bisect](docs/bisect.md)
- [Evaluation Harness](docs/evaluation.md)
- [Dashboard & Read-Only API](docs/dashboard.md)
- [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md)
