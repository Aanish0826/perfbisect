import type { Pool } from "pg";
import type { JobPayload, JobRow, JobType } from "../db/schema.js";
import {
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_BACKOFF_MS,
  buildJobIdempotencyKey,
  decideFailureOutcome,
} from "./queue-state.js";

export interface EnqueueJobInput {
  jobType?: JobType;
  repoFullName: string;
  repositoryId?: string | null;
  installationId?: string | null;
  prNumber?: number | null;
  checkRunId?: string | null;
  baseSha: string;
  headSha: string;
  benchmarkScope?: string;
  payload: JobPayload;
  maxAttempts?: number;
}

export interface EnqueueResult {
  job: JobRow;
  created: boolean;
}

export interface ClaimOptions {
  leaseDurationMs?: number;
  maxConcurrentPerInstall?: number;
}

export interface FailOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  randomSample?: number;
  permanent?: boolean;
}

export interface IdempotencyLookupInput {
  repoFullName: string;
  baseSha: string;
  headSha: string;
  benchmarkScope?: string;
}

export interface RequeueJobInput {
  prNumber?: number | null;
  checkRunId?: string | null;
  installationId?: string | null;
  payload?: JobPayload;
}

export interface JobQueue {
  enqueue(input: EnqueueJobInput): Promise<EnqueueResult>;
  findByIdempotencyKey(input: IdempotencyLookupInput): Promise<JobRow | null>;
  requeue(jobId: string, input?: RequeueJobInput): Promise<JobRow | null>;
  claimNext(workerId: string, options?: ClaimOptions): Promise<JobRow | null>;
  heartbeat(jobId: string, workerId: string, leaseDurationMs?: number): Promise<boolean>;
  complete(jobId: string, workerId: string): Promise<JobRow | null>;
  fail(
    jobId: string,
    workerId: string,
    errorMessage: string,
    options?: FailOptions,
  ): Promise<JobRow | null>;
  release(jobId: string, workerId: string): Promise<JobRow | null>;
  recoverExpiredLeases(): Promise<JobRow[]>;
  cancelPendingForPr(repositoryId: string, prNumber: number): Promise<number>;
  getById(jobId: string): Promise<JobRow | null>;
}

/**
 * PostgreSQL-backed durable job queue using `SELECT ... FOR UPDATE SKIP LOCKED`,
 * lease visibility timeouts, heartbeats, exponential retry backoff, dead-lettering,
 * and idempotent enqueueing.
 */
export class PgJobQueue implements JobQueue {
  private readonly pool: Pool;

  public constructor(pool: Pool) {
    this.pool = pool;
  }

