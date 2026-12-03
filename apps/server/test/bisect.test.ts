import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoizedBisectProbeRecord } from "../src/db/repository.js";
import type { JobRow } from "../src/db/schema.js";
import { GitService } from "../src/git/git-service.js";
import {
  PERFBISECT_COMMENT_MARKER,
  buildComparisonCommentBody,
  renderMedianSparkline,
} from "../src/github/comments.js";
import { FakeGitHubClient } from "../src/github/octokit-client.js";
import {
  type BisectProbeMemoStore,
  type BisectPipelineResult,
  computeDefaultProbeBudget,
  runBisectPipeline,
} from "../src/pipeline/bisect-pipeline.js";
import type {
  EnqueueJobInput,
  IdempotencyLookupInput,
  JobQueue,
  RequeueJobInput,
} from "../src/queue/pg-queue.js";
import { buildJobIdempotencyKey } from "../src/queue/queue-state.js";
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

async function createLinearRepo(
  commitCount: number,
  samples = 12,
): Promise<{
  repoDir: string;
  baseSha: string;
  commits: string[];
}> {
  const repoDir = await makeTempDir(`pb-bisect-${commitCount}-`);
  await git(repoDir, "init", "-b", "main");
  await git(repoDir, "config", "user.email", "bisect-test@perfbisect.local");
  await git(repoDir, "config", "user.name", "PerfBisect Tester");
  await writeFile(
    path.join(repoDir, "perfbisect.yml"),
    `run: node bench.js\nsamples: ${samples}\nwarmup: 0\nthreshold_pct: 5\nalpha: 0.01\nfail_on_regression: true\n`,
    "utf8",
  );
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-m", "chore: baseline");
  const baseSha = await git(repoDir, "rev-parse", "HEAD");

  const commits: string[] = [];
  for (let i = 0; i < commitCount; i++) {
    await git(repoDir, "commit", "--allow-empty", "-m", `commit ${i + 1}/${commitCount}`);
    commits.push(await git(repoDir, "rev-parse", "HEAD"));
  }

  return { repoDir, baseSha, commits };
}

class InMemoryBisectMemoStore implements BisectProbeMemoStore {
  public readonly entries = new Map<string, MemoizedBisectProbeRecord>();
  public getCalls = 0;
  public saveCalls = 0;

  public async get(
    baseSha: string,
    candidateSha: string,
  ): Promise<MemoizedBisectProbeRecord | null> {
    await Promise.resolve();
    this.getCalls++;
    return this.entries.get(`${baseSha}:${candidateSha}`) ?? null;
  }

  public async save(record: MemoizedBisectProbeRecord): Promise<void> {
    await Promise.resolve();
    this.saveCalls++;
    this.entries.set(`${record.baseSha}:${record.candidateSha}`, record);
  }
}

class InMemoryBiQueue implements JobQueue {
  private nextId = 1;
  public readonly jobs: JobRow[] = [];

