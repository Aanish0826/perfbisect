# PostgreSQL Schema & Durable Job Queue

PerfBisect persists benchmark runs, statistical verdicts, and durable background jobs in PostgreSQL 16 (configured via [docker-compose.yml](../deploy/docker-compose.yml) and migrated by [migrate.ts](../apps/server/src/db/migrate.ts)).

## Database Schema

Defined in [001_initial.sql](../apps/server/src/db/migrations/001_initial.sql):

- `repositories` — tracked repositories (`full_name`, optional `github_repo_id`, `installation_id`, `is_public_demo`).
- `pull_requests` — PR metadata (`repository_id`, `pr_number`, `base_sha`, `head_sha`, `is_fork`, `comment_id`).
- `commits` — commit metadata (`repository_id`, `sha`, `author_name`, `author_email`, `message`, `committed_at`).
- `environment_fingerprints` — canonical SHA-256 hash (`fingerprint_hash`) of `(os, arch, cpu_model, cpu_cores, runner_type, image, container_limits)`.
- `benchmark_runs` — execution metadata linking `(repository_id, commit_id, fingerprint_id, runner_type, config_snapshot)`.
- `benchmark_samples` — raw numeric sample array (`samples DOUBLE PRECISION[]`) and `median` per `(run_id, benchmark_name)`.
- `comparisons` — statistical comparison result linking `base_run_id` and `head_run_id`: `u_statistic`, `p_value`, `adjusted_p_value`, `effect_estimate`, `change_pct`, `ci_lower`, `ci_upper`, `verdict`, `alpha`, `threshold_pct`.
- `jobs` — durable queue table with `idempotency_key`, `status`, `attempts`, `max_attempts`, `available_at`, `lease_owner`, `lease_expires_at`, `heartbeat_at`, and `last_error`.
- `schema_migrations` — tracks applied SQL migration versions.

The migration runner acquires `pg_advisory_xact_lock(74839201)` so concurrent startups serialize cleanly and re-running migrations skips already-applied files.

## Job Claim Query (`FOR UPDATE SKIP LOCKED`)

Workers claim jobs atomically in [pg-queue.ts](../apps/server/src/queue/pg-queue.ts):

```sql
WITH candidate AS (
  SELECT j.id
  FROM jobs j
  WHERE j.status IN ('queued', 'failed')
    AND j.available_at <= now()
    AND (
      j.installation_id IS NULL
      OR (
        SELECT count(*)::int
        FROM jobs r
        WHERE r.installation_id = j.installation_id
          AND r.status = 'running'
          AND (r.lease_expires_at IS NULL OR r.lease_expires_at > now())
      ) < $3
    )
  ORDER BY j.available_at ASC, j.id ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE jobs
SET status = 'running',
    attempts = jobs.attempts + 1,
    lease_owner = $1,
    lease_expires_at = now() + ($2::bigint * interval '1 millisecond'),
    heartbeat_at = now(),
    started_at = COALESCE(jobs.started_at, now()),
    updated_at = now()
FROM candidate
WHERE jobs.id = candidate.id
RETURNING jobs.*;
```

`FOR UPDATE SKIP LOCKED` ensures concurrent workers skip rows currently locked by another transaction instead of blocking or double-claiming.

## Job Lifecycle & Idempotency

```text
queued / failed ──(claimNext)──▶ running
                                   ├──(complete)────────────────────────▶ completed
                                   ├──(fail, attempts < max_attempts)───▶ failed (available_at = now + backoff)
                                   ├──(fail, attempts >= max_attempts)──▶ dead
                                   └──(release on SIGTERM drain timeout)▶ queued (attempts decremented)
```

- **Idempotent enqueue**: `idempotency_key` is `<repo>:<base_sha>:<head_sha>:<benchmark_scope>` (`UNIQUE (idempotency_key)`). Enqueue uses `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING`; duplicate webhooks/requests return the existing job row without creating duplicate work.
- **Exponential backoff**: `min(maxBackoffMs, baseBackoffMs * 2^(attempts - 1))` (implemented in [queue-state.ts](../apps/server/src/queue/queue-state.ts)).

## Failure Modes & Recovery

1. **Worker process crashes mid-job (`SIGKILL` / OOM / host reboot)**:
   - The job stays in `status = 'running'` until `lease_expires_at <= now()`.
   - `recoverExpiredLeases()` (run at the start of every `JobWorker.runOnce()` iteration) resets expired `running` jobs to `'failed'` (immediately claimable) if `attempts < max_attempts`, or `'dead'` if `attempts >= max_attempts`.
2. **Repeated deterministic job failures**:
   - Each failure increments retry wait via exponential backoff until `attempts >= max_attempts`, after which the job transitions to terminal `'dead'` with `last_error` recorded so poison jobs cannot loop indefinitely.
3. **Graceful shutdown (`SIGTERM` / `SIGINT`)**:
   - `JobWorker.stop()` stops claiming new jobs and waits up to `drainTimeoutMs` for an in-flight job to finish.
   - If the job exceeds `drainTimeoutMs`, the worker calls `queue.release(jobId, workerId)`, returning it to `'queued'` and decrementing `attempts` so a clean deploy does not consume retry budget.
4. **Lost lease / split-brain completion**:
   - `heartbeat`, `complete`, `fail`, and `release` all require `WHERE id = $1 AND status = 'running' AND lease_owner = $2`. If a paused worker loses its lease to recovery and later wakes up, its `complete`/`heartbeat` updates 0 rows instead of overwriting the new owner's state.

## Isolated Database Integration Tests (`npm run test:db`)

The DB integration suite ([vitest.db.config.ts](../vitest.db.config.ts), [db-global-setup.ts](../apps/server/test/db-global-setup.ts), and [test-database.ts](../apps/server/src/db/test-database.ts)) is isolated from any running dev server sharing the same Postgres instance:

- Derives `<db>_test` from `DATABASE_URL` when the database name does not already end with `_test` (for example `perfbisect` → `perfbisect_test`), or uses `TEST_DATABASE_URL` when set.
- Refuses to execute if the resolved database name (or live `SELECT current_database()`) does not end with `_test`.
- Connects to the `postgres` maintenance database to run `CREATE DATABASE "<name>_test"` if missing, applies SQL migrations in `<name>_test`, and truncates all non-migration tables (`RESTART IDENTITY CASCADE`) at the start of the test run and between tests.
