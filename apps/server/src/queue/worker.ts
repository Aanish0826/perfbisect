import type { Kysely } from "kysely";
import type { Logger } from "pino";
import {
  getStoredComparisonForCommits,
  updatePullRequestCommentAndCheck,
} from "../db/repository.js";
import type { Database, JobRow } from "../db/schema.js";
import type { GitService } from "../git/git-service.js";
import {
  PERFBISECT_CHECK_NAME,
  buildBisectCheckOutput,
  buildComparisonCheckOutput,
  buildFailureCheckOutput,
  buildFetchFailureNeutralCheckOutput,
  resolveCheckConclusion,
} from "../github/checks.js";
import {
  buildBisectOnlyCommentBody,
  buildComparisonCommentBody,
  buildFailureCommentBody,
  upsertPullRequestComment,
} from "../github/comments.js";
import type { GitHubClient } from "../github/types.js";
import { runBisectPipeline } from "../pipeline/bisect-pipeline.js";
import { runComparePipeline } from "../pipeline/compare-pipeline.js";
import type { Runner } from "../runner/types.js";
import { classifyFailure } from "./failure-classification.js";
import type { JobQueue } from "./pg-queue.js";
import { DEFAULT_LEASE_DURATION_MS } from "./queue-state.js";

export interface JobWorkerOptions {
  queue: JobQueue;
  db?: Kysely<Database>;
  gitService: GitService;
  runnerFactory: (runnerType: "docker" | "local" | "fake") => Runner;
  workerId: string;
  githubClient?: GitHubClient;
  dashboardBaseUrl?: string;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  drainTimeoutMs?: number;
  maxConcurrentPerInstall?: number;
  autoBisect?: boolean;
  maxBisectCommits?: number;
  bisectMaxExtraRounds?: number;
  bisectMaxProbes?: number;
  bisectMaxDurationMs?: number;
  retryBaseBackoffMs?: number;
  retryMaxBackoffMs?: number;
  retryJitterRatio?: number;
  logger?: Logger;
}

/**
 * Durable Postgres job worker:
 * - Periodically recovers expired leases from crashed workers
 * - Claims jobs via `FOR UPDATE SKIP LOCKED`
 * - Sends heartbeats while running
 * - Fetches GitHub repos with short-lived installation tokens outside containers
 * - Runs the interleaved compare pipeline and persists samples + verdicts
 * - Updates GitHub Check Runs and upserts PR comments (posting neutral failures on error)
 * - Handles SIGTERM/SIGINT gracefully (draining in-flight job or releasing it back to queue)
 */
export class JobWorker {
  private readonly queue: JobQueue;
  private readonly db: Kysely<Database> | undefined;
  private readonly gitService: GitService;
  private readonly runnerFactory: (runnerType: "docker" | "local" | "fake") => Runner;
  private readonly workerId: string;
  private readonly githubClient: GitHubClient | undefined;
  private readonly dashboardBaseUrl: string | undefined;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly drainTimeoutMs: number;
  private readonly maxConcurrentPerInstall: number;
  private readonly autoBisect: boolean;
  private readonly maxBisectCommits: number | undefined;
  private readonly bisectMaxExtraRounds: number | undefined;
  private readonly bisectMaxProbes: number | undefined;
  private readonly bisectMaxDurationMs: number | undefined;
  private readonly retryBaseBackoffMs: number | undefined;
  private readonly retryMaxBackoffMs: number | undefined;
  private readonly retryJitterRatio: number;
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
    this.githubClient = options.githubClient;
    this.dashboardBaseUrl = options.dashboardBaseUrl;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? Math.max(1000, Math.floor(this.leaseDurationMs / 3));
    this.drainTimeoutMs = options.drainTimeoutMs ?? 10_000;
    this.maxConcurrentPerInstall = options.maxConcurrentPerInstall ?? 2;
    this.autoBisect = options.autoBisect ?? true;
    this.maxBisectCommits = options.maxBisectCommits;
    this.bisectMaxExtraRounds = options.bisectMaxExtraRounds;
    this.bisectMaxProbes = options.bisectMaxProbes;
    this.bisectMaxDurationMs = options.bisectMaxDurationMs;
    this.retryBaseBackoffMs = options.retryBaseBackoffMs;
    this.retryMaxBackoffMs = options.retryMaxBackoffMs;
    this.retryJitterRatio = options.retryJitterRatio ?? 0.25;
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

