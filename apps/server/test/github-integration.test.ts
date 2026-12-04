import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredComparisonResult } from "../src/db/repository.js";
import type { JobRow } from "../src/db/schema.js";
import { GitService } from "../src/git/git-service.js";
import { InstallationTokenManager, createAppJwt } from "../src/github/auth.js";
import { PERFBISECT_COMMENT_MARKER, upsertPullRequestComment } from "../src/github/comments.js";
import { FakeGitHubClient } from "../src/github/octokit-client.js";
import {
  InMemoryDeliveryStore,
  PERFBISECT_RUN_LABEL,
  buildWebhookServer,
  verifyWebhookSignature,
} from "../src/github/webhook.js";
import type {
  EnqueueJobInput,
  FailOptions,
  IdempotencyLookupInput,
  JobQueue,
  RequeueJobInput,
} from "../src/queue/pg-queue.js";
import { classifyFailure } from "../src/queue/failure-classification.js";
import { buildJobIdempotencyKey, decideFailureOutcome } from "../src/queue/queue-state.js";
import { JobWorker } from "../src/queue/worker.js";
import { DEFAULT_DOCKER_LIMITS, buildDockerRunArgs } from "../src/runner/docker-runner.js";
import { FakeRunner } from "../src/runner/fake-runner.js";
import { RunnerTimeoutError, type Runner } from "../src/runner/types.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

function signBody(body: string | Buffer, secret: string): string {
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}

class InMemoryJobQueue implements JobQueue {
  private nextId = 1;
  public readonly jobs: JobRow[] = [];
  public readonly cancelledPrs: number[] = [];

