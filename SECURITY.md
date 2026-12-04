# Security Policy & Threat Model

PerfBisect executes untrusted benchmark code from GitHub pull requests while holding GitHub App credentials and writing results to PostgreSQL. This document summarizes its security boundaries and how to report vulnerabilities.

## Threat Model & Controls

1. **Untrusted Pull Request Code (Container Isolation)**:
   - Benchmark commands run inside isolated Docker containers (`DockerRunner`) with `--network none` during benchmark rounds, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 64`, `--memory 512m` (`--memory-swap 512m`), `--cpus 1`, unprivileged UID/GID (`65534:65534` on `run`), and read-only `:ro` workspace mounts with ephemeral noexec `/tmp`.
   - Containers mount an exported `.git`-free clean tree rather than the host repository or mirror, and receive **no** GitHub tokens, `.env` variables, private keys, or database credentials.
   - All `git` and `docker` invocations use `execFile`/`spawn` with explicit argument arrays (`shell: false`) and input validation against flag/protocol injection.

2. **Fork Pull Request Gating**:
   - Pull requests opened or synchronized from forks do **not** run benchmarks automatically.
   - PerfBisect posts a `neutral` Check Run and a PR comment instructing maintainers that a collaborator with `write`, `maintain`, or `admin` permission must apply the `perfbisect:run` label before execution.

3. **Webhook Integrity & Abuse Resistance**:
   - `POST /webhook` verifies `X-Hub-Signature-256` against the exact raw `Buffer` body using `crypto.timingSafeEqual` before JSON parsing, returning `401` on invalid or missing signatures.
   - Request size is capped (default `1 MiB`), and `X-GitHub-Delivery` replays are ignored (`webhook_deliveries` table) only **after** job enqueue/handling completes cleanly so transient enqueue errors can be redelivered.
   - Untrusted PR commits cannot alter `threshold_pct`, `alpha`, `samples`, or commands via PR `perfbisect.yml` changes: configuration is read exclusively from the PR's baseline commit (`merge-base`).

4. **Read-Only Dashboard & API Authorization**:
   - `/api/*` endpoints permit only `GET`, `HEAD`, and `OPTIONS` preflight (`405` on write verbs) and use parameterized Kysely SQL queries with explicit column whitelists.
   - Unauthenticated viewers can read only repositories listed in `PUBLIC_DEMO_REPOS` (enforced both in route handlers and via a required `Visibility` discriminated union on every `ApiReadStore` method).
   - Non-public repositories require `Authorization: Bearer <ADMIN_TOKEN>` verified via SHA-256 + `crypto.timingSafeEqual` and **fail closed** (`401`) whenever `ADMIN_TOKEN` is unset.
   - Responses omit installation IDs, check-run IDs, comment IDs, local filesystem `repoPath` values, and redact any token/path patterns from surfaced error strings; strict CORS (`DASHBOARD_BASE_URL`), `Content-Security-Policy`, `X-Frame-Options: DENY`, per-IP rate limiting (`429`), and response size caps (`413`) are enabled by default.

## Reporting a Vulnerability

If you discover a security vulnerability in PerfBisect, please **do not open a public GitHub issue**.

1. Use GitHub Security Advisories (**Security → Report a vulnerability**) on `https://github.com/Aanish0826/perfbisect/security/advisories/new`, or contact the repository maintainer (`Aanish0826`) directly via GitHub.
2. Include steps to reproduce, affected files/versions, and potential impact.
3. Expect an acknowledgement within 72 hours and a coordinated fix before public disclosure.
