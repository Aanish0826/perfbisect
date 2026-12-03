import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { Pool } from "pg";
import type { Logger } from "pino";
import { z } from "zod";
import {
  type StoredComparisonResult,
  getStoredComparisonForCommits,
  updatePullRequestCommentAndCheck,
  upsertRepositoryAndPullRequest,
} from "../db/repository.js";
import type { Database, JobPayload, JobRow } from "../db/schema.js";
import type { GitService } from "../git/git-service.js";
import type { JobQueue } from "../queue/pg-queue.js";
import {
  PERFBISECT_CHECK_NAME,
  buildComparisonCheckOutput,
  buildForkApprovalCheckOutput,
  resolveCheckConclusion,
} from "./checks.js";
import {
  buildComparisonCommentBody,
  buildForkGatingCommentBody,
  upsertPullRequestComment,
} from "./comments.js";
import type { CollaboratorPermission, DeliveryStore, GitHubClient } from "./types.js";

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB
export const PERFBISECT_RUN_LABEL = "perfbisect:run";
const WRITE_PERMISSIONS: ReadonlySet<CollaboratorPermission> = new Set([
  "admin",
  "maintain",
  "write",
]);

/**
 * Verifies GitHub's `X-Hub-Signature-256` header against the exact RAW request body
 * using HMAC-SHA256 and constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (signatureHeader === undefined || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const hex = signatureHeader.slice("sha256=".length);
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return false;
  }
  const expectedDigest = createHmac("sha256", secret).update(rawBody).digest();
  const providedDigest = Buffer.from(hex, "hex");
  if (providedDigest.length !== expectedDigest.length) {
    return false;
  }
  return timingSafeEqual(providedDigest, expectedDigest);
}

/** PostgreSQL-backed webhook delivery store for replay/idempotency protection. */
export class PgDeliveryStore implements DeliveryStore {
  private readonly pool: Pool;

  public constructor(pool: Pool) {
    this.pool = pool;
  }

