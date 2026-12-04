import { sql, type Kysely } from "kysely";
import type { Verdict } from "@perfbisect/stats";
import type { Database } from "../db/schema.js";
import type {
  ApiBenchmarkSamples,
  ApiBisectRun,
  ApiComparisonRow,
  ApiEnvironmentFingerprint,
  ApiHistoryPoint,
  ApiHistoryResponse,
  ApiJobSummary,
  ApiPullRequestDetail,
  ApiPullRequestSummary,
  ApiRepositoryOverview,
} from "./types.js";

/** Strips tokens or host filesystem paths from stored job error strings before exposing to API clients. */
export function sanitizePublicErrorText(text: string | null): string | null {
  if (text === null) return null;
  return text
    .replace(/(?:ghs_|ghp_|github_pat_)[A-Za-z0-9_]+/g, "[REDACTED_TOKEN]")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "[REDACTED_PATH]")
    .replace(/\/(?:Users|home|tmp|var|app|workspace|root)\/[^\s"'`]+/g, "[REDACTED_PATH]");
}

function toIso(val: Date | string | null): string | null {
  if (val === null) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function combineVerdicts(verdicts: readonly Verdict[]): Verdict | null {
  if (verdicts.length === 0) return null;
  if (verdicts.includes("regression")) return "regression";
  if (verdicts.includes("improvement")) return "improvement";
  return "no_change";
}

export type Visibility =
  { readonly kind: "all" } | { readonly kind: "only"; readonly names: readonly string[] };

function resolveAllowedRepoNames(visibility: Visibility): string[] | null {
  if (visibility.kind === "all") return null;
  return visibility.names.map((n) => n.trim().toLowerCase());
}

export interface ApiReadStore {
  listRepositories(visibility: Visibility): Promise<ApiRepositoryOverview[]>;
  listPullRequests(
    owner: string,
    name: string,
    visibility: Visibility,
  ): Promise<ApiPullRequestSummary[] | null>;
  getPullRequestDetail(
    owner: string,
    name: string,
    prNumber: number,
    visibility: Visibility,
  ): Promise<ApiPullRequestDetail | null>;
  getRepoHistory(
    owner: string,
    name: string,
    visibility: Visibility,
    benchmark?: string,
  ): Promise<ApiHistoryResponse | null>;
}

/** Read-only PostgreSQL query store using parameterized Kysely queries and explicit column whitelists. */
export class PgApiReadStore implements ApiReadStore {
  private readonly db: Kysely<Database>;

  public constructor(db: Kysely<Database>) {
    this.db = db;
  }

  public async listRepositories(visibility: Visibility): Promise<ApiRepositoryOverview[]> {
    const allowed = resolveAllowedRepoNames(visibility);
    if (allowed !== null && allowed.length === 0) {
      return [];
    }

    let query = this.db
      .selectFrom("repositories")
      .select([
        "id",
        "owner",
        "name",
        "full_name",
        "default_branch",
        "is_public_demo",
        "updated_at",
      ])
      .orderBy("updated_at", "desc")
      .orderBy("id", "desc");

    if (allowed !== null) {
      query = query.where(sql<boolean>`lower(full_name) = ANY(${allowed})`);
    }

    const repos = await query.execute();
    if (repos.length === 0) return [];

    const results: ApiRepositoryOverview[] = [];
    for (const repo of repos) {
      const prs = await this.db
        .selectFrom("pull_requests")
        .select(["id", "pr_number"])
        .where("repository_id", "=", repo.id)
        .orderBy("updated_at", "desc")
        .execute();

      const fakeRun = await this.db
        .selectFrom("benchmark_runs")
        .select("id")
        .where("repository_id", "=", repo.id)
        .where("runner_type", "=", "fake")
        .limit(1)
        .executeTakeFirst();

      const latestComp = await this.db
        .selectFrom("comparisons")
        .select(["head_run_id", "pull_request_id"])
        .where("repository_id", "=", repo.id)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      let latestVerdict: Verdict | null = null;
      let latestPrNumber: number | null = prs[0]?.pr_number ?? null;

      if (latestComp !== undefined) {
        const compRows = await this.db
          .selectFrom("comparisons")
          .select(["verdict"])
          .where("repository_id", "=", repo.id)
          .where("head_run_id", "=", latestComp.head_run_id)
          .execute();
        latestVerdict = combineVerdicts(compRows.map((c) => c.verdict));

        if (latestComp.pull_request_id !== null) {
          const matchingPr = prs.find((p) => p.id === latestComp.pull_request_id);
          if (matchingPr !== undefined) {
            latestPrNumber = matchingPr.pr_number;
          }
        }
      }

      results.push({
        owner: repo.owner,
        name: repo.name,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch,
        isPublicDemo: repo.is_public_demo,
        prCount: prs.length,
        latestVerdict,
        latestPrNumber,
        hasDemoData: fakeRun !== undefined,
        updatedAt: toIso(repo.updated_at) ?? new Date(0).toISOString(),
      });
    }

    return results;
  }

  private async findRepo(owner: string, name: string, visibility: Visibility) {
    const allowed = resolveAllowedRepoNames(visibility);
    if (allowed !== null && allowed.length === 0) {
      return undefined;
    }

    let query = this.db
      .selectFrom("repositories")
      .select(["id", "owner", "name", "full_name", "default_branch", "is_public_demo"])
      .where(sql<boolean>`lower(owner) = ${owner.toLowerCase()}`)
      .where(sql<boolean>`lower(name) = ${name.toLowerCase()}`);

    if (allowed !== null) {
      query = query.where(sql<boolean>`lower(full_name) = ANY(${allowed})`);
    }

    return await query.limit(1).executeTakeFirst();
  }

  public async listPullRequests(
    owner: string,
    name: string,
    visibility: Visibility,
  ): Promise<ApiPullRequestSummary[] | null> {
    const repo = await this.findRepo(owner, name, visibility);
    if (repo === undefined) return null;

    const prs = await this.db
      .selectFrom("pull_requests")
      .select([
        "id",
        "pr_number",
        "base_branch",
        "head_branch",
        "base_sha",
        "head_sha",
        "is_fork",
        "state",
        "updated_at",
      ])
      .where("repository_id", "=", repo.id)
      .orderBy("updated_at", "desc")
      .orderBy("pr_number", "desc")
      .execute();

    const out: ApiPullRequestSummary[] = [];
    for (const pr of prs) {
      const latestHead = await this.db
        .selectFrom("comparisons")
        .select(["head_run_id"])
        .where("repository_id", "=", repo.id)
        .where((eb) =>
          eb.or([
            eb("pull_request_id", "=", pr.id),
            eb.and([eb("base_sha", "=", pr.base_sha), eb("head_sha", "=", pr.head_sha)]),
          ]),
        )
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      let latestVerdict: Verdict | null = null;
      let benchmarkCount = 0;
      let hasDemoData = false;
      if (latestHead !== undefined) {
        const [rows, runRow] = await Promise.all([
          this.db
            .selectFrom("comparisons")
            .select(["verdict"])
            .where("head_run_id", "=", latestHead.head_run_id)
            .execute(),
          this.db
            .selectFrom("benchmark_runs")
            .select(["runner_type"])
            .where("id", "=", latestHead.head_run_id)
            .executeTakeFirst(),
        ]);
        latestVerdict = combineVerdicts(rows.map((r) => r.verdict));
        benchmarkCount = rows.length;
        hasDemoData = runRow?.runner_type === "fake";
      }

      const latestBisect = await this.db
        .selectFrom("bisect_runs")
        .select(["status", "culprit_sha"])
        .where("repository_id", "=", repo.id)
        .where((eb) =>
          eb.or([
            eb("pull_request_id", "=", pr.id),
            eb.and([eb("base_sha", "=", pr.base_sha), eb("head_sha", "=", pr.head_sha)]),
          ]),
        )
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      const latestJob = await this.db
        .selectFrom("jobs")
        .select(["status"])
        .where("repository_id", "=", repo.id)
        .where("pr_number", "=", pr.pr_number)
        .orderBy("updated_at", "desc")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      out.push({
        prNumber: pr.pr_number,
        baseBranch: pr.base_branch,
        headBranch: pr.head_branch,
        baseSha: pr.base_sha,
        headSha: pr.head_sha,
        shortBaseSha: pr.base_sha.slice(0, 7),
        shortHeadSha: pr.head_sha.slice(0, 7),
        isFork: pr.is_fork,
        state: pr.state,
        latestVerdict,
        benchmarkCount,
        bisectStatus: latestBisect?.status ?? null,
        culpritShortSha:
          latestBisect?.culprit_sha !== null && latestBisect?.culprit_sha !== undefined
            ? latestBisect.culprit_sha.slice(0, 7)
            : null,
        jobStatus: latestJob?.status ?? null,
        hasDemoData,
        updatedAt: toIso(pr.updated_at) ?? new Date(0).toISOString(),
      });
    }

    return out;
  }

  public async getPullRequestDetail(
    owner: string,
    name: string,
    prNumber: number,
    visibility: Visibility,
  ): Promise<ApiPullRequestDetail | null> {
    const repo = await this.findRepo(owner, name, visibility);
    if (repo === undefined) return null;

    const pr = await this.db
      .selectFrom("pull_requests")
      .select([
        "id",
        "pr_number",
        "base_branch",
        "head_branch",
        "base_sha",
        "head_sha",
        "is_fork",
        "state",
        "updated_at",
      ])
      .where("repository_id", "=", repo.id)
      .where("pr_number", "=", prNumber)
      .limit(1)
      .executeTakeFirst();

    if (pr === undefined) return null;

    const latestHead = await this.db
      .selectFrom("comparisons")
      .select(["base_run_id", "head_run_id"])
      .where("repository_id", "=", repo.id)
      .where((eb) =>
        eb.or([
          eb("pull_request_id", "=", pr.id),
          eb.and([eb("base_sha", "=", pr.base_sha), eb("head_sha", "=", pr.head_sha)]),
        ]),
      )
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();

    let comparisons: ApiComparisonRow[] = [];
    let samples: ApiBenchmarkSamples[] = [];
    let fingerprint: ApiEnvironmentFingerprint | null = null;

    if (latestHead !== undefined) {
      const compRows = await this.db
        .selectFrom("comparisons")
        .select([
          "benchmark_name",
          "unit",
          "direction",
          "base_median",
          "head_median",
          "change_pct",
          "ci_lower",
          "ci_upper",
          "p_value",
          "adjusted_p_value",
          "verdict",
          "alpha",
          "threshold_pct",
          "created_at",
        ])
        .where("repository_id", "=", repo.id)
        .where("head_run_id", "=", latestHead.head_run_id)
        .orderBy("id", "asc")
        .execute();

      comparisons = compRows.map((c) => ({
        benchmarkName: c.benchmark_name,
        unit: c.unit,
        direction: c.direction,
        baseMedian: c.base_median,
        headMedian: c.head_median,
        changePct: c.change_pct,
        ciLowerPct: c.ci_lower * 100,
        ciUpperPct: c.ci_upper * 100,
        pValue: c.p_value,
        adjustedPValue: c.adjusted_p_value,
        verdict: c.verdict,
        alpha: c.alpha,
        thresholdPct: c.threshold_pct,
        createdAt: toIso(c.created_at) ?? new Date(0).toISOString(),
      }));

      const [baseSampleRows, headSampleRows, headRunRow] = await Promise.all([
        this.db
          .selectFrom("benchmark_samples")
          .select(["benchmark_name", "unit", "direction", "samples", "median"])
          .where("run_id", "=", latestHead.base_run_id)
          .execute(),
        this.db
          .selectFrom("benchmark_samples")
          .select(["benchmark_name", "unit", "direction", "samples", "median"])
          .where("run_id", "=", latestHead.head_run_id)
          .execute(),
        this.db
          .selectFrom("benchmark_runs")
          .select(["fingerprint_id"])
          .where("id", "=", latestHead.head_run_id)
          .executeTakeFirst(),
      ]);

      const headByBench = new Map(headSampleRows.map((h) => [h.benchmark_name, h]));
      samples = baseSampleRows.map((b) => {
        const h = headByBench.get(b.benchmark_name);
        return {
          benchmarkName: b.benchmark_name,
          unit: b.unit,
          direction: b.direction,
          baseSamples: [...b.samples],
          headSamples: [...(h?.samples ?? [])],
          baseMedian: b.median,
          headMedian: h?.median ?? 0,
        };
      });

      if (headRunRow !== undefined) {
        const fpRow = await this.db
          .selectFrom("environment_fingerprints")
          .select([
            "os",
            "arch",
            "cpu_model",
            "cpu_cores",
            "runner_type",
            "image",
            "container_limits",
          ])
          .where("id", "=", headRunRow.fingerprint_id)
          .executeTakeFirst();
        if (fpRow !== undefined) {
          fingerprint = {
            os: fpRow.os,
            arch: fpRow.arch,
            cpuModel: fpRow.cpu_model,
            cpuCores: fpRow.cpu_cores,
            runnerType: fpRow.runner_type,
            image: fpRow.image,
            containerLimits: fpRow.container_limits,
          };
        }
      }
    }

    const bisectRow = await this.db
      .selectFrom("bisect_runs")
      .select([
        "id",
        "status",
        "inconclusive_reason",
        "total_commits_in_range",
        "bisected_commits_count",
        "truncated_to_newest",
        "probes_used",
        "probe_budget",
        "culprit_sha",
        "culprit_author_name",
        "culprit_message",
        "culprit_benchmark_name",
        "culprit_unit",
        "culprit_base_median",
        "culprit_head_median",
        "culprit_change_pct",
        "culprit_ci_lower_pct",
        "culprit_ci_upper_pct",
        "culprit_adjusted_p_value",
        "confidence_note",
        "created_at",
      ])
      .where("repository_id", "=", repo.id)
      .where((eb) =>
        eb.or([
          eb("pull_request_id", "=", pr.id),
          eb.and([eb("base_sha", "=", pr.base_sha), eb("head_sha", "=", pr.head_sha)]),
        ]),
      )
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();

    let bisect: ApiBisectRun | null = null;
    if (bisectRow !== undefined) {
      const probeRows = await this.db
        .selectFrom("bisect_run_probes")
        .select([
          "probe_order",
          "commit_index",
          "candidate_sha",
          "commit_author_name",
          "commit_message",
          "benchmark_name",
          "unit",
          "base_median",
          "candidate_median",
          "change_pct",
          "ci_lower_pct",
          "ci_upper_pct",
          "adjusted_p_value",
          "verdict",
          "borderline",
          "extra_rounds",
          "from_cache",
        ])
        .where("bisect_run_id", "=", bisectRow.id)
        .orderBy("probe_order", "asc")
        .execute();

      bisect = {
        status: bisectRow.status,
        inconclusiveReason: bisectRow.inconclusive_reason,
        totalCommitsInRange: bisectRow.total_commits_in_range,
        bisectedCommitsCount: bisectRow.bisected_commits_count,
        truncatedToNewest: bisectRow.truncated_to_newest,
        probesUsed: bisectRow.probes_used,
        probeBudget: bisectRow.probe_budget,
        culpritSha: bisectRow.culprit_sha,
        shortCulpritSha: bisectRow.culprit_sha !== null ? bisectRow.culprit_sha.slice(0, 7) : null,
        culpritAuthorName: bisectRow.culprit_author_name,
        culpritMessage: bisectRow.culprit_message,
        culpritBenchmarkName: bisectRow.culprit_benchmark_name,
        culpritUnit: bisectRow.culprit_unit,
        culpritBaseMedian: bisectRow.culprit_base_median,
        culpritHeadMedian: bisectRow.culprit_head_median,
        culpritChangePct: bisectRow.culprit_change_pct,
        culpritCiLowerPct: bisectRow.culprit_ci_lower_pct,
        culpritCiUpperPct: bisectRow.culprit_ci_upper_pct,
        culpritAdjustedPValue: bisectRow.culprit_adjusted_p_value,
        confidenceNote: bisectRow.confidence_note,
        createdAt: toIso(bisectRow.created_at) ?? new Date(0).toISOString(),
        probes: probeRows.map((p) => ({
          probeOrder: p.probe_order,
          commitIndex: p.commit_index,
          candidateSha: p.candidate_sha,
          shortSha: p.candidate_sha.slice(0, 7),
          authorName: p.commit_author_name,
          message: p.commit_message,
          benchmarkName: p.benchmark_name,
          unit: p.unit,
          baseMedian: p.base_median,
          candidateMedian: p.candidate_median,
          changePct: p.change_pct,
          ciLowerPct: p.ci_lower_pct,
          ciUpperPct: p.ci_upper_pct,
          adjustedPValue: p.adjusted_p_value,
          verdict: p.verdict,
          borderline: p.borderline,
          extraRounds: p.extra_rounds,
          fromCache: p.from_cache,
        })),
      };
    }

    const jobRows = await this.db
      .selectFrom("jobs")
      .select([
        "id",
        "job_type",
        "status",
        "attempts",
        "max_attempts",
        "last_error",
        "created_at",
        "started_at",
        "completed_at",
        "updated_at",
      ])
      .where("repository_id", "=", repo.id)
      .where("pr_number", "=", pr.pr_number)
      .orderBy("created_at", "desc")
      .limit(10)
      .execute();

    const jobs: ApiJobSummary[] = jobRows.map((j) => ({
      id: j.id,
      jobType: j.job_type,
      status: j.status,
      attempts: j.attempts,
      maxAttempts: j.max_attempts,
      lastError: sanitizePublicErrorText(j.last_error),
      createdAt: toIso(j.created_at) ?? new Date(0).toISOString(),
      startedAt: toIso(j.started_at),
      completedAt: toIso(j.completed_at),
      updatedAt: toIso(j.updated_at) ?? new Date(0).toISOString(),
    }));

    return {
      repository: {
        owner: repo.owner,
        name: repo.name,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch,
        isPublicDemo: repo.is_public_demo,
      },
      pullRequest: {
        prNumber: pr.pr_number,
        baseBranch: pr.base_branch,
        headBranch: pr.head_branch,
        baseSha: pr.base_sha,
        headSha: pr.head_sha,
        shortBaseSha: pr.base_sha.slice(0, 7),
        shortHeadSha: pr.head_sha.slice(0, 7),
        isFork: pr.is_fork,
        state: pr.state,
        updatedAt: toIso(pr.updated_at) ?? new Date(0).toISOString(),
      },
      comparisons,
      samples,
      fingerprint,
      bisect,
      jobs,
      hasDemoData: fingerprint?.runnerType === "fake",
    };
  }

  public async getRepoHistory(
    owner: string,
    name: string,
    visibility: Visibility,
    benchmark?: string,
  ): Promise<ApiHistoryResponse | null> {
    const repo = await this.findRepo(owner, name, visibility);
    if (repo === undefined) return null;

    const benchRows = await this.db
      .selectFrom("benchmark_samples as bs")
      .innerJoin("benchmark_runs as br", "br.id", "bs.run_id")
      .select("bs.benchmark_name")
      .distinct()
      .where("br.repository_id", "=", repo.id)
      .orderBy("bs.benchmark_name", "asc")
      .execute();

    const availableBenchmarks = benchRows.map((r) => r.benchmark_name);
    const selectedBenchmark = benchmark ?? availableBenchmarks[0] ?? null;

    if (selectedBenchmark === null) {
      return {
        repository: { owner: repo.owner, name: repo.name, fullName: repo.full_name },
        benchmark: null,
        availableBenchmarks: [],
        hasDemoData: false,
        points: [],
      };
    }

    const runRows = await this.db
      .selectFrom("benchmark_runs as br")
      .innerJoin("commits as c", "c.id", "br.commit_id")
      .innerJoin("benchmark_samples as bs", "bs.run_id", "br.id")
      .select([
        "br.id as run_id",
        "br.runner_type",
        "br.created_at as run_created_at",
        "c.sha",
        "c.message",
        "c.author_name",
        "c.committed_at",
        "bs.benchmark_name",
        "bs.unit",
        "bs.direction",
        "bs.median",
      ])
      .where("br.repository_id", "=", repo.id)
      .where("bs.benchmark_name", "=", selectedBenchmark)
      .orderBy(sql`COALESCE(c.committed_at, br.created_at) ASC`)
      .orderBy("br.id", "asc")
      .execute();

    const compRows = await this.db
      .selectFrom("comparisons")
      .select([
        "head_run_id",
        "base_median",
        "change_pct",
        "ci_lower",
        "ci_upper",
        "adjusted_p_value",
        "verdict",
      ])
      .where("repository_id", "=", repo.id)
      .where("benchmark_name", "=", selectedBenchmark)
      .execute();

    const compByHeadRunId = new Map(compRows.map((c) => [c.head_run_id, c]));
    const seenShas = new Set<string>();
    const points: ApiHistoryPoint[] = [];

    for (const row of runRows) {
      if (seenShas.has(row.sha)) continue;
      seenShas.add(row.sha);
      const comp = compByHeadRunId.get(row.run_id);
      points.push({
        sha: row.sha,
        shortSha: row.sha.slice(0, 7),
        message: row.message,
        authorName: row.author_name,
        committedAt: toIso(row.committed_at ?? row.run_created_at),
        benchmarkName: row.benchmark_name,
        unit: row.unit,
        direction: row.direction,
        median: row.median,
        baseMedian: comp?.base_median ?? null,
        changePct: comp?.change_pct ?? null,
        ciLowerPct: comp !== undefined ? comp.ci_lower * 100 : null,
        ciUpperPct: comp !== undefined ? comp.ci_upper * 100 : null,
        adjustedPValue: comp?.adjusted_p_value ?? null,
        verdict: comp?.verdict ?? null,
      });
    }

    return {
      repository: { owner: repo.owner, name: repo.name, fullName: repo.full_name },
      benchmark: selectedBenchmark,
      availableBenchmarks,
      hasDemoData: runRows.some((r) => r.runner_type === "fake"),
      points,
    };
  }
}
