import { createHash } from "node:crypto";
import type { EnvironmentFingerprint, PerfBisectConfig } from "@perfbisect/shared";
import type { ComparisonReport } from "@perfbisect/stats";
import type { Kysely } from "kysely";
import type { BenchmarkSeries } from "../pipeline/interleaved-executor.js";
import type { Database } from "./schema.js";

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