  public async enqueue(input: EnqueueJobInput) {
    await Promise.resolve();
    const jobType = input.jobType ?? "compare";
    const benchmark = input.benchmarkScope ?? (jobType === "bisect" ? "bisect" : "all");
    const key = buildJobIdempotencyKey({
      repo: input.repoFullName,
      baseSha: input.baseSha,
      headSha: input.headSha,
      benchmark,
    });
    const existing = this.jobs.find((j) => j.idempotency_key === key);
    if (existing !== undefined) {
      return { job: existing, created: false };
    }
    const row: JobRow = {
      id: String(this.nextId++),
      idempotency_key: key,
      job_type: jobType,
      repository_id: input.repositoryId ?? null,
      installation_id: input.installationId ?? null,
      pr_number: input.prNumber ?? null,
      check_run_id: input.checkRunId ?? null,
      base_sha: input.baseSha,
      head_sha: input.headSha,
      benchmark_scope: benchmark,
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
    if (job === undefined) return null;
    job.status = "queued";
    job.attempts = 0;
    if (input.checkRunId !== undefined) job.check_run_id = input.checkRunId;
    if (input.payload !== undefined) job.payload = input.payload;
    return job;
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

  public async fail(jobId: string, workerId: string, err: string): Promise<JobRow | null> {
    await Promise.resolve();
    const job = this.jobs.find((j) => j.id === jobId && j.lease_owner === workerId);
    if (job === undefined) return null;
    job.status = job.attempts >= job.max_attempts ? "dead" : "failed";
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

  public async cancelPendingForPr(repositoryId: string, prNumber: number): Promise<number> {
    await Promise.resolve();
    let count = 0;
    for (const job of this.jobs) {
      if (
        job.repository_id === repositoryId &&
        job.pr_number === prNumber &&
        (job.status === "queued" || job.status === "failed")
      ) {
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
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Auto-bisect algorithm across lengths, positions, noise, non-monotonicity, and memoization", () => {
  it("isolates first, middle, and last culprits across lengths 1, 2, 3, and 8", async () => {
    const gitService = new GitService();
    const lengths = [1, 2, 3, 8] as const;

    for (const len of lengths) {
      const { repoDir, baseSha, commits } = await createLinearRepo(len);
      const badSha = commits[len - 1];
      expect(badSha).toBeDefined();
      if (badSha === undefined) continue;

      const positions = Array.from(new Set([0, Math.floor(len / 2), len - 1]));

      for (const culpritIndex of positions) {
        const multipliers: Record<string, number> = { [baseSha]: 1.0 };
        commits.forEach((sha, idx) => {
          multipliers[sha] = idx >= culpritIndex ? 1.3 : 1.0;
        });

        const runner = new FakeRunner({ multipliersByCommit: multipliers });
        const result = await runBisectPipeline({
          repoPath: repoDir,
          goodSha: baseSha,
          badSha,
          gitService,
          runner,
          maxExtraRounds: 0,
        });

        expect(result.status).toBe("culprit_found");
        expect(result.culprit?.sha).toBe(commits[culpritIndex]);
        expect(result.culprit?.commitIndex).toBe(culpritIndex);
        expect(result.probesUsed).toBeLessThanOrEqual(result.probeBudget);
      }
    }
  }, 45_000);

  it("isolates first, middle, and last culprits for 64 commits and caps ranges above MAX_BISECT_COMMITS", async () => {
    const gitService = new GitService();
    const { repoDir, baseSha, commits } = await createLinearRepo(64);
    const badSha = commits[63];
    expect(badSha).toBeDefined();
    if (badSha === undefined) return;

    for (const culpritIndex of [0, 32, 63]) {
      const multipliers: Record<string, number> = { [baseSha]: 1.0 };
      commits.forEach((sha, idx) => {
        multipliers[sha] = idx >= culpritIndex ? 1.3 : 1.0;
      });
      const runner = new FakeRunner({ multipliersByCommit: multipliers });
      const result = await runBisectPipeline({
        repoPath: repoDir,
        goodSha: baseSha,
        badSha,
        gitService,
        runner,
        maxCommits: 64,
        maxExtraRounds: 0,
      });

      expect(result.status).toBe("culprit_found");
      expect(result.culprit?.sha).toBe(commits[culpritIndex]);
      expect(result.probeBudget).toBe(computeDefaultProbeBudget(64));
      expect(result.probesUsed).toBeLessThanOrEqual(result.probeBudget);
    }

    // Capping to newest N commits when range exceeds maxCommits
    const capMultipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha, idx) => {
      capMultipliers[sha] = idx >= 60 ? 1.3 : 1.0;
    });
    const cappedResult = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: new FakeRunner({ multipliersByCommit: capMultipliers }),
      maxCommits: 8,
      maxExtraRounds: 0,
    });
    expect(cappedResult.truncatedToNewest).toBe(true);
    expect(cappedResult.totalCommitsInRange).toBe(64);
    expect(cappedResult.bisectedCommits).toHaveLength(8);
    expect(cappedResult.status).toBe("culprit_found");
    expect(cappedResult.culprit?.sha).toBe(commits[60]);
  }, 60_000);

  it("collects extra rounds on borderline/noisy probes and stays within probe budget", async () => {
    const gitService = new GitService();
    const { repoDir, baseSha, commits } = await createLinearRepo(8, 12);
    const badSha = commits[7];
    if (badSha === undefined) return;

    // Borderline slowdown (~6% with high noise) triggers adaptive extra rounds (BISECT_MAX_EXTRA_ROUNDS)
    const multipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha, idx) => {
      multipliers[sha] = idx >= 4 ? 1.06 : 1.0;
    });

    const noisyRunner = new FakeRunner({
      multipliersByCommit: multipliers,
      benchmarks: [
        {
          name: "parse_json",
          unit: "ms",
          baseMedian: 100,
          direction: "lower_is_better",
          noiseStd: 6,
        },
      ],
    });

    const noisyRes = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: noisyRunner,
      maxExtraRounds: 10,
    });