  public async tryRecordDelivery(deliveryId: string, eventName: string): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO webhook_deliveries (delivery_id, event_name)
       VALUES ($1, $2)
       ON CONFLICT (delivery_id) DO NOTHING
       RETURNING delivery_id`,
      [deliveryId, eventName],
    );
    return (res.rowCount ?? 0) === 1;
  }
}

/** In-memory delivery store for offline unit tests. */
export class InMemoryDeliveryStore implements DeliveryStore {
  private readonly seen = new Set<string>();

  public async tryRecordDelivery(deliveryId: string): Promise<boolean> {
    await Promise.resolve();
    if (this.seen.has(deliveryId)) {
      return false;
    }
    this.seen.add(deliveryId);
    return true;
  }
}

const pullRequestEventSchema = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  label: z
    .object({
      name: z.string(),
    })
    .optional(),
  sender: z.object({
    login: z.string().min(1),
  }),
  installation: z.object({
    id: z.number().int().positive(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    name: z.string().min(1),
    full_name: z.string().min(1),
    default_branch: z.string().min(1).default("main"),
    clone_url: z.string().url(),
    owner: z.object({
      login: z.string().min(1),
    }),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    state: z.string().default("open"),
    base: z.object({
      ref: z.string().min(1),
      sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
    }),
    head: z.object({
      ref: z.string().min(1),
      sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
      repo: z
        .object({
          full_name: z.string().min(1),
          fork: z.boolean().optional(),
        })
        .nullable(),
    }),
  }),
});

export type PullRequestWebhookPayload = z.infer<typeof pullRequestEventSchema>;

export interface WebhookDeliveryContext {
  deliveryId?: string;
  event?: string;
}

export interface PullRequestHandlerResult {
  status: "enqueued" | "deduplicated" | "gated" | "ignored";
  reason?: string;
  jobId?: string;
  checkRunId?: number;
}

export interface WebhookDependencies {
  webhookSecret: string;
  deliveryStore: DeliveryStore;
  queue: JobQueue;
  githubClient: GitHubClient;
  gitService: GitService;
  mirrorRoot: string;
  db?: Kysely<Database>;
  runnerType?: "docker" | "local" | "fake";
  maxBodyBytes?: number;
  dashboardBaseUrl?: string;
  logger?: Logger;
  /** Optional override for resolving merge-base in unit tests without git network calls. */
  resolveMergeBase?: (params: {
    repoFullName: string;
    repoUrl: string;
    mirrorDir: string;
    pullNumber: number;
    baseSha: string;
    headSha: string;
    token: string;
  }) => Promise<string>;
  /** Optional override for loading persisted comparison results on completed duplicates. */
  loadStoredComparison?: (params: {
    repositoryId: string | null;
    repoFullName: string;
    baseSha: string;
    headSha: string;
  }) => Promise<StoredComparisonResult | null>;
}

const SUPPORTED_PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "labeled"]);

function sanitizeMirrorDir(mirrorRoot: string, repoFullName: string): string {
  const safeSlug = repoFullName.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.resolve(mirrorRoot, `${safeSlug}.git`);
}

function getHeaderScalar(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function handlePullRequestWebhook(
  rawPayload: unknown,
  deps: WebhookDependencies,
  context: WebhookDeliveryContext = {},
): Promise<PullRequestHandlerResult> {
  const parsed = pullRequestEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`Invalid pull_request webhook payload: ${parsed.error.message}`);
  }
  const event = parsed.data;
  const owner = event.repository.owner.login;
  const repoName = event.repository.name;
  const repoFullName = event.repository.full_name;
  const installationId = String(event.installation.id);
  const prNumber = event.pull_request.number;
  const headSha = event.pull_request.head.sha;
  const eventName = context.event ?? "pull_request";

  const baseLog = {
    ...(context.deliveryId !== undefined ? { deliveryId: context.deliveryId } : {}),
    event: eventName,
    action: event.action,
    repoFullName,
    prNumber,
    baseSha: event.pull_request.base.sha.slice(0, 7),
    headSha: headSha.slice(0, 7),
  };

  if (!SUPPORTED_PR_ACTIONS.has(event.action)) {
    const reason = `unsupported_action:${event.action}`;
    deps.logger?.info({ ...baseLog, reason }, `ignored: ${reason}`);
    return { status: "ignored", reason };
  }

  const isFork =
    event.pull_request.head.repo === null ||
    event.pull_request.head.repo.full_name !== repoFullName;

  if (event.action === "labeled") {
    if (event.label?.name !== PERFBISECT_RUN_LABEL) {
      const reason = "irrelevant_label";
      deps.logger?.info({ ...baseLog, reason, label: event.label?.name }, `ignored: ${reason}`);
      return { status: "ignored", reason };
    }
    const perm = await deps.githubClient.getCollaboratorPermission({
      owner,
      repo: repoName,
      installationId,
      username: event.sender.login,
    });
    if (!WRITE_PERMISSIONS.has(perm)) {
      const reason = "unauthorized_labeler";
      deps.logger?.warn(
        { ...baseLog, sender: event.sender.login, perm, reason },
        `ignored: ${reason}`,
      );
      return { status: "ignored", reason };
    }
  }

  let repositoryId: string | null = null;
  let pullRequestId: string | undefined;
  if (deps.db !== undefined) {
    const ids = await upsertRepositoryAndPullRequest(deps.db, {
      githubRepoId: String(event.repository.id),
      owner,
      name: repoName,
      fullName: repoFullName,
      installationId,
      defaultBranch: event.repository.default_branch,
      prNumber,
      baseBranch: event.pull_request.base.ref,
      headBranch: event.pull_request.head.ref,
      baseSha: event.pull_request.base.sha,
      headSha,
      isFork,
      state: event.pull_request.state,
    });
    repositoryId = ids.repositoryId;
    pullRequestId = ids.pullRequestId;
  }

  if (repositoryId !== null) {
    await deps.queue.cancelPendingForPr(repositoryId, prNumber);
  }

  const detailsUrl = deps.dashboardBaseUrl
    ? `${deps.dashboardBaseUrl}/repos/${repoFullName}/prs/${prNumber}`
    : undefined;

  // Fork PRs never run automatically on opened/synchronize/reopened.
  if (isFork && event.action !== "labeled") {
    const check = await deps.githubClient.createCheckRun({
      owner,
      repo: repoName,
      installationId,
      name: PERFBISECT_CHECK_NAME,
      headSha,
      status: "completed",
      conclusion: "neutral",
      output: buildForkApprovalCheckOutput(headSha),
    });
    deps.logger?.info(
      {
        ...baseLog,
        checkRunId: check.id,
        operation: "created",
        status: "completed",
        conclusion: "neutral",
      },
      "check run created/updated",
    );

    const comment = await upsertPullRequestComment(deps.githubClient, {
      owner,
      repo: repoName,
      prNumber,
      installationId,
      body: buildForkGatingCommentBody(headSha),
    });
    deps.logger?.info(
      {
        ...baseLog,
        commentId: comment.commentId,
        operation: comment.updated ? "updated" : "created",
      },
      "comment created/updated",
    );

    if (deps.db !== undefined && pullRequestId !== undefined) {
      await updatePullRequestCommentAndCheck(deps.db, pullRequestId, {
        commentId: String(comment.commentId),
        lastCheckRunId: String(check.id),
      });
    }
    deps.logger?.info(
      { ...baseLog, checkRunId: check.id, reason: "fork_requires_label" },
      "ignored: fork_requires_label",
    );
    return { status: "gated", reason: "fork_requires_label", checkRunId: check.id };
  }

  const mirrorDir = sanitizeMirrorDir(deps.mirrorRoot, repoFullName);
  const token = await deps.githubClient.getInstallationToken(installationId);

  let baselineSha: string;
  if (deps.resolveMergeBase !== undefined) {
    baselineSha = await deps.resolveMergeBase({
      repoFullName,
      repoUrl: event.repository.clone_url,
      mirrorDir,
      pullNumber: prNumber,
      baseSha: event.pull_request.base.sha,
      headSha,
      token,
    });
  } else {
    await deps.gitService.cloneOrFetch({
      repoUrl: event.repository.clone_url,
      mirrorDir,
      token,
      pullNumber: prNumber,
    });
    baselineSha = await deps.gitService.mergeBase(mirrorDir, event.pull_request.base.sha, headSha);
  }

  const resolvedLog = {
    ...baseLog,
    baseSha: baselineSha.slice(0, 7),
  };

  const buildPayload = (checkRunId?: number): JobPayload => ({
    repoPath: mirrorDir,
    repoFullName,
    repoUrl: event.repository.clone_url,
    owner,
    repoName,
    installationId,
    pullNumber: prNumber,
    ...(checkRunId !== undefined ? { checkRunId } : {}),
    ...(pullRequestId !== undefined ? { pullRequestId } : {}),
    githubRepoId: String(event.repository.id),
    baseSha: baselineSha,
    headSha,
    runnerType: deps.runnerType ?? "docker",
  });

  const createQueuedCheck = async (): Promise<number> => {
    const check = await deps.githubClient.createCheckRun({
      owner,
      repo: repoName,
      installationId,
      name: PERFBISECT_CHECK_NAME,
      headSha,
      status: "queued",
      ...(detailsUrl !== undefined ? { detailsUrl } : {}),
    });
    deps.logger?.info(
      { ...resolvedLog, checkRunId: check.id, operation: "created", status: "queued" },
      "check run created/updated",
    );
    return check.id;
  };

  const handleDuplicateJob = async (
    existingJob: JobRow,
    createdQueuedCheckId: number | undefined,
  ): Promise<PullRequestHandlerResult> => {
    deps.logger?.info(
      { ...resolvedLog, jobId: existingJob.id, jobStatus: existingJob.status },
      `duplicate job ${existingJob.id} status ${existingJob.status}`,
    );

    if (existingJob.status === "completed") {
      const stored =
        deps.loadStoredComparison !== undefined
          ? await deps.loadStoredComparison({
              repositoryId,
              repoFullName,
              baseSha: baselineSha,
              headSha,
            })
          : deps.db !== undefined && repositoryId !== null
            ? await getStoredComparisonForCommits(deps.db, {
                repositoryId,
                baseSha: baselineSha,
                headSha,
              })
            : null;

      if (stored !== null) {
        const conclusion = resolveCheckConclusion(stored.report, stored.failOnRegression);
        const output = buildComparisonCheckOutput({
          report: stored.report,
          baseSha: baselineSha,
          headSha,
          failOnRegression: stored.failOnRegression,
        });

        let checkRunId: number;
        if (createdQueuedCheckId !== undefined) {
          await deps.githubClient.updateCheckRun({
            owner,
            repo: repoName,
            installationId,
            checkRunId: createdQueuedCheckId,
            status: "completed",
            conclusion,
            ...(detailsUrl !== undefined ? { detailsUrl } : {}),
            output,
          });
          checkRunId = createdQueuedCheckId;
          deps.logger?.info(
            { ...resolvedLog, checkRunId, operation: "updated", status: "completed", conclusion },
            "check run created/updated",
          );
        } else {
          const check = await deps.githubClient.createCheckRun({
            owner,
            repo: repoName,
            installationId,
            name: PERFBISECT_CHECK_NAME,
            headSha,
            status: "completed",
            conclusion,
            ...(detailsUrl !== undefined ? { detailsUrl } : {}),
            output,
          });
          checkRunId = check.id;
          deps.logger?.info(
            { ...resolvedLog, checkRunId, operation: "created", status: "completed", conclusion },
            "check run created/updated",
          );
        }

        const upsertedComment = await upsertPullRequestComment(deps.githubClient, {
          owner,
          repo: repoName,
          prNumber,
          installationId,
          body: buildComparisonCommentBody({
            report: stored.report,
            baseSha: baselineSha,
            headSha,
            fingerprint: stored.fingerprint,
            samplesPerCommit: stored.samplesPerCommit,
            warmupDiscarded: stored.warmupDiscarded,
            ...(detailsUrl !== undefined ? { dashboardUrl: detailsUrl } : {}),
          }),
        });
        deps.logger?.info(
          {
            ...resolvedLog,
            commentId: upsertedComment.commentId,
            operation: upsertedComment.updated ? "updated" : "created",
          },
          "comment created/updated",
        );

        if (deps.db !== undefined && pullRequestId !== undefined) {
          await updatePullRequestCommentAndCheck(deps.db, pullRequestId, {
            commentId: String(upsertedComment.commentId),
            lastCheckRunId: String(checkRunId),
          });
        }

        return {
          status: "deduplicated",
          reason: "reposted_completed_result",
          jobId: existingJob.id,
          checkRunId,
        };
      }
    }

    if (
      existingJob.status === "failed" ||
      existingJob.status === "dead" ||
      existingJob.status === "cancelled" ||
      existingJob.status === "completed"
    ) {
      const previousStatus = existingJob.status;
      const checkRunId = createdQueuedCheckId ?? (await createQueuedCheck());
      if (deps.db !== undefined && pullRequestId !== undefined) {
        await updatePullRequestCommentAndCheck(deps.db, pullRequestId, {
          lastCheckRunId: String(checkRunId),
        });
      }
      const requeued = await deps.queue.requeue(existingJob.id, {
        prNumber,
        checkRunId: String(checkRunId),
        installationId,
        payload: buildPayload(checkRunId),
      });
      if (requeued !== null) {
        deps.logger?.info(
          {
            ...resolvedLog,
            jobId: requeued.id,
            checkRunId,
            requeuedFrom: previousStatus,
          },
          `enqueued job ${requeued.id}`,
        );
        return {
          status: "enqueued",
          reason:
            previousStatus === "completed"
              ? "requeued_missing_results"
              : `requeued_${previousStatus}_job`,
          jobId: requeued.id,
          checkRunId,
        };
      }
    }

    const existingCheckRunId =
      existingJob.check_run_id !== null
        ? Number(existingJob.check_run_id)
        : existingJob.payload.checkRunId;

    if (createdQueuedCheckId !== undefined && existingCheckRunId !== undefined) {
      await deps.githubClient.updateCheckRun({
        owner,
        repo: repoName,
        installationId,
        checkRunId: createdQueuedCheckId,
        status: "completed",
        conclusion: "neutral",
        output: {
          title: `Benchmark run already ${existingJob.status}`,
          summary: `Job \`${existingJob.id}\` is already \`${existingJob.status}\` for \`${baselineSha.slice(0, 7)}\` -> \`${headSha.slice(0, 7)}\`.`,
        },
      });
      deps.logger?.info(
        {
          ...resolvedLog,
          checkRunId: createdQueuedCheckId,
          operation: "updated",
          status: "completed",
          conclusion: "neutral",
        },
        "check run created/updated",
      );
    }

    const activeCheckRunId = existingCheckRunId ?? createdQueuedCheckId;
    return {
      status: "deduplicated",
      reason: `job_already_${existingJob.status}`,
      jobId: existingJob.id,
      ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
    };
  };

  const existingJob = await deps.queue.findByIdempotencyKey({
    repoFullName,
    baseSha: baselineSha,
    headSha,
    benchmarkScope: "all",
  });
  if (existingJob !== null) {
    return await handleDuplicateJob(existingJob, undefined);
  }

  const queuedCheckId = await createQueuedCheck();
  const enqueued = await deps.queue.enqueue({
    jobType: "compare",
    repoFullName,
    repositoryId,
    installationId,
    prNumber,
    checkRunId: String(queuedCheckId),
    baseSha: baselineSha,
    headSha,
    payload: buildPayload(queuedCheckId),
  });

  if (deps.db !== undefined && pullRequestId !== undefined) {
    await updatePullRequestCommentAndCheck(deps.db, pullRequestId, {
      lastCheckRunId: String(queuedCheckId),
    });
  }

  if (!enqueued.created) {
    return await handleDuplicateJob(enqueued.job, queuedCheckId);
  }

  deps.logger?.info(
    { ...resolvedLog, jobId: enqueued.job.id, checkRunId: queuedCheckId },
    `enqueued job ${enqueued.job.id}`,
  );
  return {
    status: "enqueued",
    jobId: enqueued.job.id,
    checkRunId: queuedCheckId,
  };
}

