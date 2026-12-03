import type { Kysely } from "kysely";
import { describe, expect, it, vi } from "vitest";
import type { Database, JobRow } from "../src/db/schema.js";
import type { GitService } from "../src/git/git-service.js";
import type { JobQueue } from "../src/queue/pg-queue.js";
import {
  InvalidQueueTransitionError,
  QueueValidationError,
  assertValidTransition,
  buildJobIdempotencyKey,
  canTransition,
  computeBackoffMs,
  decideFailureOutcome,
} from "../src/queue/queue-state.js";
import { JobWorker } from "../src/queue/worker.js";
import { FakeRunner } from "../src/runner/fake-runner.js";

describe("queue state machine", () => {
  it("enforces valid job status transitions", () => {
    expect(canTransition("queued", "running")).toBe(true);
    expect(canTransition("failed", "running")).toBe(true);
    expect(canTransition("running", "completed")).toBe(true);
    expect(canTransition("running", "failed")).toBe(true);
    expect(canTransition("running", "dead")).toBe(true);
    expect(canTransition("running", "queued")).toBe(true);

    expect(canTransition("completed", "running")).toBe(false);
    expect(canTransition("dead", "queued")).toBe(false);
    expect(canTransition("cancelled", "running")).toBe(false);

    expect(() => {
      assertValidTransition("completed", "failed");
    }).toThrowError(InvalidQueueTransitionError);
  });

  it("builds deterministic idempotency keys per (repo, base_sha, head_sha, benchmark)", () => {
    expect(
      buildJobIdempotencyKey({
        repo: "acme/app",
        baseSha: "aaa1111",
        headSha: "bbb2222",
      }),
    ).toBe("acme/app:aaa1111:bbb2222:all");

    expect(
      buildJobIdempotencyKey({
        repo: "acme/app",
        baseSha: "aaa1111",
        headSha: "bbb2222",
        benchmark: "parse_json",
      }),
    ).toBe("acme/app:aaa1111:bbb2222:parse_json");

    expect(() =>
      buildJobIdempotencyKey({ repo: "", baseSha: "aaa1111", headSha: "bbb2222" }),
    ).toThrowError(QueueValidationError);
  });

  it("computes capped exponential backoff with optional jitter", () => {
    expect(computeBackoffMs(1, { baseBackoffMs: 1000, maxBackoffMs: 10_000 })).toBe(1000);
    expect(computeBackoffMs(2, { baseBackoffMs: 1000, maxBackoffMs: 10_000 })).toBe(2000);
    expect(computeBackoffMs(3, { baseBackoffMs: 1000, maxBackoffMs: 10_000 })).toBe(4000);
    expect(computeBackoffMs(5, { baseBackoffMs: 1000, maxBackoffMs: 10_000 })).toBe(10_000);

    const low = computeBackoffMs(2, {
      baseBackoffMs: 1000,
      maxBackoffMs: 10_000,
      jitterRatio: 0.2,
      randomSample: 0,
    });
    const high = computeBackoffMs(2, {
      baseBackoffMs: 1000,
      maxBackoffMs: 10_000,
      jitterRatio: 0.2,
      randomSample: 1,
    });
    expect(low).toBe(1600);
    expect(high).toBe(2400);
  });

  it("retries below maxAttempts and dead-letters at maxAttempts", () => {
    const now = new Date("2026-12-02T00:00:00.000Z");

    const retry1 = decideFailureOutcome({
      attempts: 1,
      maxAttempts: 3,
      now,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
    });
    expect(retry1.nextStatus).toBe("failed");
    expect(retry1.backoffMs).toBe(1000);
    expect(retry1.nextAvailableAt.toISOString()).toBe("2026-12-02T00:00:01.000Z");

    const retry2 = decideFailureOutcome({
      attempts: 2,
      maxAttempts: 3,
      now,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
    });
    expect(retry2.nextStatus).toBe("failed");
    expect(retry2.backoffMs).toBe(2000);

    const dead = decideFailureOutcome({
      attempts: 3,
      maxAttempts: 3,
      now,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
    });
    expect(dead.nextStatus).toBe("dead");
    expect(dead.backoffMs).toBe(0);
  });
});

describe("JobWorker graceful shutdown", () => {
  it("releases an in-flight job when drainTimeoutMs expires on stop()", async () => {
    const fakeJob: JobRow = {
      id: "42",
      idempotency_key: "acme/repo:a:b:all",
      job_type: "compare",
      repository_id: null,
      installation_id: null,
      pr_number: null,
      check_run_id: null,
      base_sha: "aaaaaaa",
      head_sha: "bbbbbbb",
      benchmark_scope: "all",
      payload: {
        repoPath: "/nonexistent",
        repoFullName: "acme/repo",
        baseSha: "aaaaaaa",
        headSha: "bbbbbbb",
        runnerType: "fake",
      },
      status: "running",
      attempts: 1,
      max_attempts: 3,
      available_at: new Date(),
      lease_owner: "worker-1",
      lease_expires_at: new Date(Date.now() + 60_000),
      heartbeat_at: new Date(),
      last_error: null,
      started_at: new Date(),
      completed_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const releaseSpy = vi.fn().mockResolvedValue(fakeJob);
    const mockQueue: JobQueue = {
      enqueue: vi.fn(),
      findByIdempotencyKey: vi.fn().mockResolvedValue(null),
      requeue: vi.fn().mockResolvedValue(null),
      claimNext: vi.fn().mockResolvedValue(fakeJob),
      heartbeat: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(fakeJob),
      fail: vi.fn().mockResolvedValue(fakeJob),
      release: releaseSpy,
      recoverExpiredLeases: vi.fn().mockResolvedValue([]),
      cancelPendingForPr: vi.fn().mockResolvedValue(0),
      getById: vi.fn().mockResolvedValue(fakeJob),
    };

    // Simulate slow git resolveRef so job stays active past drainTimeoutMs.
    const slowGitService = {
      resolveRef: () => new Promise<string>(() => undefined),
    } as unknown as GitService;

    const worker = new JobWorker({
      queue: mockQueue,
      db: {} as unknown as Kysely<Database>,
      gitService: slowGitService,
      runnerFactory: () => new FakeRunner(),
      workerId: "worker-1",
      drainTimeoutMs: 25,
      heartbeatIntervalMs: 5_000,
    });

    const runPromise = worker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await worker.stop();

    expect(releaseSpy).toHaveBeenCalledWith("42", "worker-1");
    void runPromise;
  });
});