    expect(noisyRes.probesUsed).toBeLessThanOrEqual(noisyRes.probeBudget);
    expect(noisyRes.probes.some((p) => p.extraRounds > 0)).toBe(true);

    // Budget exceeded returns inconclusive without looping past budget
    const cappedRunner = new FakeRunner({
      multipliersByCommit: Object.fromEntries<number>([
        [baseSha, 1.0],
        ...commits.map((sha, i): readonly [string, number] => [sha, i >= 2 ? 1.3 : 1.0]),
      ]),
    });
    const budgetExceeded = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: cappedRunner,
      maxProbes: 2,
      maxExtraRounds: 0,
    });
    expect(budgetExceeded.status).toBe("inconclusive");
    expect(budgetExceeded.inconclusiveReason).toMatch(/budget exceeded/i);
    expect(budgetExceeded.culprit).toBeUndefined();
    expect(budgetExceeded.probesUsed).toBe(2);
  }, 30_000);

  it("reports inconclusive for non-monotonic and non-reproducible head-only regressions", async () => {
    const gitService = new GitService();
    const { repoDir, baseSha, commits } = await createLinearRepo(8, 12);
    const badSha = commits[7];
    if (badSha === undefined) return;

    // Non-monotonic: commits 1..2 regressed, commit 4 recovered, head regressed again
    const nonMonoMultipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha, idx) => {
      nonMonoMultipliers[sha] = idx === 1 || idx === 2 || idx === 7 ? 1.3 : 1.0;
    });

    const nonMonoRes = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: new FakeRunner({ multipliersByCommit: nonMonoMultipliers }),
      maxExtraRounds: 4,
    });
    expect(nonMonoRes.status).toBe("inconclusive");
    expect(nonMonoRes.inconclusiveReason).toMatch(/non-monotonic/i);
    expect(nonMonoRes.culprit).toBeUndefined();

    // Head-only initial compare flake: all commits in bisect match baseline when assumeHeadRegressed=true
    const cleanMultipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha) => {
      cleanMultipliers[sha] = 1.0;
    });
    const headOnlyRes = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: new FakeRunner({ multipliersByCommit: cleanMultipliers }),
      assumeHeadRegressed: true,
      maxExtraRounds: 4,
    });
    expect(headOnlyRes.status).toBe("inconclusive");
    expect(headOnlyRes.inconclusiveReason).toMatch(/did not reproduce/i);
    expect(headOnlyRes.culprit).toBeUndefined();

    // Without assumeHeadRegressed (standalone CLI mode), clean head reports no_regression
    const cliCleanRes = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: new FakeRunner({ multipliersByCommit: cleanMultipliers }),
      assumeHeadRegressed: false,
      maxExtraRounds: 0,
    });
    expect(cliCleanRes.status).toBe("no_regression");
  }, 30_000);

  it("memoizes probes per (repo, baseSha, candidateSha) so re-runs skip container work", async () => {
    const gitService = new GitService();
    const { repoDir, baseSha, commits } = await createLinearRepo(4, 12);
    const badSha = commits[3];
    if (badSha === undefined) return;

    const multipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha, idx) => {
      multipliers[sha] = idx >= 2 ? 1.3 : 1.0;
    });

    const memoStore = new InMemoryBisectMemoStore();

    const firstRunner = new FakeRunner({ multipliersByCommit: multipliers });
    const first = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: firstRunner,
      probeStore: memoStore,
      maxExtraRounds: 0,
    });
    expect(first.status).toBe("culprit_found");
    expect(first.culprit?.sha).toBe(commits[2]);
    expect(first.probesUsed).toBeGreaterThan(0);
    expect(memoStore.entries.size).toBe(first.probesUsed);

    // Re-running with the same memo store executes ZERO runner calls!
    const secondRunner = new FakeRunner({ multipliersByCommit: multipliers });
    const second = await runBisectPipeline({
      repoPath: repoDir,
      goodSha: baseSha,
      badSha,
      gitService,
      runner: secondRunner,
      probeStore: memoStore,
      maxExtraRounds: 0,
    });
    expect(second.status).toBe("culprit_found");
    expect(second.culprit?.sha).toBe(commits[2]);
    expect(second.probesUsed).toBe(0);
    expect(second.cachedProbeHits).toBe(first.probes.length);
    expect(secondRunner.calls).toHaveLength(0);
  }, 20_000);
});