  public async enqueue(input: EnqueueJobInput) {
    await Promise.resolve();
    const key = buildJobIdempotencyKey({
      repo: input.repoFullName,
      baseSha: input.baseSha,
      headSha: input.headSha,
      benchmark: input.benchmarkScope ?? "all",
    });
    const existing = this.jobs.find((j) => j.idempotency_key === key);
    if (existing !== undefined) {
      return { job: existing, created: false };
    }
    const row: JobRow = {
      id: String(this.nextId++),
      idempotency_key: key,
      job_type: input.jobType ?? "compare",
      repository_id: input.repositoryId ?? null,
      installation_id: input.installationId ?? null,
      pr_number: input.prNumber ?? null,
      check_run_id: input.checkRunId ?? null,
      base_sha: input.baseSha,
      head_sha: input.headSha,
      benchmark_scope: input.benchmarkScope ?? "all",
      payload: input.payload,
      status: "queued",
      attempts: 0,
      max_attempts: input.maxAttempts ?? 3,
      available_at: new Date(),
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      last_error: null,
      started_at: null,
      completed_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    this.jobs.push(row);
    return { job: row, created: true };
  }

  public async claimNext(workerId: string): Promise<JobRow | null> {
    await Promise.resolve();
    const next = this.jobs.find((j) => j.status === "queued" || j.status === "failed");
    if (next === undefined) return null;
    next.status = "running";
    next.attempts += 1;
    next.lease_owner = workerId;
    return next;
  }

  public async heartbeat(): Promise<boolean> {
    await Promise.resolve();
    return true;
  }

  public async complete(jobId: string, workerId: string): Promise<JobRow | null> {
    await Promise.resolve();
    const job = this.jobs.find((j) => j.id === jobId && j.lease_owner === workerId);
    if (job === undefined) return null;
    job.status = "completed";
    job.completed_at = new Date();
    return job;
  }

  public async fail(
    jobId: string,
    workerId: string,
    err: string,
    options: FailOptions = {},
  ): Promise<JobRow | null> {
    await Promise.resolve();
    const job = this.jobs.find((j) => j.id === jobId && j.lease_owner === workerId);
    if (job === undefined) return null;
    const decision = decideFailureOutcome({
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
      baseBackoffMs: options.baseBackoffMs ?? 5_000,
      maxBackoffMs: options.maxBackoffMs ?? 300_000,
      jitterRatio: options.jitterRatio ?? 0.25,
      ...(options.randomSample !== undefined ? { randomSample: options.randomSample } : {}),
      ...(options.permanent !== undefined ? { permanent: options.permanent } : {}),
    });
    job.status = decision.nextStatus;
    job.available_at = decision.nextAvailableAt;
    job.lease_owner = null;
    job.last_error = err;
    return job;
  }

  public async release(jobId: string, workerId: string): Promise<JobRow | null> {
    await Promise.resolve();
    const job = this.jobs.find((j) => j.id === jobId && j.lease_owner === workerId);
    if (job === undefined) return null;
    job.status = "queued";
    job.lease_owner = null;
    return job;
  }

  public async recoverExpiredLeases(): Promise<JobRow[]> {
    await Promise.resolve();
    return [];
  }

  public async cancelPendingForPr(_repoId: string, prNumber: number): Promise<number> {
    await Promise.resolve();
    this.cancelledPrs.push(prNumber);
    let count = 0;
    for (const job of this.jobs) {
      if (job.pr_number === prNumber && (job.status === "queued" || job.status === "failed")) {
        job.status = "cancelled";
        count++;
      }
    }
    return count;
  }

  public async getById(jobId: string): Promise<JobRow | null> {
    await Promise.resolve();
    return this.jobs.find((j) => j.id === jobId) ?? null;
  }

  public async findByIdempotencyKey(input: IdempotencyLookupInput): Promise<JobRow | null> {
    await Promise.resolve();
    const key = buildJobIdempotencyKey({
      repo: input.repoFullName,
      baseSha: input.baseSha,
      headSha: input.headSha,
      benchmark: input.benchmarkScope ?? "all",
    });
    return this.jobs.find((j) => j.idempotency_key === key) ?? null;
  }

  public async requeue(jobId: string, input: RequeueJobInput = {}): Promise<JobRow | null> {
    await Promise.resolve();
    const job = this.jobs.find((j) => j.id === jobId);
    if (
      job === undefined ||
      (job.status !== "failed" &&
        job.status !== "dead" &&
        job.status !== "cancelled" &&
        job.status !== "completed")
    ) {
      return null;
    }
    job.status = "queued";
    job.attempts = 0;
    job.available_at = new Date();
    job.lease_owner = null;
    job.lease_expires_at = null;
    job.heartbeat_at = null;
    job.last_error = null;
    job.started_at = null;
    job.completed_at = null;
    if (input.checkRunId !== undefined) {
      job.check_run_id = input.checkRunId;
    }
    if (input.prNumber !== undefined) {
      job.pr_number = input.prNumber;
    }
    if (input.installationId !== undefined) {
      job.installation_id = input.installationId;
    }
    if (input.payload !== undefined) {
      job.payload = input.payload;
    }
    job.updated_at = new Date();
    return job;
  }
}

function makePrWebhookBody(overrides: {
  action?: string;
  prNumber?: number;
  baseSha?: string;
  headSha?: string;
  isFork?: boolean;
  labelName?: string;
  senderLogin?: string;
}): string {
  const isFork = overrides.isFork ?? false;
  return JSON.stringify({
    action: overrides.action ?? "opened",
    number: overrides.prNumber ?? 7,
    ...(overrides.labelName !== undefined ? { label: { name: overrides.labelName } } : {}),
    sender: { login: overrides.senderLogin ?? "contributor" },
    installation: { id: 99001 },
    repository: {
      id: 123456,
      name: "demo-repo",
      full_name: "acme/demo-repo",
      default_branch: "main",
      clone_url: "https://github.com/acme/demo-repo.git",
      owner: { login: "acme" },
    },
    pull_request: {
      number: overrides.prNumber ?? 7,
      state: "open",
      base: {
        ref: "main",
        sha: overrides.baseSha ?? "1111111111111111111111111111111111111111",
      },
      head: {
        ref: "feature",
        sha: overrides.headSha ?? "2222222222222222222222222222222222222222",
        repo: {
          full_name: isFork ? "fork-user/demo-repo" : "acme/demo-repo",
          fork: isFork,
        },
      },
    },
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("GitHub App JWT & installation token caching", () => {
  it("signs valid RS256 JWTs and caches installation tokens until shortly before expiry", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "pkcs1", format: "pem" }).toString();

    const nowSec = 1_700_000_000;
    const jwt = createAppJwt({ appId: 42, privateKeyPem, nowSeconds: nowSec });
    const [headerB64, payloadB64, sigB64] = jwt.split(".");
    expect(headerB64).toBeDefined();
    expect(payloadB64).toBeDefined();
    expect(sigB64).toBeDefined();

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const sigBuf = Buffer.from((sigB64 ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
    expect(verifier.verify(publicKeyPem, sigBuf)).toBe(true);

    const parsedPayload = JSON.parse(
      Buffer.from(payloadB64 ?? "", "base64url").toString("utf8"),
    ) as { iss: string; iat: number; exp: number };
    expect(parsedPayload.iss).toBe("42");

    let currentMs = 1_700_000_000_000;
    const exchangeToken = vi.fn(async (installId: string) => {
      await Promise.resolve();
      return {
        token: `ghs_tok_${installId}_${currentMs}`,
        expiresAtMs: currentMs + 3_600_000, // 1 hour
      };
    });

    const mgr = new InstallationTokenManager({
      appId: 42,
      privateKeyPem,
      refreshMarginMs: 120_000,
      nowMs: () => currentMs,
      exchangeToken,
    });

    const t1 = await mgr.getToken("99");
    const t2 = await mgr.getToken("99");
    expect(t1).toBe(t2);
    expect(exchangeToken).toHaveBeenCalledTimes(1);

    // Advance within 60s of expiry (< 120s refreshMarginMs) -> triggers refresh
    currentMs += 3_540_000;
    const t3 = await mgr.getToken("99");
    expect(t3).not.toBe(t1);
    expect(exchangeToken).toHaveBeenCalledTimes(2);
  });
});

describe("Webhook signature verification, replay protection, and body limits", () => {
  const secret = "test-webhook-secret-123456";

  it("verifies valid signatures and rejects missing, tampered, or wrong-length signatures", () => {
    const raw = Buffer.from('{"hello":"world"}', "utf8");
    const valid = signBody(raw, secret);

    expect(verifyWebhookSignature(raw, valid, secret)).toBe(true);
    expect(verifyWebhookSignature(raw, undefined, secret)).toBe(false);
    expect(verifyWebhookSignature(raw, "sha256=deadbeef", secret)).toBe(false);
    expect(verifyWebhookSignature(Buffer.from('{"hello":"evil"}', "utf8"), valid, secret)).toBe(
      false,
    );
  });

  it("rejects bad signatures with 401 before JSON parsing, rejects oversized bodies, and ignores replays", async () => {
    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();
    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: new GitService(),
      mirrorRoot: os.tmpdir(),
      maxBodyBytes: 4096,
      resolveMergeBase: async ({ baseSha }) => {
        await Promise.resolve();
        return baseSha;
      },
    });

    // 1. Invalid signature with malformed JSON MUST return 401 (before JSON.parse)
    const badSigRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
        "x-github-delivery": "deliv-bad",
        "x-github-event": "pull_request",
      },
      payload: "{not-valid-json",
    });
    expect(badSigRes.statusCode).toBe(401);

    // 2. Missing signature header -> 401
    const missingSigRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": "deliv-missing",
        "x-github-event": "pull_request",
      },
      payload: "{}",
    });
    expect(missingSigRes.statusCode).toBe(401);

    // 3. Oversized body -> 413
    const bigBody = JSON.stringify({ pad: "x".repeat(6000) });
    const bigRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(bigBody, secret),
        "x-github-delivery": "deliv-big",
        "x-github-event": "pull_request",
      },
      payload: bigBody,
    });
    expect(bigRes.statusCode).toBe(413);

    // 4. Valid same-repo PR webhook enqueues job + replay with same delivery ID is ignored
    const validBody = makePrWebhookBody({ action: "opened", isFork: false });
    const sig = signBody(validBody, secret);

    const okRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-delivery": "deliv-1",
        "x-github-event": "pull_request",
      },
      payload: validBody,
    });
    expect(okRes.statusCode).toBe(202);
    expect(queue.jobs).toHaveLength(1);

    const replayRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-delivery": "deliv-1",
        "x-github-event": "pull_request",
      },
      payload: validBody,
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json()).toEqual({ status: "ignored", reason: "duplicate_delivery" });
    expect(queue.jobs).toHaveLength(1);

    await app.close();
  });
});

