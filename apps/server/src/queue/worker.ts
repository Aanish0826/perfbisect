import type { Kysely } from "kysely";
import type { Logger } from "pino";
import type { Database, JobRow } from "../db/schema.js";
import type { GitService } from "../git/git-service.js";
import { runComparePipeline } from "../pipeline/compare-pipeline.js";
import type { Runner } from "../runner/types.js";
import type { JobQueue } from "./pg-queue.js";
import { DEFAULT_LEASE_DURATION_MS } from "./queue-state.js";

export interface JobWorkerOptions {
  queue: JobQueue;
  db: Kysely<Database>;
  gitService: GitService;
  runnerFactory: (runnerType: "docker" | "local" | "fake") => Runner;
  workerId: string;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  drainTimeoutMs?: number;
  maxConcurrentPerInstall?: number;
  logger?: Logger;
}

/**
 * Durable Postgres job worker:
 * - Periodically recovers expired leases from crashed workers
 * - Claims jobs via `FOR UPDATE SKIP LOCKED`
 * - Sends heartbeats while running
 * - Runs the interleaved compare pipeline and persists samples + verdicts
 * - Handles SIGTERM/SIGINT gracefully (draining in-flight job or releasing it back to queue)
 */
export class JobWorker {
  private readonly queue: JobQueue;
  private readonly db: Kysely<Database>;
  private readonly gitService: GitService;
  private readonly runnerFactory: (runnerType: "docker" | "local" | "fake") => Runner;
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly drainTimeoutMs: number;
  private readonly maxConcurrentPerInstall: number;
  private readonly logger: Logger | undefined;

  private running = false;
  private stopping = false;
  private loopPromise: Promise<void> | null = null;
  private activeJobPromise: Promise<void> | null = null;
  private activeJobId: string | null = null;

  public constructor(options: JobWorkerOptions) {
    this.queue = options.queue;
    this.db = options.db;
    this.gitService = options.gitService;
    this.runnerFactory = options.runnerFactory;
    this.workerId = options.workerId;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? Math.max(1000, Math.floor(this.leaseDurationMs / 3));
    this.drainTimeoutMs = options.drainTimeoutMs ?? 10_000;
    this.maxConcurrentPerInstall = options.maxConcurrentPerInstall ?? 2;
    this.logger = options.logger;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.loopPromise = this.pollLoop();
  }

  /**
   * Stops claiming new jobs, waits up to `drainTimeoutMs` for an active job to finish,
   * and releases the active job back to `'queued'` if draining times out.
   */
  public async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;

    if (this.activeJobPromise !== null) {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        this.activeJobPromise.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(true);
          }, this.drainTimeoutMs);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }

      if (timedOut && this.activeJobId !== null) {
        this.logger?.warn(
          { workerId: this.workerId, jobId: this.activeJobId },
          "Drain timeout exceeded; releasing job back to queue",
        );
        await this.queue.release(this.activeJobId, this.workerId);
      }
    }

    if (this.loopPromise !== null) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  /** Attaches SIGTERM/SIGINT handlers to trigger graceful shutdown; returns detach callback. */
  public attachSignalHandlers(): () => void {
    const onSignal = (): void => {
      void this.stop();
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    return () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    };
  }

  /** Recovers expired leases and processes at most one job; returns true if a job was claimed. */
  public async runOnce(): Promise<boolean> {
    if (this.stopping) {
      return false;
    }

    const recovered = await this.queue.recoverExpiredLeases();
    if (recovered.length > 0) {
      this.logger?.warn({ count: recovered.length }, "Recovered expired job leases");
    }

    const job = await this.queue.claimNext(this.workerId, {
      leaseDurationMs: this.leaseDurationMs,
      maxConcurrentPerInstall: this.maxConcurrentPerInstall,
    });
    if (job === null) {
      return false;
    }

    this.activeJobId = job.id;
    const jobExec = this.executeClaimedJob(job);
    this.activeJobPromise = jobExec;
    try {
      await jobExec;
    } finally {
      this.activeJobPromise = null;
      this.activeJobId = null;
    }
    return true;
  }

  private shouldContinue(): boolean {
    return this.running && !this.stopping;
  }

  private async pollLoop(): Promise<void> {
    while (this.shouldContinue()) {
      try {
        const processed = await this.runOnce();
        if (!processed && this.shouldContinue()) {
          await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
        }
      } catch (error) {
        this.logger?.error(
          { err: error instanceof Error ? error.message : String(error), workerId: this.workerId },
          "Worker loop iteration failed",
        );
        if (this.shouldContinue()) {
          await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
        }
      }
    }
  }

  private async executeClaimedJob(job: JobRow): Promise<void> {
    const hbTimer = setInterval(() => {
      void this.queue
        .heartbeat(job.id, this.workerId, this.leaseDurationMs)
        .catch((err: unknown) => {
          this.logger?.warn(
            { jobId: job.id, err: err instanceof Error ? err.message : String(err) },
            "Heartbeat update failed",
          );
        });
    }, this.heartbeatIntervalMs);

    try {
      const runnerType = job.payload.runnerType ?? "docker";
      const runner = this.runnerFactory(runnerType);

      await runComparePipeline({
        repoPath: job.payload.repoPath,
        repoFullName: job.payload.repoFullName,
        baseSha: job.base_sha,
        headSha: job.head_sha,
        gitService: this.gitService,
        runner,
        db: this.db,
      });

      await this.queue.complete(job.id, this.workerId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.queue.fail(job.id, this.workerId, msg);
    } finally {
      clearInterval(hbTimer);
    }
  }
}