/** Builds the Fastify HTTP server with raw-body HMAC-SHA256 webhook verification. */
export function buildWebhookServer(deps: WebhookDependencies): FastifyInstance {
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES;
  const app = Fastify({
    bodyLimit: maxBodyBytes,
    logger: false,
  });

  app.get("/healthz", async () => {
    await Promise.resolve();
    return { status: "ok" };
  });

  app.register((webhookScope, _opts, done) => {
    webhookScope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_req, body, parseDone) => {
        parseDone(null, body);
      },
    );

    webhookScope.post("/webhook", async (request, reply) => {
      const deliveryId = getHeaderScalar(request.headers["x-github-delivery"]);
      const eventName = getHeaderScalar(request.headers["x-github-event"]);

      if (!Buffer.isBuffer(request.body)) {
        deps.logger?.warn(
          {
            ...(deliveryId !== undefined ? { deliveryId } : {}),
            ...(eventName !== undefined ? { event: eventName } : {}),
            reason: "expected_raw_json_buffer",
          },
          "ignored: expected_raw_json_buffer",
        );
        return await reply.code(400).send({ error: "Expected raw application/json buffer body" });
      }

      const sigHeader = getHeaderScalar(request.headers["x-hub-signature-256"]);
      if (!verifyWebhookSignature(request.body, sigHeader, deps.webhookSecret)) {
        deps.logger?.warn(
          {
            ...(deliveryId !== undefined ? { deliveryId } : {}),
            ...(eventName !== undefined ? { event: eventName } : {}),
            reason: "invalid_webhook_signature",
          },
          "ignored: invalid_webhook_signature",
        );
        return await reply.code(401).send({ error: "Invalid webhook signature" });
      }

      if (!deliveryId || !eventName) {
        deps.logger?.warn(
          {
            ...(deliveryId !== undefined ? { deliveryId } : {}),
            ...(eventName !== undefined ? { event: eventName } : {}),
            reason: "missing_delivery_or_event_header",
          },
          "ignored: missing_delivery_or_event_header",
        );
        return await reply
          .code(400)
          .send({ error: "Missing X-GitHub-Delivery or X-GitHub-Event header" });
      }

      let payload: unknown;
      try {
        payload = JSON.parse(request.body.toString("utf8"));
      } catch {
        deps.logger?.warn(
          { deliveryId, event: eventName, reason: "malformed_json_payload" },
          "ignored: malformed_json_payload",
        );
        return await reply.code(400).send({ error: "Malformed JSON payload" });
      }

      const isNewDelivery = await deps.deliveryStore.tryRecordDelivery(deliveryId, eventName);
      if (!isNewDelivery) {
        deps.logger?.info(
          { deliveryId, event: eventName, reason: "duplicate_delivery" },
          "replay delivery ignored",
        );
        return await reply.code(200).send({ status: "ignored", reason: "duplicate_delivery" });
      }

      if (eventName !== "pull_request") {
        const reason = `unsupported_event:${eventName}`;
        deps.logger?.info({ deliveryId, event: eventName, reason }, `ignored: ${reason}`);
        return await reply.code(200).send({ status: "ignored", reason });
      }

      try {
        const result = await handlePullRequestWebhook(payload, deps, {
          deliveryId,
          event: eventName,
        });
        return await reply.code(200).send(result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        deps.logger?.error({ deliveryId, event: eventName, err: msg }, "Webhook processing failed");
        return await reply.code(400).send({ error: msg });
      }
    });

    done();
  });

  return app;
}