    const ghOwner = job.payload.owner;
    const ghRepo = job.payload.repoName;
    const ghInstallId = job.payload.installationId ?? job.installation_id ?? undefined;
    const ghPrNumber = job.payload.pullNumber ?? job.pr_number ?? undefined;
    const gh =
      this.githubClient !== undefined &&
      ghOwner !== undefined &&
      ghRepo !== undefined &&
      ghInstallId !== undefined
        ? {
            client: this.githubClient,
            owner: ghOwner,
            repo: ghRepo,
            installationId: ghInstallId,
          }
        : undefined;

    let checkRunId: number | undefined =
      job.check_run_id !== null ? Number(job.check_run_id) : job.payload.checkRunId;
    let failureStage: "github" | "git_fetch" | "pipeline" = "pipeline";
    const jobMeta = {
      workerId: this.workerId,
      jobId: job.id,
      jobType: job.job_type,
      repoFullName: job.payload.repoFullName,
      ...(ghPrNumber !== undefined ? { prNumber: ghPrNumber } : {}),
      baseSha: job.base_sha.slice(0, 7),
      headSha: job.head_sha.slice(0, 7),
      attempt: job.attempts,
    };

    this.logger?.info(jobMeta, `worker started job ${job.id}`);

    try {
      // Fetch repo OUTSIDE the container using short-lived installation token when repoUrl is set.
      let effectiveBaseSha = job.base_sha;
      if (gh !== undefined && job.payload.repoUrl !== undefined) {
        failureStage = "git_fetch";
        const token = await gh.client.getInstallationToken(gh.installationId);
        await this.gitService.cloneOrFetch({
          repoUrl: job.payload.repoUrl,
          mirrorDir: job.payload.repoPath,
          token,
          ...(ghPrNumber !== undefined ? { pullNumber: ghPrNumber } : {}),
        });
        if (job.payload.resolveMergeBase) {
          effectiveBaseSha = await this.gitService.mergeBase(
            job.payload.repoPath,
            job.payload.targetBranchSha ?? job.base_sha,
            job.head_sha,
          );
        }
      }

      if (gh !== undefined && job.job_type === "compare") {
        failureStage = "github";
        if (checkRunId !== undefined) {
          await gh.client.updateCheckRun({
            owner: gh.owner,
            repo: gh.repo,
            installationId: gh.installationId,
            checkRunId,
            status: "in_progress",
          });
          this.logger?.info(
            { ...jobMeta, checkRunId, operation: "updated", status: "in_progress" },
            "check run created/updated",
          );
        } else {
          const created = await gh.client.createCheckRun({
            owner: gh.owner,
            repo: gh.repo,
            installationId: gh.installationId,
            name: PERFBISECT_CHECK_NAME,
            headSha: job.head_sha,
            status: "in_progress",
          });
          checkRunId = created.id;
          this.logger?.info(
            { ...jobMeta, checkRunId, operation: "created", status: "in_progress" },
            "check run created/updated",
          );
        }
      }

      failureStage = "pipeline";
      const runnerType = job.payload.runnerType ?? "docker";
      const runner = this.runnerFactory(runnerType);

      if (job.job_type === "bisect") {
        const bisectResult = await runBisectPipeline({
          repoPath: job.payload.repoPath,
          repoFullName: job.payload.repoFullName,
          goodSha: effectiveBaseSha,
          badSha: job.head_sha,
          gitService: this.gitService,
          runner,
          assumeHeadRegressed: true,
          ...(this.db !== undefined ? { db: this.db } : {}),
          ...(job.repository_id !== null ? { repositoryId: job.repository_id } : {}),
          ...(job.payload.pullRequestId !== undefined
            ? { pullRequestId: job.payload.pullRequestId }
            : {}),
          jobId: job.id,
          ...(job.payload.githubRepoId !== undefined
            ? { githubRepoId: job.payload.githubRepoId }
            : {}),
          ...(ghInstallId !== undefined ? { installationId: ghInstallId } : {}),
          ...(this.maxBisectCommits !== undefined ? { maxCommits: this.maxBisectCommits } : {}),
          ...(this.bisectMaxExtraRounds !== undefined
            ? { maxExtraRounds: this.bisectMaxExtraRounds }
            : {}),
          ...(this.bisectMaxProbes !== undefined ? { maxProbes: this.bisectMaxProbes } : {}),
          ...(this.bisectMaxDurationMs !== undefined
            ? { maxDurationMs: this.bisectMaxDurationMs }
            : {}),
        });

        if (gh !== undefined) {
          const storedComparison =
            this.db !== undefined && job.repository_id !== null
              ? await getStoredComparisonForCommits(this.db, {
                  repositoryId: job.repository_id,
                  baseSha: job.base_sha,
                  headSha: job.head_sha,
                })
              : null;

          if (checkRunId !== undefined) {
            const conclusion =
              storedComparison !== null
                ? resolveCheckConclusion(storedComparison.report, storedComparison.failOnRegression)
                : bisectResult.status === "culprit_found"
                  ? "failure"
                  : "neutral";
            await gh.client.updateCheckRun({
              owner: gh.owner,
              repo: gh.repo,
              installationId: gh.installationId,
              checkRunId,
              status: "completed",
              conclusion,
              output: buildBisectCheckOutput({
                bisect: bisectResult,
                ...(storedComparison !== null
                  ? {
                      report: storedComparison.report,
                      failOnRegression: storedComparison.failOnRegression,
                    }
                  : {}),
              }),
            });
            this.logger?.info(
              { ...jobMeta, checkRunId, operation: "updated", status: "completed", conclusion },
              "check run created/updated",
            );
          }

          if (ghPrNumber !== undefined) {
            const dashboardUrl = this.dashboardBaseUrl
              ? `${this.dashboardBaseUrl}/repos/${job.payload.repoFullName}/prs/${ghPrNumber}`
              : undefined;
            const commitUrlBase = `https://github.com/${job.payload.repoFullName}`;
            const commentBody =
              storedComparison !== null
                ? buildComparisonCommentBody({
                    report: storedComparison.report,
                    baseSha: job.base_sha,
                    headSha: job.head_sha,
                    fingerprint: storedComparison.fingerprint,
                    samplesPerCommit: storedComparison.samplesPerCommit,
                    warmupDiscarded: storedComparison.warmupDiscarded,
                    ...(dashboardUrl !== undefined ? { dashboardUrl } : {}),
                    bisect: bisectResult,
                    commitUrlBase,
                  })
                : buildBisectOnlyCommentBody({
                    bisect: bisectResult,
                    ...(dashboardUrl !== undefined ? { dashboardUrl } : {}),
                    commitUrlBase,
                  });

            const upserted = await upsertPullRequestComment(gh.client, {
              owner: gh.owner,
              repo: gh.repo,
              prNumber: ghPrNumber,
              installationId: gh.installationId,
              body: commentBody,
            });
            this.logger?.info(
              {
                ...jobMeta,
                commentId: upserted.commentId,
                operation: upserted.updated ? "updated" : "created",
              },
              "comment created/updated",
            );

            if (this.db !== undefined && job.payload.pullRequestId !== undefined) {
              await updatePullRequestCommentAndCheck(this.db, job.payload.pullRequestId, {
                commentId: String(upserted.commentId),
                ...(checkRunId !== undefined ? { lastCheckRunId: String(checkRunId) } : {}),
              });
            }
          }
        }

        await this.queue.complete(job.id, this.workerId);
        this.logger?.info(
          {
            ...jobMeta,
            bisectStatus: bisectResult.status,
            ...(bisectResult.culprit !== undefined
              ? { culpritSha: bisectResult.culprit.sha.slice(0, 7) }
              : {}),
            probesUsed: bisectResult.probesUsed,
          },
          `worker finished job ${job.id} verdict ${bisectResult.status}`,
        );
        return;
      }

      const result = await runComparePipeline({
        repoPath: job.payload.repoPath,
        repoFullName: job.payload.repoFullName,
        baseSha: effectiveBaseSha,
        headSha: job.head_sha,
        gitService: this.gitService,
        runner,
        ...(this.db !== undefined ? { db: this.db } : {}),
        ...(job.payload.pullRequestId !== undefined
          ? { pullRequestId: job.payload.pullRequestId }
          : {}),
        ...(job.payload.githubRepoId !== undefined
          ? { githubRepoId: job.payload.githubRepoId }
          : {}),
        ...(ghInstallId !== undefined ? { installationId: ghInstallId } : {}),
      });

      if (gh !== undefined) {
        if (checkRunId !== undefined) {
          const conclusion = resolveCheckConclusion(
            result.report,
            result.execution.config.fail_on_regression,
          );
          await gh.client.updateCheckRun({
            owner: gh.owner,
            repo: gh.repo,
            installationId: gh.installationId,
            checkRunId,
            status: "completed",
            conclusion,
            output: buildComparisonCheckOutput({
              report: result.report,
              baseSha: result.baseSha,
              headSha: result.headSha,
              failOnRegression: result.execution.config.fail_on_regression,
            }),
          });
          this.logger?.info(
            { ...jobMeta, checkRunId, operation: "updated", status: "completed", conclusion },
            "check run created/updated",
          );
        }

        if (ghPrNumber !== undefined) {
          const dashboardUrl = this.dashboardBaseUrl
            ? `${this.dashboardBaseUrl}/repos/${job.payload.repoFullName}/prs/${ghPrNumber}`
            : undefined;
          const upserted = await upsertPullRequestComment(gh.client, {
            owner: gh.owner,
            repo: gh.repo,
            prNumber: ghPrNumber,
            installationId: gh.installationId,
            body: buildComparisonCommentBody({
              report: result.report,
              baseSha: result.baseSha,
              headSha: result.headSha,
              fingerprint: result.execution.fingerprint,
              samplesPerCommit: result.execution.config.samples,
              warmupDiscarded: result.execution.warmupDiscarded,
              ...(dashboardUrl !== undefined ? { dashboardUrl } : {}),
            }),
          });
          this.logger?.info(
            {
              ...jobMeta,
              commentId: upserted.commentId,
              operation: upserted.updated ? "updated" : "created",
            },
            "comment created/updated",
          );

          if (this.db !== undefined && job.payload.pullRequestId !== undefined) {
            await updatePullRequestCommentAndCheck(this.db, job.payload.pullRequestId, {
              commentId: String(upserted.commentId),
              ...(checkRunId !== undefined ? { lastCheckRunId: String(checkRunId) } : {}),
            });
          }
        }
      }

      if (this.autoBisect && result.report.overallVerdict === "regression") {
        const commits = await this.gitService.linearizeFirstParent(
          job.payload.repoPath,
          result.baseSha,
          result.headSha,
        );
        if (commits.length > 1) {
          const enqueuedBisect = await this.queue.enqueue({
            jobType: "bisect",
            benchmarkScope: "bisect",
            repoFullName: job.payload.repoFullName,
            repositoryId: result.persisted?.repositoryId ?? job.repository_id,
            installationId: ghInstallId ?? job.installation_id,
            prNumber: ghPrNumber ?? job.pr_number,
            checkRunId: checkRunId !== undefined ? String(checkRunId) : job.check_run_id,
            baseSha: result.baseSha,
            headSha: result.headSha,
            payload: {
              ...job.payload,
              baseSha: result.baseSha,
              headSha: result.headSha,
              ...(checkRunId !== undefined ? { checkRunId } : {}),
            },
          });
          if (enqueuedBisect.created) {
            this.logger?.info(
              {
                ...jobMeta,
                bisectJobId: enqueuedBisect.job.id,
                commitCount: commits.length,
              },
              `enqueued job ${enqueuedBisect.job.id}`,
            );
          }
        }
      }

      await this.queue.complete(job.id, this.workerId);
      this.logger?.info(
        { ...jobMeta, verdict: result.report.overallVerdict },
        `worker finished job ${job.id} verdict ${result.report.overallVerdict}`,
      );
    } catch (error) {
      const classified = classifyFailure(error);
      const msg = classified.message;
      const willRetry = classified.transient && job.attempts < job.max_attempts;

      const updatedJob = await this.queue.fail(job.id, this.workerId, msg, {
        permanent: !classified.transient,
        jitterRatio: this.retryJitterRatio,
        ...(this.retryBaseBackoffMs !== undefined
          ? { baseBackoffMs: this.retryBaseBackoffMs }
          : {}),
        ...(this.retryMaxBackoffMs !== undefined ? { maxBackoffMs: this.retryMaxBackoffMs } : {}),
      });

      const retriesExhausted =
        classified.transient && (updatedJob?.status === "dead" || job.attempts >= job.max_attempts);

      if (willRetry && updatedJob?.status !== "dead") {
        this.logger?.warn(
          {
            ...jobMeta,
            stage: failureStage,
            category: classified.category,
            nextAvailableAt: updatedJob?.available_at,
            err: msg,
          },
          `worker transient failure on job ${job.id}; scheduled retry`,
        );
        return;
      }

      const isFetchFailure =
        failureStage === "git_fetch" ||
        failureStage === "github" ||
        classified.category === "git_network" ||
        classified.category === "github_api";

      if (gh !== undefined && job.job_type === "compare") {
        const neutralOutput = isFetchFailure
          ? buildFetchFailureNeutralCheckOutput({
              baseSha: job.base_sha,
              headSha: job.head_sha,
              errorMessage: msg,
              retriesExhausted,
            })
          : buildFailureCheckOutput({
              baseSha: job.base_sha,
              headSha: job.head_sha,
              errorMessage: msg,
            });
        try {
          if (checkRunId !== undefined) {
            await gh.client.updateCheckRun({
              owner: gh.owner,
              repo: gh.repo,
              installationId: gh.installationId,
              checkRunId,
              status: "completed",
              conclusion: "neutral",
              output: neutralOutput,
            });
            this.logger?.info(
              {
                ...jobMeta,
                checkRunId,
                operation: "updated",
                status: "completed",
                conclusion: "neutral",
              },
              "check run created/updated",
            );
          } else {
            const created = await gh.client.createCheckRun({
              owner: gh.owner,
              repo: gh.repo,
              installationId: gh.installationId,
              name: PERFBISECT_CHECK_NAME,
              headSha: job.head_sha,
              status: "completed",
              conclusion: "neutral",
              output: neutralOutput,
            });
            checkRunId = created.id;
            this.logger?.info(
              {
                ...jobMeta,
                checkRunId,
                operation: "created",
                status: "completed",
                conclusion: "neutral",
              },
              "check run created/updated",
            );
          }
          if (ghPrNumber !== undefined && !isFetchFailure) {
            const upserted = await upsertPullRequestComment(gh.client, {
              owner: gh.owner,
              repo: gh.repo,
              prNumber: ghPrNumber,
              installationId: gh.installationId,
              body: buildFailureCommentBody({
                baseSha: job.base_sha,
                headSha: job.head_sha,
                errorMessage: msg,
              }),
            });
            this.logger?.info(
              {
                ...jobMeta,
                commentId: upserted.commentId,
                operation: upserted.updated ? "updated" : "created",
              },
              "comment created/updated",
            );
          }
        } catch (reportErr) {
          this.logger?.error(
            {
              jobId: job.id,
              err: reportErr instanceof Error ? reportErr.message : String(reportErr),
            },
            "Failed to post failure status to GitHub",
          );
        }
      }

      this.logger?.error({ ...jobMeta, err: msg }, `worker finished job ${job.id} verdict failed`);
    } finally {
      clearInterval(hbTimer);
    }
  }
}