describe("Queue integration & PR comment rendering for auto-bisect", () => {
  it("automatically enqueues a bisect job on multi-commit PR regression, supports cancellation, and updates PR comment/check", async () => {
    const { repoDir, baseSha, commits } = await createLinearRepo(4, 12);
    const headSha = commits[3];
    const culpritSha = commits[2];
    if (headSha === undefined || culpritSha === undefined) return;

    const multipliers: Record<string, number> = { [baseSha]: 1.0 };
    commits.forEach((sha, idx) => {
      multipliers[sha] = idx >= 2 ? 1.3 : 1.0;
    });

    const queue = new InMemoryBiQueue();
    const githubClient = new FakeGitHubClient();
    const queuedCheck = await githubClient.createCheckRun({
      owner: "acme",
      repo: "demo-repo",
      installationId: "99",
      name: "PerfBisect",
      headSha,
      status: "queued",
    });

    await queue.enqueue({
      jobType: "compare",
      repoFullName: "acme/demo-repo",
      repositoryId: "repo-1",
      installationId: "99",
      prNumber: 7,
      checkRunId: String(queuedCheck.id),
      baseSha,
      headSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        owner: "acme",
        repoName: "demo-repo",
        installationId: "99",
        pullNumber: 7,
        checkRunId: queuedCheck.id,
        baseSha,
        headSha,
        runnerType: "fake",
      },
    });

    const worker = new JobWorker({
      queue,
      gitService: new GitService(),
      runnerFactory: () => new FakeRunner({ multipliersByCommit: multipliers }),
      workerId: "bisect-worker-1",
      githubClient,
    });

    // 1. Compare job runs and automatically enqueues a bisect job
    expect(await worker.runOnce()).toBe(true);
    expect(queue.jobs).toHaveLength(2);
    const bisectJob = queue.jobs[1];
    expect(bisectJob?.job_type).toBe("bisect");
    expect(bisectJob?.idempotency_key).toBe(`acme/demo-repo:${baseSha}:${headSha}:bisect`);
    expect(bisectJob?.status).toBe("queued");

    // 2. Second worker run executes the bisect job and updates PR comment + Check Run
    expect(await worker.runOnce()).toBe(true);
    expect(bisectJob?.status).toBe("completed");

    const comments = await githubClient.listPullRequestComments({
      owner: "acme",
      repo: "demo-repo",
      installationId: "99",
      prNumber: 7,
    });
    expect(comments).toHaveLength(1);
    const body = comments[0]?.body ?? "";
    expect(body).toContain(PERFBISECT_COMMENT_MARKER);
    expect(body).toContain("#### Likely Culprit");
    expect(body).toContain(`https://github.com/acme/demo-repo/commit/${culpritSha}`);
    expect(body).toContain("PerfBisect Tester");
    expect(body).toContain("commit 3/4");
    expect(body).toContain("Median trend across probed commits");

    const check = githubClient.checkRuns.get(queuedCheck.id);
    const lastHistory = check?.history[check.history.length - 1];
    expect(lastHistory?.status).toBe("completed");
    expect(lastHistory?.output?.title).toContain(culpritSha.slice(0, 7));

    // 3. Cancellation check: a newer head SHA cancels a pending queued bisect job on the same PR
    const newerQueued = await queue.enqueue({
      jobType: "bisect",
      repoFullName: "acme/demo-repo",
      repositoryId: "repo-1",
      installationId: "99",
      prNumber: 7,
      baseSha,
      headSha: commits[1] ?? headSha,
      payload: {
        repoPath: repoDir,
        repoFullName: "acme/demo-repo",
        baseSha,
        headSha: commits[1] ?? headSha,
        runnerType: "fake",
      },
    });
    expect(newerQueued.created).toBe(true);
    const cancelled = await queue.cancelPendingForPr("repo-1", 7);
    expect(cancelled).toBe(1);
    expect(newerQueued.job.status).toBe("cancelled");
  }, 20_000);

  it("renders PR comment snapshots for culprit_found and inconclusive without naming an unsupported culprit", () => {
    expect(renderMedianSparkline([100, 100, 130, 130])).toBe("▁▁██");

    const inconclusiveResult: BisectPipelineResult = {
      baseSha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      headSha: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      status: "inconclusive",
      inconclusiveReason: "Non-monotonic benchmark history detected across probed commits.",
      totalCommitsInRange: 6,
      bisectedCommits: ["a", "b", "c", "d", "e", "f"],
      truncatedToNewest: false,
      probesUsed: 4,
      probeBudget: 6,
      cachedProbeHits: 0,
      probes: [],
      orderedProbesByCommitIndex: [
        {
          probeOrder: 1,
          commitIndex: 1,
          candidateSha: "aaaaaaa111111111111111111111111111111111",
          authorName: "Alice",
          message: "step 2",
          benchmarkName: "parse_json",
          unit: "ms",
          baseMedian: 100,
          candidateMedian: 130,
          changePct: 30,
          ciLowerPct: 22,
          ciUpperPct: 38,
          adjustedPValue: 0.0001,
          verdict: "regression",
          borderline: false,
          extraRounds: 0,
          fromCache: false,
          report: { overallVerdict: "regression", alpha: 0.01, thresholdPct: 5, benchmarks: [] },
        },
        {
          probeOrder: 2,
          commitIndex: 3,
          candidateSha: "bbbbbbb222222222222222222222222222222222",
          authorName: "Alice",
          message: "step 4",
          benchmarkName: "parse_json",
          unit: "ms",
          baseMedian: 100,
          candidateMedian: 100.5,
          changePct: 0.5,
          ciLowerPct: -1,
          ciUpperPct: 2,
          adjustedPValue: 0.72,
          verdict: "no_change",
          borderline: false,
          extraRounds: 0,
          fromCache: false,
          report: { overallVerdict: "no_change", alpha: 0.01, thresholdPct: 5, benchmarks: [] },
        },
      ],
      confidenceNote:
        "Evidence was insufficient or inconsistent to isolate a single commit responsibly.",
    };

    const md = buildComparisonCommentBody({
      report: {
        overallVerdict: "regression",
        alpha: 0.01,
        thresholdPct: 5,
        benchmarks: [
          {
            name: "parse_json",
            unit: "ms",
            direction: "lower_is_better",
            mannWhitney: {
              u: 4,
              u1: 4,
              u2: 140,
              n1: 12,
              n2: 12,
              meanU: 72,
              stdU: 17.3,
              tieCorrectionSum: 0,
              z: 3.9,
              pValue: 0.0001,
            },
            adjustedPValue: 0.0001,
            effect: {
              baseMedian: 100,
              headMedian: 130,
              estimate: 0.3,
              changePct: 30,
              ciLower: 0.22,
              ciUpper: 0.38,
              ciLowerPct: 22,
              ciUpperPct: 38,
              iterations: 2000,
              seed: 1,
            },
            verdict: "regression",
          },
        ],
      },
      baseSha: inconclusiveResult.baseSha,
      headSha: inconclusiveResult.headSha,
      fingerprint: {
        os: "linux",
        arch: "x64",
        cpuModel: "Test CPU",
        cpuCores: 4,
        runnerType: "fake",
      },
      samplesPerCommit: 12,
      warmupDiscarded: 2,
      bisect: inconclusiveResult,
      commitUrlBase: "https://github.com/acme/demo-repo",
    });

    expect(md).toContain("#### Auto-Bisect: Inconclusive");
    expect(md).toContain("Non-monotonic benchmark history detected");
    expect(md).not.toContain("#### Likely Culprit");
    expect(md).toContain("| Commit | Message | Benchmark |");
    expect(md).toContain("`█▁`");
  });
});
