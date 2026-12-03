import { createHash } from "node:crypto";
import type { EnvironmentFingerprint, PerfBisectConfig } from "@perfbisect/shared";
import type { BenchmarkVerdict, ComparisonReport, Verdict } from "@perfbisect/stats";
import { type Kysely, sql } from "kysely";
import type { BenchmarkSeries } from "../pipeline/interleaved-executor.js";
import type {
  BisectRunProbeRow,
  BisectRunRow,
  BisectStatus,
  Database,
  StoredBenchmarkSeries,
} from "./schema.js";

export interface CommitMetadataInput {
  sha: string;
  authorName?: string;
  authorEmail?: string;
  message?: string;
  committedAt?: Date;
}

export interface PersistComparisonInput {
  repoFullName: string;
  githubRepoId?: string;
  installationId?: string;
  pullRequestId?: string;
  baseCommit: CommitMetadataInput;
  headCommit: CommitMetadataInput;
  fingerprint: EnvironmentFingerprint;
  config: PerfBisectConfig;
  benchmarks: readonly BenchmarkSeries[];
  report: ComparisonReport;
}

export interface PersistedComparisonIds {
  repositoryId: string;
  baseCommitId: string;
  headCommitId: string;
  fingerprintId: string;
  baseRunId: string;
  headRunId: string;
  comparisonIds: string[];
}