describe("Fork gating, label authorization, comment upsert, and worker check-run transitions", () => {
  const secret = "test-webhook-secret-abcdef";

  it("gates fork PRs until perfbisect:run is applied by a user with write access", async () => {
    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();
    githubClient.setCollaboratorPermission("acme", "demo-repo", "outsider", "read");
    githubClient.setCollaboratorPermission("acme", "demo-repo", "maintainer", "write");

    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: new GitService(),
      mirrorRoot: os.tmpdir(),
      resolveMergeBase: async ({ baseSha }) => {
        await Promise.resolve();
        return baseSha;
      },
    });

    // 1. Fork PR opened -> neutral check + gating comment, NO job enqueued
    const forkOpened = makePrWebhookBody({ action: "opened", isFork: true, prNumber: 12 });
    const res1 = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(forkOpened, secret),
        "x-github-delivery": "fork-1",
        "x-github-event": "pull_request",
      },
      payload: forkOpened,
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({ status: "gated", reason: "fork_requires_label" });
    expect(queue.jobs).toHaveLength(0);
    const prComments = await githubClient.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      installationId: "99001",
      prNumber: 12,
    });
    expect(prComments).toHaveLength(1);
    expect(prComments[0]?.body).toContain(PERFBISECT_COMMENT_MARKER);

    // 2. perfbisect:run applied by user with read-only access -> ignored, NO job enqueued
    const unauthorizedLabel = makePrWebhookBody({
      action: "labeled",
      isFork: true,
      prNumber: 12,
      labelName: PERFBISECT_RUN_LABEL,
      senderLogin: "outsider",
    });
    const res2 = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(unauthorizedLabel, secret),
        "x-github-delivery": "fork-2",
        "x-github-event": "pull_request",
      },
      payload: unauthorizedLabel,
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json()).toEqual({ status: "ignored", reason: "unauthorized_labeler" });
    expect(queue.jobs).toHaveLength(0);

    // 3. perfbisect:run applied by maintainer with write access -> enqueues job + queued check run
    const authorizedLabel = makePrWebhookBody({
      action: "labeled",
      isFork: true,
      prNumber: 12,
      labelName: PERFBISECT_RUN_LABEL,
      senderLogin: "maintainer",
    });
    const res3 = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(authorizedLabel, secret),
        "x-github-delivery": "fork-3",
        "x-github-event": "pull_request",
      },
      payload: authorizedLabel,
    });
    expect(res3.statusCode).toBe(202);
    expect(res3.json()).toMatchObject({ status: "enqueued" });
    expect(queue.jobs).toHaveLength(1);

    await app.close();
  });

  it("upserts a single PR comment without creating duplicates", async () => {
    const client = new FakeGitHubClient();
    const first = await upsertPullRequestComment(client, {
      owner: "acme",
      repo: "demo-repo",
      prNumber: 5,
      installationId: "1",
      body: `${PERFBISECT_COMMENT_MARKER}\nFirst body`,
    });
    const second = await upsertPullRequestComment(client, {
      owner: "acme",
      repo: "demo-repo",
      prNumber: 5,
      installationId: "1",
      body: `${PERFBISECT_COMMENT_MARKER}\nUpdated body`,
    });

    expect(first.updated).toBe(false);
    expect(second.updated).toBe(true);
    expect(second.commentId).toBe(first.commentId);
    const list = await client.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      prNumber: 5,
      installationId: "1",
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.body).toContain("Updated body");
  });

  it("drives Check Run transitions (queued -> in_progress -> completed), upserts comment, and never passes token into runner env", async () => {
    const repoDir = await makeTempDir("pb-gh-worker-");
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "test@perfbisect.local");
    await git(repoDir, "config", "user.name", "PerfBisect Test");
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      "run: node bench.js\nsamples: 12\nwarmup: 2\nthreshold_pct: 5\nalpha: 0.01\nfail_on_regression: true\n",
      "utf8",
    );
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "base");
    const baseSha = await git(repoDir, "rev-parse", "HEAD");

    await writeFile(path.join(repoDir, "change.txt"), "slower", "utf8");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "head");
    const headSha = await git(repoDir, "rev-parse", "HEAD");

    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();
    const installToken = "ghs_NEVER_IN_RUNNER_ENV_TOKEN";
    githubClient.tokensByInstall.set("777", installToken);

    const queuedCheck = await githubClient.createCheckRun({
      owner: "acme",
      repo: "demo-repo",
      installationId: "777",
      name: "PerfBisect",
      headSha,
      status: "queued",
    });

    await queue.enqueue({
      repoFullName: "acme/demo-repo",
      installationId: "777",
      prNumber: 15,
      checkRunId: String(queuedCheck.id),
      baseSha,
      headSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "777",
        pullNumber: 15,
        checkRunId: queuedCheck.id,
        baseSha,
        headSha,
        runnerType: "fake",
      },
    });

    const runner = new FakeRunner({
      multipliersByCommit: { [baseSha]: 1.0, [headSha]: 1.25 },
    });

    const worker = new JobWorker({
      queue,
      gitService: new GitService(),
      runnerFactory: () => runner,
      workerId: "gh-worker-1",
      githubClient,
    });

    const ran = await worker.runOnce();
    expect(ran).toBe(true);

    // Check run transitions: queued -> in_progress -> completed (failure because fail_on_regression=true)
    const check = githubClient.checkRuns.get(queuedCheck.id);
    expect(check?.history.map((h) => h.status)).toEqual(["queued", "in_progress", "completed"]);
    expect(check?.history[2]?.conclusion).toBe("failure");
    expect(check?.history[2]?.output?.summary).toContain("parse_json");

    // Comment posted with marker and noise note
    const comments = await githubClient.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      installationId: "777",
      prNumber: 15,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(PERFBISECT_COMMENT_MARKER);
    expect(comments[0]?.body).toContain("Noise note");

    // Token is never passed to Docker container arguments even when present on host
    const dockerArgs = buildDockerRunArgs({
      step: "run",
      containerName: "pb-token-check",
      image: "node:20-bookworm-slim",
      command: "node bench.js",
      workspaceHostPath: "/tmp/ws",
      outHostDir: "/tmp/out",
      limits: DEFAULT_DOCKER_LIMITS,
    });
    expect(dockerArgs.join(" ")).not.toContain(installToken);

    // Runner timeout / error posts neutral conclusion and failure comment, never false success
    const queuedCheck2 = await githubClient.createCheckRun({
      owner: "acme",
      repo: "demo-repo",
      installationId: "777",
      name: "PerfBisect",
      headSha: baseSha,
      status: "queued",
    });
    await queue.enqueue({
      repoFullName: "acme/demo-repo",
      installationId: "777",
      prNumber: 15,
      checkRunId: String(queuedCheck2.id),
      baseSha: headSha,
      headSha: baseSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "777",
        pullNumber: 15,
        checkRunId: queuedCheck2.id,
        baseSha: headSha,
        headSha: baseSha,
        runnerType: "fake",
      },
    });

    const failingRunner: Runner = {
      name: "fake",
      prepare: async () => {
        await Promise.resolve();
        throw new RunnerTimeoutError(5000, "run");
      },
      run: async () => {
        await Promise.resolve();
        throw new Error("unreachable");
      },
      cleanup: async () => {},
    };
    const failingWorker = new JobWorker({
      queue,
      gitService: new GitService(),
      runnerFactory: () => failingRunner,
      workerId: "gh-worker-2",
      githubClient,
    });
    await failingWorker.runOnce();

    const failCheck = githubClient.checkRuns.get(queuedCheck2.id);
    expect(failCheck?.history.map((h) => h.status)).toEqual(["queued", "in_progress", "completed"]);
    expect(failCheck?.history[2]?.conclusion).toBe("neutral");
    expect(failCheck?.history[2]?.output?.title).toContain("failed");

    const updatedComments = await githubClient.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      installationId: "777",
      prNumber: 15,
    });
    expect(updatedComments).toHaveLength(1);
    expect(updatedComments[0]?.body).toContain("Execution Failed");
  });
});

