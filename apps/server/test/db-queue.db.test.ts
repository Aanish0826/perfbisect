import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgApiReadStore, type Visibility } from "../src/api/store.js";
import { createDbConnection, type DbConnection } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import {
  getLatestBisectRunForCommits,
  getMemoizedBisectProbe,
  upsertRepositoryAndPullRequest,
} from "../src/db/repository.js";
import {
  assertCurrentDatabaseIsTest,
  prepareTestDatabase,
  resolveTestDatabaseUrls,
  truncateTestTables,
} from "../src/db/test-database.js";
import { GitService } from "../src/git/git-service.js";
import { runBisectPipeline } from "../src/pipeline/bisect-pipeline.js";
import { PgJobQueue } from "../src/queue/pg-queue.js";
import { JobWorker } from "../src/queue/worker.js";
import { FakeRunner } from "../src/runner/fake-runner.js";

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

describe("Postgres database & job queue integration tests (requires DATABASE_URL)", () => {
  let conn: DbConnection;
  let queue: PgJobQueue;

  beforeAll(async () => {
    const resolved = resolveTestDatabaseUrls({
      databaseUrl: process.env["DATABASE_URL"],
      testDatabaseUrl: process.env["TEST_DATABASE_URL"],
    });
    if (process.env["PERFBISECT_DB_SETUP_DONE"] !== resolved.testDatabaseUrl) {
      await prepareTestDatabase(process.env);
    }
    conn = createDbConnection(resolved.testDatabaseUrl, 20);
    await assertCurrentDatabaseIsTest(conn.pool);
    queue = new PgJobQueue(conn.pool);
  });

  beforeEach(async () => {
    await truncateTestTables(conn.pool);
  });

  afterAll(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
    await conn.close();
  });

  it("applies migrations idempotently when run multiple times", async () => {
    const secondRun = await runMigrations(conn.pool);
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toContain("001_initial.sql");
  });

  it("enqueues jobs idempotently per (repo, base_sha, head_sha, benchmark)", async () => {
    const first = await queue.enqueue({
      repoFullName: "acme/app",
      baseSha: "1111111",
      headSha: "2222222",
      payload: {
        repoPath: "/tmp/repo",
        repoFullName: "acme/app",
        baseSha: "1111111",
        headSha: "2222222",
      },
    });
    const duplicate = await queue.enqueue({
      repoFullName: "acme/app",
      baseSha: "1111111",
      headSha: "2222222",
      payload: {
        repoPath: "/tmp/repo",
        repoFullName: "acme/app",
        baseSha: "1111111",
        headSha: "2222222",
      },
    });
    const distinctBench = await queue.enqueue({
      repoFullName: "acme/app",
      baseSha: "1111111",
      headSha: "2222222",
      benchmarkScope: "parse_json",
      payload: {
        repoPath: "/tmp/repo",
        repoFullName: "acme/app",
        baseSha: "1111111",
        headSha: "2222222",
      },
    });

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(duplicate.job.id).toBe(first.job.id);
    expect(distinctBench.created).toBe(true);
    expect(distinctBench.job.id).not.toBe(first.job.id);

    const countRes = await conn.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs",
    );
    expect(countRes.rows[0]?.count).toBe("2");
  });

  it("never lets 10 concurrent workers claim the same job across 100 queued jobs", async () => {
    for (let i = 0; i < 100; i++) {
      await queue.enqueue({
        repoFullName: "acme/loadtest",
        baseSha: `base${String(i).padStart(4, "0")}`,
        headSha: `head${String(i).padStart(4, "0")}`,
        payload: {
          repoPath: "/tmp/repo",
          repoFullName: "acme/loadtest",
          baseSha: `base${String(i).padStart(4, "0")}`,
          headSha: `head${String(i).padStart(4, "0")}`,
        },
      });
    }

    const claimedPairs: Array<{ jobId: string; workerId: string }> = [];

    const workers = Array.from({ length: 10 }, (_, idx) => {
      const workerId = `worker-${idx}`;
      return (async () => {
        for (;;) {
          const job = await queue.claimNext(workerId, { leaseDurationMs: 30_000 });
          if (job === null) {
            break;
          }
          claimedPairs.push({ jobId: job.id, workerId });
          await queue.complete(job.id, workerId);
        }
      })();
    });

    await Promise.all(workers);

    expect(claimedPairs).toHaveLength(100);
    const uniqueIds = new Set(claimedPairs.map((c) => c.jobId));
    expect(uniqueIds.size).toBe(100);

    const completedRes = await conn.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE status = 'completed'",
    );
    expect(completedRes.rows[0]?.count).toBe("100");
  });

  it("recovers expired leases after a simulated worker crash", async () => {
    const { job } = await queue.enqueue({
      repoFullName: "acme/crash",
      baseSha: "aaaaaaa",
      headSha: "bbbbbbb",
      maxAttempts: 3,
      payload: {
        repoPath: "/tmp/repo",
        repoFullName: "acme/crash",
        baseSha: "aaaaaaa",
        headSha: "bbbbbbb",
      },
    });

    const claimed1 = await queue.claimNext("worker-crashed", { leaseDurationMs: 50 });
    expect(claimed1?.id).toBe(job.id);
    expect(claimed1?.status).toBe("running");

    // Simulate crash: wait past 50ms lease expiry without heartbeating.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const recovered = await queue.recoverExpiredLeases();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("failed");
    expect(recovered[0]?.lease_owner).toBeNull();

    const claimed2 = await queue.claimNext("worker-healthy", { leaseDurationMs: 10_000 });
    expect(claimed2?.id).toBe(job.id);
    expect(claimed2?.attempts).toBe(2);

    const completed = await queue.complete(job.id, "worker-healthy");
    expect(completed?.status).toBe("completed");
  });

  it("retries with backoff and moves to dead-letter state after maxAttempts", async () => {
    const { job } = await queue.enqueue({
      repoFullName: "acme/retry",
      baseSha: "ccccccc",
      headSha: "ddddddd",
      maxAttempts: 3,
      payload: {
        repoPath: "/tmp/repo",
        repoFullName: "acme/retry",
        baseSha: "ccccccc",
        headSha: "ddddddd",
      },
    });

    // Attempt 1 -> failed with backoff
    const c1 = await queue.claimNext("w1");
    expect(c1?.attempts).toBe(1);
    const f1 = await queue.fail(job.id, "w1", "transient error 1", {
      baseBackoffMs: 25,
      maxBackoffMs: 100,
    });
    expect(f1?.status).toBe("failed");

    // Not claimable before backoff expires; wait past 25ms
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Attempt 2 -> failed
    const c2 = await queue.claimNext("w2");
    expect(c2?.attempts).toBe(2);
    const f2 = await queue.fail(job.id, "w2", "transient error 2", {
      baseBackoffMs: 25,
      maxBackoffMs: 100,
    });
    expect(f2?.status).toBe("failed");

    await new Promise((resolve) => setTimeout(resolve, 80));

    // Attempt 3 -> dead-lettered
    const c3 = await queue.claimNext("w3");
    expect(c3?.attempts).toBe(3);
    const f3 = await queue.fail(job.id, "w3", "fatal error 3", {
      baseBackoffMs: 25,
      maxBackoffMs: 100,
    });
    expect(f3?.status).toBe("dead");
    expect(f3?.last_error).toBe("fatal error 3");

    // Dead job is never claimed again
    expect(await queue.claimNext("w4")).toBeNull();
  });

  it("runs a queued compare job end-to-end via JobWorker and persists runs, samples, and verdicts", async () => {
    const repoDir = await makeTempDir("pb-db-worker-repo-");
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "test@perfbisect.local");
    await git(repoDir, "config", "user.name", "PerfBisect Test");
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      "run: node bench.js\nsamples: 12\nwarmup: 2\nthreshold_pct: 5\nalpha: 0.01\n",
      "utf8",
    );
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "base");
    const baseSha = await git(repoDir, "rev-parse", "HEAD");

    await writeFile(path.join(repoDir, "change.txt"), "slow", "utf8");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "head");
    const headSha = await git(repoDir, "rev-parse", "HEAD");

    const { job } = await queue.enqueue({
      repoFullName: "acme/worker-e2e",
      baseSha,
      headSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/worker-e2e",
        baseSha,
        headSha,
        runnerType: "fake",
      },
    });

    const worker = new JobWorker({
      queue,
      db: conn.db,
      gitService: new GitService(),
      runnerFactory: () =>
        new FakeRunner({
          multipliersByCommit: { [baseSha]: 1.0, [headSha]: 1.25 },
        }),
      workerId: "worker-e2e",
    });

    const processed = await worker.runOnce();
    expect(processed).toBe(true);

    const updatedJob = await queue.getById(job.id);
    expect(updatedJob?.status).toBe("completed");

    const comparisons = await conn.db.selectFrom("comparisons").selectAll().execute();
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]?.verdict).toBe("regression");
    expect(comparisons[0]?.benchmark_name).toBe("parse_json");

    const sampleRows = await conn.db.selectFrom("benchmark_samples").selectAll().execute();
    expect(sampleRows).toHaveLength(2);
    expect(sampleRows[0]?.samples).toHaveLength(12);
    expect(sampleRows[1]?.samples).toHaveLength(12);
  });

  it("enqueues bisect after multi-commit compare regression, persists results, and memoizes probes in Postgres", async () => {
    const repoDir = await makeTempDir("pb-db-bisect-");
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "test@perfbisect.local");
    await git(repoDir, "config", "user.name", "PerfBisect Test");
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      "run: node bench.js\nsamples: 12\nwarmup: 0\nthreshold_pct: 5\nalpha: 0.01\nfail_on_regression: true\n",
      "utf8",
    );
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "base");
    const baseSha = await git(repoDir, "rev-parse", "HEAD");

    const prCommits: string[] = [];
    for (let i = 1; i <= 4; i++) {
      await git(repoDir, "commit", "--allow-empty", "-m", `step ${i}`);
      prCommits.push(await git(repoDir, "rev-parse", "HEAD"));
    }
    const headSha = prCommits[3] ?? baseSha;
    const culpritSha = prCommits[2] ?? baseSha;

    // Seed repository and PR rows the same way webhook processing does in production.
    const { repositoryId, pullRequestId } = await upsertRepositoryAndPullRequest(conn.db, {
      githubRepoId: "9001",
      owner: "acme",
      name: "bisect-db-e2e",
      fullName: "acme/bisect-db-e2e",
      installationId: "42",
      defaultBranch: "main",
      prNumber: 9,
      baseBranch: "main",
      headBranch: "feat/multi-commit-regression",
      baseSha,
      headSha,
      isFork: false,
      state: "open",
    });

    const { job: compareJob } = await queue.enqueue({
      repoFullName: "acme/bisect-db-e2e",
      repositoryId,
      installationId: "42",
      prNumber: 9,
      baseSha,
      headSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/bisect-db-e2e",
        githubRepoId: "9001",
        owner: "acme",
        repoName: "bisect-db-e2e",
        installationId: "42",
        pullRequestId,
        baseSha,
        headSha,
        pullNumber: 9,
        runnerType: "fake",
      },
    });

    const multipliers: Record<string, number> = { [baseSha]: 1.0 };
    prCommits.forEach((sha, idx) => {
      multipliers[sha] = idx >= 2 ? 1.3 : 1.0;
    });

    const worker = new JobWorker({
      queue,
      db: conn.db,
      gitService: new GitService(),
      runnerFactory: () => new FakeRunner({ multipliersByCommit: multipliers }),
      workerId: "worker-db-bisect",
    });

    // 1. Compare runs and automatically enqueues a bisect job
    expect(await worker.runOnce()).toBe(true);
    expect((await queue.getById(compareJob.id))?.status).toBe("completed");

    const queuedBisect = await queue.findByIdempotencyKey({
      repoFullName: "acme/bisect-db-e2e",
      baseSha,
      headSha,
      benchmarkScope: "bisect",
    });
    expect(queuedBisect?.job_type).toBe("bisect");
    expect(queuedBisect?.status).toBe("queued");

    // 2. Worker executes bisect job, writes bisect_runs, bisect_run_probes, and bisect_probes
    expect(await worker.runOnce()).toBe(true);
    if (queuedBisect === null) return;
    expect((await queue.getById(queuedBisect.id))?.status).toBe("completed");

    const repoRow = await conn.db
      .selectFrom("repositories")
      .select("id")
      .where("full_name", "=", "acme/bisect-db-e2e")
      .executeTakeFirstOrThrow();

    const storedRun = await getLatestBisectRunForCommits(conn.db, {
      repositoryId: repoRow.id,
      baseSha,
      headSha,
    });
    expect(storedRun?.run.status).toBe("culprit_found");
    expect(storedRun?.run.culprit_sha).toBe(culpritSha);
    expect((storedRun?.probes.length ?? 0) > 0).toBe(true);

    const cachedProbe = await getMemoizedBisectProbe(conn.db, {
      repositoryId: repoRow.id,
      baseSha,
      candidateSha: culpritSha,
    });
    expect(cachedProbe?.verdict).toBe("regression");

    // 3. Re-running bisect against Postgres reuses memoized probes with zero runner executions
    const recheckRunner = new FakeRunner({ multipliersByCommit: multipliers });
    const recheck = await runBisectPipeline({
      repoPath: repoDir,
      repoFullName: "acme/bisect-db-e2e",
      goodSha: baseSha,
      badSha: headSha,
      gitService: new GitService(),
      runner: recheckRunner,
      db: conn.db,
      repositoryId: repoRow.id,
      maxExtraRounds: 0,
    });
    expect(recheck.status).toBe("culprit_found");
    expect(recheck.culprit?.sha).toBe(culpritSha);
    expect(recheck.probesUsed).toBe(0);
    expect(recheck.cachedProbeHits).toBeGreaterThan(0);
    expect(recheckRunner.calls).toHaveLength(0);

    // 4. Read-only dashboard store reads comparison, samples, history, and bisect rows
    //    under an authorized viewer context (or explicit public demo allow-list).
    const readStore = new PgApiReadStore(conn.db);
    const anonEmpty: Visibility = { kind: "only", names: [] };
    const authorizedAll: Visibility = { kind: "all" };

    expect(await readStore.listRepositories(anonEmpty)).toEqual([]);
    expect(await readStore.listPullRequests("acme", "bisect-db-e2e", anonEmpty)).toBeNull();

    const overview = await readStore.listRepositories(authorizedAll);
    expect(overview).toHaveLength(1);
    expect(overview[0]?.fullName).toBe("acme/bisect-db-e2e");
    expect(overview[0]?.prCount).toBe(1);
    expect(overview[0]?.latestVerdict).toBe("regression");
    expect(overview[0]?.latestPrNumber).toBe(9);

    const pulls = await readStore.listPullRequests("acme", "bisect-db-e2e", authorizedAll);
    expect(pulls).toHaveLength(1);
    expect(pulls?.[0]?.prNumber).toBe(9);
    expect(pulls?.[0]?.bisectStatus).toBe("culprit_found");

    const detail = await readStore.getPullRequestDetail("acme", "bisect-db-e2e", 9, authorizedAll);
    expect(detail?.comparisons.length).toBeGreaterThan(0);
    expect(detail?.samples.length).toBeGreaterThan(0);
    expect(detail?.bisect?.culpritSha).toBe(culpritSha);
    expect((detail?.bisect?.probes.length ?? 0) > 0).toBe(true);

    const history = await readStore.getRepoHistory("acme", "bisect-db-e2e", authorizedAll);
    expect(history?.availableBenchmarks.length).toBeGreaterThan(0);
    expect((history?.points.length ?? 0) > 0).toBe(true);
  });

  it("PgApiReadStore hides non-public repositories from anonymous viewers and reveals them to authorized viewers", async () => {
    await upsertRepositoryAndPullRequest(conn.db, {
      githubRepoId: "9101",
      owner: "public",
      name: "demo-app",
      fullName: "public/demo-app",
      installationId: "10",
      defaultBranch: "main",
      prNumber: 1,
      baseBranch: "main",
      headBranch: "feat/demo",
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      isFork: false,
      state: "open",
    });

    await upsertRepositoryAndPullRequest(conn.db, {
      githubRepoId: "9102",
      owner: "private",
      name: "internal-app",
      fullName: "private/internal-app",
      installationId: "11",
      defaultBranch: "main",
      prNumber: 7,
      baseBranch: "main",
      headBranch: "feat/secret",
      baseSha: "3333333333333333333333333333333333333333",
      headSha: "4444444444444444444444444444444444444444",
      isFork: false,
      state: "open",
    });

    const readStore = new PgApiReadStore(conn.db);
    const anonEmpty: Visibility = { kind: "only", names: [] };
    const publicOnly: Visibility = { kind: "only", names: ["public/demo-app"] };
    const authorizedAll: Visibility = { kind: "all" };

    // Anonymous viewer with empty PUBLIC_DEMO_REPOS sees nothing.
    expect(await readStore.listRepositories(anonEmpty)).toEqual([]);
    expect(await readStore.listPullRequests("private", "internal-app", anonEmpty)).toBeNull();
    expect(await readStore.listPullRequests("public", "demo-app", anonEmpty)).toBeNull();

    // Anonymous viewer with PUBLIC_DEMO_REPOS=["public/demo-app"] sees only public/demo-app;
    // private/internal-app stays completely hidden across every read method.
    const anonOverview = await readStore.listRepositories(publicOnly);
    expect(anonOverview.map((r) => r.fullName)).toEqual(["public/demo-app"]);
    expect(await readStore.listPullRequests("private", "internal-app", publicOnly)).toBeNull();
    expect(
      await readStore.getPullRequestDetail("private", "internal-app", 7, publicOnly),
    ).toBeNull();
    expect(await readStore.getRepoHistory("private", "internal-app", publicOnly)).toBeNull();
    expect(await readStore.listPullRequests("public", "demo-app", publicOnly)).toHaveLength(1);

    // Authorized viewer ({ kind: "all" }) sees both repositories and their pull requests.
    const adminOverview = await readStore.listRepositories(authorizedAll);
    expect(adminOverview.map((r) => r.fullName).sort()).toEqual([
      "private/internal-app",
      "public/demo-app",
    ]);
    const privatePulls = await readStore.listPullRequests("private", "internal-app", authorizedAll);
    expect(privatePulls).toHaveLength(1);
    expect(privatePulls?.[0]?.prNumber).toBe(7);
    const privateDetail = await readStore.getPullRequestDetail(
      "private",
      "internal-app",
      7,
      authorizedAll,
    );
    expect(privateDetail?.repository.fullName).toBe("private/internal-app");
    expect(await readStore.getRepoHistory("private", "internal-app", authorizedAll)).not.toBeNull();
  });
});