export function hashEnvironmentFingerprint(fp: EnvironmentFingerprint): string {
  const canonical = JSON.stringify({
    os: fp.os,
    arch: fp.arch,
    cpuModel: fp.cpuModel,
    cpuCores: fp.cpuCores,
    runnerType: fp.runnerType,
    image: fp.image ?? null,
    containerLimits: fp.containerLimits ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function splitRepoFullName(fullName: string): { owner: string; name: string } {
  const parts = fullName.split("/").filter((p) => p.length > 0);
  if (parts.length >= 2) {
    const owner = parts[parts.length - 2] ?? "local";
    const name = parts[parts.length - 1] ?? fullName;
    return { owner, name };
  }
  return { owner: "local", name: fullName || "repo" };
}

export interface UpsertPullRequestInput {
  githubRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  installationId: string;
  defaultBranch: string;
  prNumber: number;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  isFork: boolean;
  state: string;
}

/**
 * Upserts a repository and pull request record, returning their IDs.
 */
export async function upsertRepositoryAndPullRequest(
  db: Kysely<Database>,
  input: UpsertPullRequestInput,
): Promise<{ repositoryId: string; pullRequestId: string }> {
  return await db.transaction().execute(async (trx) => {
    const repoRow = await trx
      .insertInto("repositories")
      .values({
        github_repo_id: input.githubRepoId,
        owner: input.owner,
        name: input.name,
        full_name: input.fullName,
        installation_id: input.installationId,
        default_branch: input.defaultBranch,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.column("full_name").doUpdateSet({
          github_repo_id: input.githubRepoId,
          owner: input.owner,
          name: input.name,
          installation_id: input.installationId,
          default_branch: input.defaultBranch,
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const prRow = await trx
      .insertInto("pull_requests")
      .values({
        repository_id: repoRow.id,
        pr_number: input.prNumber,
        base_branch: input.baseBranch,
        head_branch: input.headBranch,
        base_sha: input.baseSha,
        head_sha: input.headSha,
        is_fork: input.isFork,
        state: input.state,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(["repository_id", "pr_number"]).doUpdateSet({
          base_branch: input.baseBranch,
          head_branch: input.headBranch,
          base_sha: input.baseSha,
          head_sha: input.headSha,
          is_fork: input.isFork,
          state: input.state,
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    return {
      repositoryId: repoRow.id,
      pullRequestId: prRow.id,
    };
  });
}

export async function updatePullRequestCommentAndCheck(
  db: Kysely<Database>,
  pullRequestId: string,
  updates: { commentId?: string; lastCheckRunId?: string },
): Promise<void> {
  await db
    .updateTable("pull_requests")
    .set({
      ...(updates.commentId !== undefined ? { comment_id: updates.commentId } : {}),
      ...(updates.lastCheckRunId !== undefined
        ? { last_check_run_id: updates.lastCheckRunId }
        : {}),
      updated_at: new Date(),
    })
    .where("id", "=", pullRequestId)
    .execute();
}

/**
 * Persists repositories, commits, environment fingerprints, runs, sample arrays,
 * and statistical comparison verdicts atomically in a single transaction.
 */
export async function persistComparisonResult(
  db: Kysely<Database>,
  input: PersistComparisonInput,
): Promise<PersistedComparisonIds> {
  const { owner, name } = splitRepoFullName(input.repoFullName);
  const fpHash = hashEnvironmentFingerprint(input.fingerprint);

  return await db.transaction().execute(async (trx) => {
    const repoRow = await trx
      .insertInto("repositories")
      .values({
        owner,
        name,
        full_name: input.repoFullName,
        github_repo_id: input.githubRepoId ?? null,
        installation_id: input.installationId ?? null,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.column("full_name").doUpdateSet({
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const upsertCommit = async (c: CommitMetadataInput): Promise<string> => {
      const row = await trx
        .insertInto("commits")
        .values({
          repository_id: repoRow.id,
          sha: c.sha,
          author_name: c.authorName ?? null,
          author_email: c.authorEmail ?? null,
          message: c.message ?? null,
          committed_at: c.committedAt ?? null,
        })
        .onConflict((oc) =>
          oc.columns(["repository_id", "sha"]).doUpdateSet({
            author_name: c.authorName ?? null,
            author_email: c.authorEmail ?? null,
            message: c.message ?? null,
          }),
        )
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    };

    const baseCommitId = await upsertCommit(input.baseCommit);
    const headCommitId = await upsertCommit(input.headCommit);

    const fpRow = await trx
      .insertInto("environment_fingerprints")
      .values({
        fingerprint_hash: fpHash,
        os: input.fingerprint.os,
        arch: input.fingerprint.arch,
        cpu_model: input.fingerprint.cpuModel,
        cpu_cores: input.fingerprint.cpuCores,
        runner_type: input.fingerprint.runnerType,
        image: input.fingerprint.image ?? null,
        container_limits: input.fingerprint.containerLimits ?? null,
      })
      .onConflict((oc) =>
        oc.column("fingerprint_hash").doUpdateSet({
          fingerprint_hash: fpHash,
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const insertRun = async (commitId: string): Promise<string> => {
      const row = await trx
        .insertInto("benchmark_runs")
        .values({
          repository_id: repoRow.id,
          commit_id: commitId,
          fingerprint_id: fpRow.id,
          runner_type: input.fingerprint.runnerType,
          config_snapshot: input.config,
          status: "completed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    };

    const baseRunId = await insertRun(baseCommitId);
    const headRunId = await insertRun(headCommitId);

    const verdictByName = new Map(input.report.benchmarks.map((b) => [b.name, b]));
    const comparisonIds: string[] = [];

    for (const bench of input.benchmarks) {
      const verdict = verdictByName.get(bench.name);
      if (verdict === undefined) {
        throw new Error(`Missing statistical verdict for benchmark "${bench.name}"`);
      }

      await trx
        .insertInto("benchmark_samples")
        .values([
          {
            run_id: baseRunId,
            benchmark_name: bench.name,
            unit: bench.unit,
            direction: bench.direction,
            samples: bench.baseSamples,
            median: verdict.effect.baseMedian,
          },
          {
            run_id: headRunId,
            benchmark_name: bench.name,
            unit: bench.unit,
            direction: bench.direction,
            samples: bench.headSamples,
            median: verdict.effect.headMedian,
          },
        ])
        .execute();

      const compRow = await trx
        .insertInto("comparisons")
        .values({
          repository_id: repoRow.id,
          pull_request_id: input.pullRequestId ?? null,
          base_run_id: baseRunId,
          head_run_id: headRunId,
          base_sha: input.baseCommit.sha,
          head_sha: input.headCommit.sha,
          benchmark_name: bench.name,
          unit: bench.unit,
          direction: bench.direction,
          base_median: verdict.effect.baseMedian,
          head_median: verdict.effect.headMedian,
          u_statistic: verdict.mannWhitney.u,
          p_value: verdict.mannWhitney.pValue,
          adjusted_p_value: verdict.adjustedPValue,
          effect_estimate: verdict.effect.estimate,
          change_pct: verdict.effect.changePct,
          ci_lower: verdict.effect.ciLower,
          ci_upper: verdict.effect.ciUpper,
          verdict: verdict.verdict,
          alpha: input.report.alpha,
          threshold_pct: input.report.thresholdPct,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      comparisonIds.push(compRow.id);
    }

    return {
      repositoryId: repoRow.id,
      baseCommitId,
      headCommitId,
      fingerprintId: fpRow.id,
      baseRunId,
      headRunId,
      comparisonIds,
    };
  });
}

export interface StoredComparisonResult {
  report: ComparisonReport;
  fingerprint: EnvironmentFingerprint;
  failOnRegression: boolean;
  samplesPerCommit: number;
  warmupDiscarded: number;
}

/**
 * Loads the most recent persisted statistical comparison and environment metadata
 * for `(repositoryId, baseSha, headSha)` so completed duplicate jobs can re-post
 * their Check Run and PR comment without re-running benchmarks.
 */
export async function getStoredComparisonForCommits(
  db: Kysely<Database>,
  params: {
    repositoryId: string;
    baseSha: string;
    headSha: string;
  },
): Promise<StoredComparisonResult | null> {
  const latest = await db
    .selectFrom("comparisons")
    .select(["head_run_id", "alpha", "threshold_pct"])
    .where("repository_id", "=", params.repositoryId)
    .where("base_sha", "=", params.baseSha)
    .where("head_sha", "=", params.headSha)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();

  if (latest === undefined) {
    return null;
  }

  const rows = await db
    .selectFrom("comparisons")
    .selectAll()
    .where("repository_id", "=", params.repositoryId)
    .where("head_run_id", "=", latest.head_run_id)
    .where("base_sha", "=", params.baseSha)
    .where("head_sha", "=", params.headSha)
    .orderBy("id", "asc")
    .execute();

  if (rows.length === 0) {
    return null;
  }

  const runRow = await db
    .selectFrom("benchmark_runs")
    .select(["fingerprint_id", "config_snapshot", "runner_type"])
    .where("id", "=", latest.head_run_id)
    .executeTakeFirst();

  if (runRow === undefined) {
    return null;
  }

  const fpRow = await db
    .selectFrom("environment_fingerprints")
    .selectAll()
    .where("id", "=", runRow.fingerprint_id)
    .executeTakeFirst();

  if (fpRow === undefined) {
    return null;
  }

  const benchmarks: BenchmarkVerdict[] = rows.map((row) => {
    const ciLower = row.ci_lower;
    const ciUpper = row.ci_upper;
    return {
      name: row.benchmark_name,
      unit: row.unit,
      direction: row.direction,
      mannWhitney: {
        u: row.u_statistic,
        u1: row.u_statistic,
        u2: 0,
        n1: runRow.config_snapshot.samples,
        n2: runRow.config_snapshot.samples,
        meanU: 0,
        stdU: 0,
        tieCorrectionSum: 0,
        z: 0,
        pValue: row.p_value,
      },
      adjustedPValue: row.adjusted_p_value,
      effect: {
        baseMedian: row.base_median,
        headMedian: row.head_median,
        estimate: row.effect_estimate,
        changePct: row.change_pct,
        ciLower,
        ciUpper,
        ciLowerPct: ciLower * 100,
        ciUpperPct: ciUpper * 100,
        iterations: 0,
        seed: 0,
      },
      verdict: row.verdict,
    };
  });

  let overallVerdict: Verdict = "no_change";
  if (benchmarks.some((b) => b.verdict === "regression")) {
    overallVerdict = "regression";
  } else if (benchmarks.some((b) => b.verdict === "improvement")) {
    overallVerdict = "improvement";
  }

  const runnerType =
    fpRow.runner_type === "docker" || fpRow.runner_type === "local" || fpRow.runner_type === "fake"
      ? fpRow.runner_type
      : "docker";

  const fingerprint: EnvironmentFingerprint = {
    os: fpRow.os,
    arch: fpRow.arch,
    cpuModel: fpRow.cpu_model,
    cpuCores: fpRow.cpu_cores,
    runnerType,
    ...(fpRow.image !== null ? { image: fpRow.image } : {}),
    ...(fpRow.container_limits !== null ? { containerLimits: fpRow.container_limits } : {}),
  };

  return {
    report: {
      overallVerdict,
      alpha: latest.alpha,
      thresholdPct: latest.threshold_pct,
      benchmarks,
    },
    fingerprint,
    failOnRegression: runRow.config_snapshot.fail_on_regression,
    samplesPerCommit: runRow.config_snapshot.samples,
    warmupDiscarded: runRow.config_snapshot.warmup,
  };
}

export async function ensureRepositoryRecord(
  db: Kysely<Database>,
  params: {
    repoFullName: string;
    githubRepoId?: string;
    installationId?: string;
  },
): Promise<string> {
  const { owner, name } = splitRepoFullName(params.repoFullName);
  const row = await db
    .insertInto("repositories")
    .values({
      owner,
      name,
      full_name: params.repoFullName,
      github_repo_id: params.githubRepoId ?? null,
      installation_id: params.installationId ?? null,
      updated_at: new Date(),
    })
    .onConflict((oc) =>
      oc.column("full_name").doUpdateSet({
        updated_at: new Date(),
      }),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

export interface MemoizedBisectProbeRecord {
  repositoryId: string;
  baseSha: string;
  candidateSha: string;
  verdict: Verdict;
  extraRoundsCollected: number;
  samplesPerCommit: number;
  report: ComparisonReport;
  series: StoredBenchmarkSeries[];
}

export async function getMemoizedBisectProbe(
  db: Kysely<Database>,
  params: { repositoryId: string; baseSha: string; candidateSha: string },
): Promise<MemoizedBisectProbeRecord | null> {
  const row = await db
    .selectFrom("bisect_probes")
    .selectAll()
    .where("repository_id", "=", params.repositoryId)
    .where("base_sha", "=", params.baseSha)
    .where("candidate_sha", "=", params.candidateSha)
    .executeTakeFirst();

  if (row === undefined) {
    return null;
  }

  return {
    repositoryId: row.repository_id,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    verdict: row.verdict,
    extraRoundsCollected: row.extra_rounds_collected,
    samplesPerCommit: row.samples_per_commit,
    report: row.report,
    series: row.series,
  };
}

export async function saveMemoizedBisectProbe(
  db: Kysely<Database>,
  input: MemoizedBisectProbeRecord,
): Promise<void> {
  const primary =
    input.report.benchmarks.find((b) => b.verdict === "regression") ?? input.report.benchmarks[0];

  await db
    .insertInto("bisect_probes")
    .values({
      repository_id: input.repositoryId,
      base_sha: input.baseSha,
      candidate_sha: input.candidateSha,
      verdict: input.verdict,
      extra_rounds_collected: input.extraRoundsCollected,
      samples_per_commit: input.samplesPerCommit,
      primary_benchmark: primary?.name ?? "default",
      primary_unit: primary?.unit ?? "ms",
      base_median: primary?.effect.baseMedian ?? 0,
      head_median: primary?.effect.headMedian ?? 0,
      change_pct: primary?.effect.changePct ?? 0,
      ci_lower_pct: primary?.effect.ciLowerPct ?? 0,
      ci_upper_pct: primary?.effect.ciUpperPct ?? 0,
      adjusted_p_value: primary?.adjustedPValue ?? 1,
      report: sql<ComparisonReport>`${JSON.stringify(input.report)}::jsonb`,
      series: sql<StoredBenchmarkSeries[]>`${JSON.stringify(input.series)}::jsonb`,
      updated_at: new Date(),
    })
    .onConflict((oc) =>
      oc.columns(["repository_id", "base_sha", "candidate_sha"]).doUpdateSet({
        verdict: input.verdict,
        extra_rounds_collected: input.extraRoundsCollected,
        samples_per_commit: input.samplesPerCommit,
        primary_benchmark: primary?.name ?? "default",
        primary_unit: primary?.unit ?? "ms",
        base_median: primary?.effect.baseMedian ?? 0,
        head_median: primary?.effect.headMedian ?? 0,
        change_pct: primary?.effect.changePct ?? 0,
        ci_lower_pct: primary?.effect.ciLowerPct ?? 0,
        ci_upper_pct: primary?.effect.ciUpperPct ?? 0,
        adjusted_p_value: primary?.adjustedPValue ?? 1,
        report: sql<ComparisonReport>`${JSON.stringify(input.report)}::jsonb`,
        series: sql<StoredBenchmarkSeries[]>`${JSON.stringify(input.series)}::jsonb`,
        updated_at: new Date(),
      }),
    )
    .execute();
}

export interface PersistBisectProbeEntry {
  probeOrder: number;
  commitIndex: number;
  candidateSha: string;
  authorName?: string;
  message?: string;
  benchmarkName: string;
  unit: string;
  baseMedian: number;
  candidateMedian: number;
  changePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  adjustedPValue: number;
  verdict: Verdict;
  borderline: boolean;
  extraRounds: number;
  fromCache: boolean;
}

export interface PersistBisectRunInput {
  repoFullName: string;
  githubRepoId?: string;
  installationId?: string;
  pullRequestId?: string;
  jobId?: string;
  baseSha: string;
  headSha: string;
  status: BisectStatus;
  inconclusiveReason?: string;
  totalCommitsInRange: number;
  bisectedCommitsCount: number;
  truncatedToNewest: boolean;
  probesUsed: number;
  probeBudget: number;
  culprit?: {
    sha: string;
    authorName?: string;
    authorEmail?: string;
    message?: string;
    committedAt?: Date;
    benchmarkName: string;
    unit: string;
    baseMedian: number;
    headMedian: number;
    changePct: number;
    ciLowerPct: number;
    ciUpperPct: number;
    adjustedPValue: number;
  };
  confidenceNote: string;
  probes: readonly PersistBisectProbeEntry[];
}

/**
 * Persists a completed bisect run and its ordered per-commit probe table atomically.
 */
export async function persistBisectResult(
  db: Kysely<Database>,
  input: PersistBisectRunInput,
): Promise<{ bisectRunId: string; repositoryId: string }> {
  const { owner, name } = splitRepoFullName(input.repoFullName);

  return await db.transaction().execute(async (trx) => {
    const repoRow = await trx
      .insertInto("repositories")
      .values({
        owner,
        name,
        full_name: input.repoFullName,
        github_repo_id: input.githubRepoId ?? null,
        installation_id: input.installationId ?? null,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.column("full_name").doUpdateSet({
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const runRow = await trx
      .insertInto("bisect_runs")
      .values({
        repository_id: repoRow.id,
        pull_request_id: input.pullRequestId ?? null,
        job_id: input.jobId ?? null,
        base_sha: input.baseSha,
        head_sha: input.headSha,
        status: input.status,
        inconclusive_reason: input.inconclusiveReason ?? null,
        total_commits_in_range: input.totalCommitsInRange,
        bisected_commits_count: input.bisectedCommitsCount,
        truncated_to_newest: input.truncatedToNewest,
        probes_used: input.probesUsed,
        probe_budget: input.probeBudget,
        culprit_sha: input.culprit?.sha ?? null,
        culprit_author_name: input.culprit?.authorName ?? null,
        culprit_author_email: input.culprit?.authorEmail ?? null,
        culprit_message: input.culprit?.message ?? null,
        culprit_committed_at: input.culprit?.committedAt ?? null,
        culprit_benchmark_name: input.culprit?.benchmarkName ?? null,
        culprit_unit: input.culprit?.unit ?? null,
        culprit_base_median: input.culprit?.baseMedian ?? null,
        culprit_head_median: input.culprit?.headMedian ?? null,
        culprit_change_pct: input.culprit?.changePct ?? null,
        culprit_ci_lower_pct: input.culprit?.ciLowerPct ?? null,
        culprit_ci_upper_pct: input.culprit?.ciUpperPct ?? null,
        culprit_adjusted_p_value: input.culprit?.adjustedPValue ?? null,
        confidence_note: input.confidenceNote,
        updated_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    if (input.probes.length > 0) {
      await trx
        .insertInto("bisect_run_probes")
        .values(
          input.probes.map((p) => ({
            bisect_run_id: runRow.id,
            probe_order: p.probeOrder,
            commit_index: p.commitIndex,
            candidate_sha: p.candidateSha,
            commit_author_name: p.authorName ?? null,
            commit_message: p.message ?? null,
            benchmark_name: p.benchmarkName,
            unit: p.unit,
            base_median: p.baseMedian,
            candidate_median: p.candidateMedian,
            change_pct: p.changePct,
            ci_lower_pct: p.ciLowerPct,
            ci_upper_pct: p.ciUpperPct,
            adjusted_p_value: p.adjustedPValue,
            verdict: p.verdict,
            borderline: p.borderline,
            extra_rounds: p.extraRounds,
            from_cache: p.fromCache,
          })),
        )
        .execute();
    }

    return {
      bisectRunId: runRow.id,
      repositoryId: repoRow.id,
    };
  });
}

export async function getLatestBisectRunForCommits(
  db: Kysely<Database>,
  params: { repositoryId: string; baseSha: string; headSha: string },
): Promise<{
  run: BisectRunRow;
  probes: BisectRunProbeRow[];
} | null> {
  const run = await db
    .selectFrom("bisect_runs")
    .selectAll()
    .where("repository_id", "=", params.repositoryId)
    .where("base_sha", "=", params.baseSha)
    .where("head_sha", "=", params.headSha)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();

  if (run === undefined) {
    return null;
  }

  const probes = await db
    .selectFrom("bisect_run_probes")
    .selectAll()
    .where("bisect_run_id", "=", run.id)
    .orderBy("probe_order", "asc")
    .execute();

  return { run, probes };
}