interface CapturedLogEntry {
  level: number;
  msg: string;
  deliveryId?: string;
  event?: string;
  action?: string;
  repoFullName?: string;
  prNumber?: number;
  baseSha?: string;
  headSha?: string;
  jobId?: string;
  jobStatus?: string;
  verdict?: string;
}

function createLogCapture(): {
  logger: pino.Logger;
  entries: () => CapturedLogEntry[];
  rawText: () => string;
} {
  let raw = "";
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      callback();
    },
  });
  const logger = pino(
    {
      level: "info",
      redact: {
        paths: ["token", "secret", "privateKey", "authorization", "*.token", "*.secret"],
        remove: true,
      },
    },
    stream,
  );
  return {
    logger,
    rawText: () => raw,
    entries: () =>
      raw
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as CapturedLogEntry),
  };
}

describe("Webhook duplicate idempotency handling and structured pino logging", () => {
  const secret = "super-secret-webhook-key-xyz";
  const baseSha = "1111111abcdef111111111111111111111111111";
  const headSha = "2222222fedcba222222222222222222222222222";

  it("logs ignored actions/events and replays without leaking secrets", async () => {
    const capture = createLogCapture();
    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();
    const installToken = "ghs_SENSITIVE_TOKEN_SHOULD_NEVER_LOG";
    githubClient.tokensByInstall.set("99001", installToken);

    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: new GitService(),
      mirrorRoot: os.tmpdir(),
      logger: capture.logger,
      resolveMergeBase: async ({ baseSha: b }) => {
        await Promise.resolve();
        return b;
      },
    });

    const closedBody = makePrWebhookBody({ action: "closed", prNumber: 21, baseSha, headSha });
    const sigClosed = signBody(closedBody, secret);

    const closedRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sigClosed,
        "x-github-delivery": "deliv-closed-1",
        "x-github-event": "pull_request",
      },
      payload: closedBody,
    });
    expect(closedRes.statusCode).toBe(200);
    expect(closedRes.json()).toEqual({ status: "ignored", reason: "unsupported_action:closed" });

    // Replay with identical delivery ID -> ignored and logged
    const replayRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sigClosed,
        "x-github-delivery": "deliv-closed-1",
        "x-github-event": "pull_request",
      },
      payload: closedBody,
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json()).toEqual({ status: "ignored", reason: "duplicate_delivery" });

    // Non-PR event -> ignored and logged
    const pushBody = JSON.stringify({ ref: "refs/heads/main" });
    const pushRes = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(pushBody, secret),
        "x-github-delivery": "deliv-push-1",
        "x-github-event": "push",
      },
      payload: pushBody,
    });
    expect(pushRes.statusCode).toBe(200);
    expect(pushRes.json()).toEqual({ status: "ignored", reason: "unsupported_event:push" });

    const logs = capture.entries();
    expect(
      logs.find(
        (e) =>
          e.msg === "ignored: unsupported_action:closed" &&
          e.deliveryId === "deliv-closed-1" &&
          e.event === "pull_request" &&
          e.action === "closed" &&
          e.repoFullName === "acme/demo-repo" &&
          e.prNumber === 21 &&
          e.baseSha === "1111111" &&
          e.headSha === "2222222",
      ),
    ).toBeDefined();
    expect(
      logs.find(
        (e) =>
          e.msg === "replay delivery ignored" &&
          e.deliveryId === "deliv-closed-1" &&
          e.event === "pull_request",
      ),
    ).toBeDefined();
    expect(
      logs.find(
        (e) =>
          e.msg === "ignored: unsupported_event:push" &&
          e.deliveryId === "deliv-push-1" &&
          e.event === "push",
      ),
    ).toBeDefined();

    const rawLogs = capture.rawText();
    expect(rawLogs).not.toContain(secret);
    expect(rawLogs).not.toContain(installToken);
    expect(rawLogs).not.toContain("sha256=");
    expect(rawLogs).not.toContain("PRIVATE KEY");

    await app.close();
  });

  it("re-posts stored Check Run and PR comment when a duplicate job is already completed", async () => {
    const capture = createLogCapture();
    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();

    const storedResult: StoredComparisonResult = {
      report: {
        overallVerdict: "regression",
        alpha: 0.01,
        thresholdPct: 5,
        benchmarks: [
          {
            name: "sort_bench",
            unit: "ms",
            direction: "lower_is_better",
            mannWhitney: {
              u: 10,
              u1: 10,
              u2: 134,
              n1: 12,
              n2: 12,
              meanU: 72,
              stdU: 17.32,
              tieCorrectionSum: 0,
              z: 3.58,
              pValue: 0.0003,
            },
            adjustedPValue: 0.0003,
            effect: {
              baseMedian: 10,
              headMedian: 13,
              estimate: 0.3,
              changePct: 30,
              ciLower: 0.2,
              ciUpper: 0.4,
              ciLowerPct: 20,
              ciUpperPct: 40,
              iterations: 2000,
              seed: 1,
            },
            verdict: "regression",
          },
        ],
      },
      fingerprint: {
        os: "linux",
        arch: "x64",
        cpuModel: "Test CPU",
        cpuCores: 4,
        runnerType: "fake",
      },
      failOnRegression: true,
      samplesPerCommit: 12,
      warmupDiscarded: 2,
    };

    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: new GitService(),
      mirrorRoot: os.tmpdir(),
      logger: capture.logger,
      resolveMergeBase: async ({ baseSha: b }) => {
        await Promise.resolve();
        return b;
      },
      loadStoredComparison: async () => {
        await Promise.resolve();
        return storedResult;
      },
    });

    // 1. Initial opened PR enqueues job 1
    const openedBody = makePrWebhookBody({ action: "opened", prNumber: 33, baseSha, headSha });
    const res1 = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(openedBody, secret),
        "x-github-delivery": "deliv-open-33",
        "x-github-event": "pull_request",
      },
      payload: openedBody,
    });
    expect(res1.statusCode).toBe(202);
    expect(res1.json()).toMatchObject({ status: "enqueued", jobId: "1" });

    // Mark job 1 completed
    await queue.claimNext("w1");
    await queue.complete("1", "w1");

    const checkCountBeforeReopen = githubClient.checkRuns.size;

    // 2. Reopened PR with same (repo, baseSha, headSha) -> re-posts completed check & comment
    const reopenedBody = makePrWebhookBody({ action: "reopened", prNumber: 33, baseSha, headSha });
    const res2 = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(reopenedBody, secret),
        "x-github-delivery": "deliv-reopen-33",
        "x-github-event": "pull_request",
      },
      payload: reopenedBody,
    });
    expect(res2.statusCode).toBe(200);
    const body2 = res2.json<{
      status: string;
      reason?: string;
      jobId: string;
      checkRunId: number;
    }>();
    expect(body2.status).toBe("deduplicated");
    expect(body2.reason).toBe("reposted_completed_result");
    expect(body2.jobId).toBe("1");
    expect(queue.jobs).toHaveLength(1);

    // No orphaned queued check run: the newly created check run is immediately completed (failure)
    expect(githubClient.checkRuns.size).toBe(checkCountBeforeReopen + 1);
    const repostedCheck = githubClient.checkRuns.get(body2.checkRunId);
    expect(repostedCheck?.history).toHaveLength(1);
    expect(repostedCheck?.history[0]?.status).toBe("completed");
    expect(repostedCheck?.history[0]?.conclusion).toBe("failure");
    expect(repostedCheck?.history[0]?.output?.summary).toContain("sort_bench");

    const comments = await githubClient.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      installationId: "99001",
      prNumber: 33,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("sort_bench");

    const logs = capture.entries();
    expect(logs.some((e) => e.msg === "enqueued job 1" && e.action === "opened")).toBe(true);
    expect(
      logs.some((e) => e.msg === "duplicate job 1 status completed" && e.action === "reopened"),
    ).toBe(true);
    expect(logs.some((e) => e.msg === "check run created/updated" && e.action === "reopened")).toBe(
      true,
    );
    expect(logs.some((e) => e.msg === "comment created/updated" && e.action === "reopened")).toBe(
      true,
    );

    await app.close();
  });

  it("requeues duplicate failed, dead, or cancelled jobs and emits worker execution logs", async () => {
    const repoDir = await makeTempDir("pb-requeue-worker-");
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "test@perfbisect.local");
    await git(repoDir, "config", "user.name", "PerfBisect Test");
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      "run: node bench.js\nsamples: 12\nwarmup: 2\nthreshold_pct: 5\nalpha: 0.01\nfail_on_regression: true\n",
      "utf8",
    );
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "base");
    const c1 = await git(repoDir, "rev-parse", "HEAD");

    await writeFile(path.join(repoDir, "work.txt"), "slower", "utf8");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "head");
    const c2 = await git(repoDir, "rev-parse", "HEAD");

    const capture = createLogCapture();
    const queue = new InMemoryJobQueue();
    const githubClient = new FakeGitHubClient();
    const installToken = "ghs_WORKER_SECRET_TOKEN_999";
    githubClient.tokensByInstall.set("99001", installToken);

    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: new GitService(),
      mirrorRoot: os.tmpdir(),
      runnerType: "fake",
      logger: capture.logger,
      resolveMergeBase: async () => {
        await Promise.resolve();
        return c1;
      },
    });

    const openedBody = makePrWebhookBody({
      action: "opened",
      prNumber: 44,
      baseSha: c1,
      headSha: c2,
    });
    const resOpen = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(openedBody, secret),
        "x-github-delivery": "deliv-requeue-open",
        "x-github-event": "pull_request",
      },
      payload: openedBody,
    });
    expect(resOpen.statusCode).toBe(202);
    expect(queue.jobs).toHaveLength(1);

    // 1. While job is running, a duplicate webhook does NOT create an orphaned queued check run
    await queue.claimNext("w1");
    const checksBeforeRunningDup = githubClient.checkRuns.size;
    const dupWhileRunning = makePrWebhookBody({
      action: "synchronize",
      prNumber: 44,
      baseSha: c1,
      headSha: c2,
    });
    const resRunning = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(dupWhileRunning, secret),
        "x-github-delivery": "deliv-requeue-running",
        "x-github-event": "pull_request",
      },
      payload: dupWhileRunning,
    });
    expect(resRunning.statusCode).toBe(200);
    expect(resRunning.json()).toMatchObject({
      status: "deduplicated",
      reason: "job_already_running",
      jobId: "1",
    });
    expect(githubClient.checkRuns.size).toBe(checksBeforeRunningDup);

    // 2. Fail until dead, then reopen -> requeued
    await queue.fail("1", "w1", "transient failure");
    const firstJob = queue.jobs[0];
    expect(firstJob).toBeDefined();
    if (firstJob !== undefined) {
      firstJob.status = "dead";
      firstJob.attempts = 3;
      firstJob.payload.repoPath = repoDir;
    }

    const reopenedBody = makePrWebhookBody({
      action: "reopened",
      prNumber: 44,
      baseSha: c1,
      headSha: c2,
    });
    const resReopen = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(reopenedBody, secret),
        "x-github-delivery": "deliv-requeue-reopen",
        "x-github-event": "pull_request",
      },
      payload: reopenedBody,
    });
    expect(resReopen.statusCode).toBe(202);
    expect(resReopen.json()).toMatchObject({
      status: "enqueued",
      reason: "requeued_dead_job",
      jobId: "1",
    });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]?.status).toBe("queued");
    expect(queue.jobs[0]?.attempts).toBe(0);

    // Cancel and reopen again -> cancelled job is also requeued
    if (firstJob !== undefined) {
      firstJob.status = "cancelled";
      firstJob.payload.repoPath = repoDir;
      delete firstJob.payload.repoUrl;
    }
    const resReopenCancelled = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(reopenedBody, secret),
        "x-github-delivery": "deliv-requeue-cancelled",
        "x-github-event": "pull_request",
      },
      payload: reopenedBody,
    });
    expect(resReopenCancelled.statusCode).toBe(202);
    expect(resReopenCancelled.json()).toMatchObject({
      status: "enqueued",
      reason: "requeued_cancelled_job",
      jobId: "1",
    });
    expect(queue.jobs[0]?.status).toBe("queued");

    // Ensure repoUrl is omitted so worker uses local temp repoDir cleanly
    if (firstJob !== undefined) {
      firstJob.payload.repoPath = repoDir;
      delete firstJob.payload.repoUrl;
    }

    const runner = new FakeRunner({
      multipliersByCommit: { [c1]: 1.0, [c2]: 1.25 },
    });
    const worker = new JobWorker({
      queue,
      gitService: new GitService(),
      runnerFactory: () => runner,
      workerId: "gh-worker-log",
      githubClient,
      logger: capture.logger,
    });

    const processed = await worker.runOnce();
    expect(processed).toBe(true);
    expect(queue.jobs[0]?.status).toBe("completed");

    const logs = capture.entries();
    expect(logs.some((e) => e.msg === "duplicate job 1 status running")).toBe(true);
    expect(logs.some((e) => e.msg === "duplicate job 1 status dead")).toBe(true);
    expect(logs.some((e) => e.msg === "duplicate job 1 status cancelled")).toBe(true);
    expect(logs.some((e) => e.msg === "worker started job 1")).toBe(true);
    expect(logs.some((e) => e.msg === "worker finished job 1 verdict regression")).toBe(true);
    expect(logs.filter((e) => e.msg === "check run created/updated").length).toBeGreaterThanOrEqual(
      2,
    );
    expect(logs.some((e) => e.msg === "comment created/updated")).toBe(true);

    expect(capture.rawText()).not.toContain(installToken);
    expect(capture.rawText()).not.toContain(secret);

    await app.close();
  });
});