  public async enqueue(input: EnqueueJobInput): Promise<EnqueueResult> {
    const jobType: JobType = input.jobType ?? "compare";
    const benchmarkScope = input.benchmarkScope ?? (jobType === "bisect" ? "bisect" : "all");
    const idempotencyKey = buildJobIdempotencyKey({
      repo: input.repoFullName,
      baseSha: input.baseSha,
      headSha: input.headSha,
      benchmark: benchmarkScope,
    });
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

    const inserted = await this.pool.query<JobRow>(
      `INSERT INTO jobs (
         idempotency_key,
         job_type,
         repository_id,
         installation_id,
         pr_number,
         check_run_id,
         base_sha,
         head_sha,
         benchmark_scope,
         payload,
         max_attempts
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [
        idempotencyKey,
        jobType,
        input.repositoryId ?? null,
        input.installationId ?? null,
        input.prNumber ?? null,
        input.checkRunId ?? null,
        input.baseSha,
        input.headSha,
        benchmarkScope,
        JSON.stringify(input.payload),
        maxAttempts,
      ],
    );

    const createdRow = inserted.rows[0];
    if (createdRow !== undefined) {
      return { job: createdRow, created: true };
    }

    const existing = await this.pool.query<JobRow>(
      "SELECT * FROM jobs WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    const existingRow = existing.rows[0];
    if (existingRow === undefined) {
      throw new Error(`Idempotent enqueue failed to locate job for key "${idempotencyKey}"`);
    }
    return { job: existingRow, created: false };
  }

  public async claimNext(workerId: string, options: ClaimOptions = {}): Promise<JobRow | null> {
    const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    const maxPerInstall = options.maxConcurrentPerInstall ?? 2;

    const result = await this.pool.query<JobRow>(
      `WITH candidate AS (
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
       RETURNING jobs.*`,
      [workerId, leaseDurationMs, maxPerInstall],
    );

    return result.rows[0] ?? null;
  }

  public async heartbeat(
    jobId: string,
    workerId: string,
    leaseDurationMs: number = DEFAULT_LEASE_DURATION_MS,
  ): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE jobs
       SET lease_expires_at = now() + ($3::bigint * interval '1 millisecond'),
           heartbeat_at = now(),
           updated_at = now()
       WHERE id = $1
         AND status = 'running'
         AND lease_owner = $2`,
      [jobId, workerId, leaseDurationMs],
    );
    return (res.rowCount ?? 0) === 1;
  }

  public async complete(jobId: string, workerId: string): Promise<JobRow | null> {
    const res = await this.pool.query<JobRow>(
      `UPDATE jobs
       SET status = 'completed',
           lease_owner = NULL,
           lease_expires_at = NULL,
           completed_at = now(),
           updated_at = now()
       WHERE id = $1
         AND status = 'running'
         AND lease_owner = $2
       RETURNING *`,
      [jobId, workerId],
    );
    return res.rows[0] ?? null;
  }

  public async fail(
    jobId: string,
    workerId: string,
    errorMessage: string,
    options: FailOptions = {},
  ): Promise<JobRow | null> {
    const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentRes = await client.query<JobRow>(
        `SELECT * FROM jobs
         WHERE id = $1 AND status = 'running' AND lease_owner = $2
         FOR UPDATE`,
        [jobId, workerId],
      );
      const current = currentRes.rows[0];
      if (current === undefined) {
        await client.query("ROLLBACK");
        return null;
      }

      const decision = decideFailureOutcome({
        attempts: current.attempts,
        maxAttempts: current.max_attempts,
        baseBackoffMs,
        maxBackoffMs,
        jitterRatio: options.jitterRatio ?? 0.25,
        randomSample: options.randomSample ?? Math.random(),
        ...(options.permanent !== undefined ? { permanent: options.permanent } : {}),
      });

      const updated = await client.query<JobRow>(
        `UPDATE jobs
         SET status = $2,
             available_at = $3,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [jobId, decision.nextStatus, decision.nextAvailableAt, errorMessage.slice(0, 4000)],
      );

      await client.query("COMMIT");
      return updated.rows[0] ?? null;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  public async release(jobId: string, workerId: string): Promise<JobRow | null> {
    const res = await this.pool.query<JobRow>(
      `UPDATE jobs
       SET status = 'queued',
           attempts = GREATEST(attempts - 1, 0),
           lease_owner = NULL,
           lease_expires_at = NULL,
           available_at = now(),
           updated_at = now()
       WHERE id = $1
         AND status = 'running'
         AND lease_owner = $2
       RETURNING *`,
      [jobId, workerId],
    );
    return res.rows[0] ?? null;
  }

  public async recoverExpiredLeases(): Promise<JobRow[]> {
    const res = await this.pool.query<JobRow>(
      `UPDATE jobs
       SET status = CASE
             WHEN attempts >= max_attempts THEN 'dead'
             ELSE 'failed'
           END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           available_at = now(),
           last_error = COALESCE(last_error, 'worker lease expired'),
           updated_at = now()
       WHERE status = 'running'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= now()
       RETURNING *`,
    );
    return res.rows;
  }

  public async cancelPendingForPr(repositoryId: string, prNumber: number): Promise<number> {
    const res = await this.pool.query(
      `UPDATE jobs
       SET status = 'cancelled',
           updated_at = now()
       WHERE repository_id = $1
         AND pr_number = $2
         AND status IN ('queued', 'failed')`,
      [repositoryId, prNumber],
    );
    return res.rowCount ?? 0;
  }

  public async getById(jobId: string): Promise<JobRow | null> {
    const res = await this.pool.query<JobRow>("SELECT * FROM jobs WHERE id = $1", [jobId]);
    return res.rows[0] ?? null;
  }

  public async findByIdempotencyKey(input: IdempotencyLookupInput): Promise<JobRow | null> {
    const key = buildJobIdempotencyKey({
      repo: input.repoFullName,
      baseSha: input.baseSha,
      headSha: input.headSha,
      benchmark: input.benchmarkScope ?? "all",
    });
    const res = await this.pool.query<JobRow>("SELECT * FROM jobs WHERE idempotency_key = $1", [
      key,
    ]);
    return res.rows[0] ?? null;
  }

  public async requeue(jobId: string, input: RequeueJobInput = {}): Promise<JobRow | null> {
    const res = await this.pool.query<JobRow>(
      `UPDATE jobs
       SET status = 'queued',
           attempts = 0,
           available_at = now(),
           lease_owner = NULL,
           lease_expires_at = NULL,
           heartbeat_at = NULL,
           last_error = NULL,
           started_at = NULL,
           completed_at = NULL,
           check_run_id = COALESCE($2, check_run_id),
           pr_number = COALESCE($3, pr_number),
           installation_id = COALESCE($4, installation_id),
           payload = COALESCE($5::jsonb, payload),
           updated_at = now()
       WHERE id = $1
         AND status IN ('failed', 'dead', 'cancelled', 'completed')
       RETURNING *`,
      [
        jobId,
        input.checkRunId ?? null,
        input.prNumber ?? null,
        input.installationId ?? null,
        input.payload !== undefined ? JSON.stringify(input.payload) : null,
      ],
    );
    return res.rows[0] ?? null;
  }
}