describe("Transient failure classification, worker retries, and redelivery safety", () => {
  const secret = "transient-hardening-secret-1234";

  it("classifies DNS, socket, git network, and GitHub 5xx/429 errors as transient and others as permanent", () => {
    expect(
      classifyFailure(
        new Error(
          "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
        ),
      ).transient,
    ).toBe(true);
    expect(
      classifyFailure(Object.assign(new Error("socket reset"), { code: "ECONNRESET" })).transient,
    ).toBe(true);
    expect(
      classifyFailure(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })).transient,
    ).toBe(true);
    expect(
      classifyFailure(Object.assign(new Error("dns retry"), { code: "EAI_AGAIN" })).transient,
    ).toBe(true);
    expect(
      classifyFailure(Object.assign(new Error("rate limited"), { status: 429 })).transient,
    ).toBe(true);
    expect(
      classifyFailure(Object.assign(new Error("bad gateway"), { status: 502 })).transient,
    ).toBe(true);

    expect(classifyFailure(Object.assign(new Error("not found"), { status: 404 })).transient).toBe(
      false,
    );
    expect(classifyFailure(new Error("unknown revision 'missing-sha'")).transient).toBe(false);
    expect(classifyFailure(new Error("invalid perfbisect.yml: missing run field")).transient).toBe(
      false,
    );
  });

  it("retries transient fetch errors with backoff then succeeds, exhausts retries with neutral check, and does not retry permanent errors", async () => {
    const repoDir = await makeTempDir("pb-transient-worker-");
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "test@perfbisect.local");
    await git(repoDir, "config", "user.name", "PerfBisect Test");
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      "run: node bench.js\nsamples: 12\nwarmup: 1\nthreshold_pct: 5\nalpha: 0.01\nfail_on_regression: true\n",
      "utf8",
    );
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "base");
    const c1 = await git(repoDir, "rev-parse", "HEAD");
    await writeFile(path.join(repoDir, "step.txt"), "slower", "utf8");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "head");
    const c2 = await git(repoDir, "rev-parse", "HEAD");

    const realGit = new GitService();

    // 1. Retry then success (fails twice with DNS error, succeeds on 3rd attempt)
    let fetchCallsRetry = 0;
    const retryGit = {
      cloneOrFetch: async () => {
        await Promise.resolve();
        fetchCallsRetry++;
        if (fetchCallsRetry <= 2) {
          throw new Error(
            "git command failed: fatal: unable to access 'https://github.com/acme/demo-repo.git/': Could not resolve host: github.com",
          );
        }
      },
      mergeBase: async (_dir: string, base: string) => {
        await Promise.resolve();
        return base;
      },
      readFileAtCommit: realGit.readFileAtCommit.bind(realGit),
      getCommitMetadata: realGit.getCommitMetadata.bind(realGit),
      resolveRef: realGit.resolveRef.bind(realGit),
      linearizeFirstParent: realGit.linearizeFirstParent.bind(realGit),
      createWorktree: realGit.createWorktree.bind(realGit),
      withWorktree: realGit.withWorktree.bind(realGit),
    } as unknown as GitService;

    const retryQueue = new InMemoryJobQueue();
    const retryGh = new FakeGitHubClient();
    const { job: retryJob } = await retryQueue.enqueue({
      repoFullName: "acme/demo-repo",
      installationId: "55",
      prNumber: 8,
      baseSha: c1,
      headSha: c2,
      maxAttempts: 3,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        repoUrl: "https://github.com/acme/demo-repo.git",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "55",
        pullNumber: 8,
        baseSha: c1,
        headSha: c2,
        targetBranchSha: c1,
        resolveMergeBase: true,
        runnerType: "fake",
      },
    });

    const retryWorker = new JobWorker({
      queue: retryQueue,
      gitService: retryGit,
      runnerFactory: () => new FakeRunner({ multipliersByCommit: { [c1]: 1.0, [c2]: 1.25 } }),
      workerId: "worker-retry",
      githubClient: retryGh,
      retryBaseBackoffMs: 100,
      retryMaxBackoffMs: 5000,
      retryJitterRatio: 0.25,
    });

    expect(await retryWorker.runOnce()).toBe(true);
    expect(retryJob.status).toBe("failed");
    expect(retryJob.attempts).toBe(1);
    expect(retryJob.available_at.getTime()).toBeGreaterThan(Date.now() - 10);
    // Must not post a premature failure/neutral check run while retries remain
    expect(retryGh.checkRuns.size).toBe(0);

    expect(await retryWorker.runOnce()).toBe(true);
    expect(retryJob.status).toBe("failed");
    expect(retryJob.attempts).toBe(2);
    expect(retryGh.checkRuns.size).toBe(0);

    expect(await retryWorker.runOnce()).toBe(true);
    expect(retryJob.status).toBe("completed");
    expect(retryJob.attempts).toBe(3);
    expect(fetchCallsRetry).toBe(3);
    expect(retryGh.checkRuns.size).toBe(1);
    const completedCheck = Array.from(retryGh.checkRuns.values())[0];
    expect(completedCheck?.history.at(-1)?.status).toBe("completed");
    expect(completedCheck?.history.at(-1)?.conclusion).toBe("failure");

    // 2. Retries exhausted posts neutral check explaining repo fetch failed & how to retrigger (never no_regression/success)
    const exhaustedGit = {
      cloneOrFetch: async () => {
        await Promise.resolve();
        throw Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
      },
    } as unknown as GitService;

    const exhaustedQueue = new InMemoryJobQueue();
    const exhaustedGh = new FakeGitHubClient();
    const { job: exhaustedJob } = await exhaustedQueue.enqueue({
      repoFullName: "acme/demo-repo",
      installationId: "55",
      prNumber: 9,
      baseSha: c1,
      headSha: c2,
      maxAttempts: 2,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        repoUrl: "https://github.com/acme/demo-repo.git",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "55",
        pullNumber: 9,
        baseSha: c1,
        headSha: c2,
        runnerType: "fake",
      },
    });

    const exhaustedWorker = new JobWorker({
      queue: exhaustedQueue,
      gitService: exhaustedGit,
      runnerFactory: () => new FakeRunner(),
      workerId: "worker-exhausted",
      githubClient: exhaustedGh,
      retryBaseBackoffMs: 1,
      retryMaxBackoffMs: 10,
    });

    await exhaustedWorker.runOnce();
    expect(exhaustedJob.status).toBe("failed");
    expect(exhaustedGh.checkRuns.size).toBe(0);

    await exhaustedWorker.runOnce();
    expect(exhaustedJob.status).toBe("dead");
    expect(exhaustedJob.attempts).toBe(2);
    expect(exhaustedGh.checkRuns.size).toBe(1);
    const exhaustedCheck = Array.from(exhaustedGh.checkRuns.values())[0];
    const exhaustedLast = exhaustedCheck?.history.at(-1);
    expect(exhaustedLast?.status).toBe("completed");
    expect(exhaustedLast?.conclusion).toBe("neutral");
    expect(exhaustedLast?.conclusion).not.toBe("success");
    expect(exhaustedLast?.output?.title).toContain("Repository fetch failed");
    expect(exhaustedLast?.output?.summary).toContain("close and reopen");

    // 3. Permanent error does not retry (immediately moves to dead on attempt 1)
    let permanentCalls = 0;
    const permanentGit = {
      cloneOrFetch: async () => {
        await Promise.resolve();
        permanentCalls++;
        throw new Error("fatal: unknown revision '0000000000000'");
      },
    } as unknown as GitService;

    const permQueue = new InMemoryJobQueue();
    const permGh = new FakeGitHubClient();
    const { job: permJob } = await permQueue.enqueue({
      repoFullName: "acme/demo-repo",
      installationId: "55",
      prNumber: 10,
      baseSha: c1,
      headSha: c2,
      maxAttempts: 3,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        repoUrl: "https://github.com/acme/demo-repo.git",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "55",
        pullNumber: 10,
        baseSha: c1,
        headSha: c2,
        runnerType: "fake",
      },
    });

    const permWorker = new JobWorker({
      queue: permQueue,
      gitService: permanentGit,
      runnerFactory: () => new FakeRunner(),
      workerId: "worker-perm",
      githubClient: permGh,
    });

    await permWorker.runOnce();
    expect(permJob.status).toBe("dead");
    expect(permJob.attempts).toBe(1);
    expect(permanentCalls).toBe(1);
    expect(permGh.checkRuns.size).toBe(1);
    expect(Array.from(permGh.checkRuns.values())[0]?.history.at(-1)?.conclusion).toBe("neutral");
  });

  it("defers delivery recording until enqueue succeeds, never runs git in webhook, and allows redelivery after a failed attempt", async () => {
    const queue = new InMemoryJobQueue();
    const originalEnqueue = queue.enqueue.bind(queue);
    let failOnce = true;
    queue.enqueue = async (input) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
      }
      return await originalEnqueue(input);
    };

    const cloneOrFetchSpy = vi.fn(async () => {
      await Promise.resolve();
    });
    const mergeBaseSpy = vi.fn(async () => {
      await Promise.resolve();
      return "unused";
    });
    const spyGit = {
      cloneOrFetch: cloneOrFetchSpy,
      mergeBase: mergeBaseSpy,
    } as unknown as GitService;

    const githubClient = new FakeGitHubClient();
    const app = buildWebhookServer({
      webhookSecret: secret,
      deliveryStore: new InMemoryDeliveryStore(),
      queue,
      githubClient,
      gitService: spyGit,
      mirrorRoot: os.tmpdir(),
    });

    const body = makePrWebhookBody({ action: "opened", prNumber: 55 });
    const headers = {
      "content-type": "application/json",
      "x-hub-signature-256": signBody(body, secret),
      "x-github-delivery": "deliv-transient-fail-1",
      "x-github-event": "pull_request",
    };

    // Attempt 1 fails while enqueueing -> returns 503 and does NOT record delivery ID
    const res1 = await app.inject({ method: "POST", url: "/webhook", headers, payload: body });
    expect(res1.statusCode).toBe(503);
    expect(queue.jobs).toHaveLength(0);

    // Attempt 2 with the SAME X-GitHub-Delivery succeeds -> 202 Accepted, no git/network in webhook
    const res2 = await app.inject({ method: "POST", url: "/webhook", headers, payload: body });
    expect(res2.statusCode).toBe(202);
    expect(res2.json()).toMatchObject({ status: "enqueued", jobId: "1" });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]?.payload.resolveMergeBase).toBe(true);
    expect(cloneOrFetchSpy).not.toHaveBeenCalled();
    expect(mergeBaseSpy).not.toHaveBeenCalled();
    expect(githubClient.checkRuns.size).toBe(0);

    // Attempt 3 with the SAME delivery ID is now ignored as a duplicate
    const res3 = await app.inject({ method: "POST", url: "/webhook", headers, payload: body });
    expect(res3.statusCode).toBe(200);
    expect(res3.json()).toEqual({ status: "ignored", reason: "duplicate_delivery" });
    expect(queue.jobs).toHaveLength(1);

    await app.close();
  });
});
