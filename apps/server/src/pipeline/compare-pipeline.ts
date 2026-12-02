import { compareBenchmarks, type CompareOptions, type ComparisonReport } from "@perfbisect/stats";
import type { Kysely } from "kysely";
import path from "node:path";
import { type PersistedComparisonIds, persistComparisonResult } from "../db/repository.js";
import type { Database } from "../db/schema.js";
import type { GitService } from "../git/git-service.js";
import type { Runner } from "../runner/types.js";
import {
  type InterleavedExecutionResult,
  type InterleavedExecutorOptions,
  executeInterleavedComparison,
} from "./interleaved-executor.js";

export interface ComparePipelineInput {
  repoPath: string;
  repoFullName?: string;
  baseSha: string;
  headSha: string;
  gitService: GitService;
  runner: Runner;
  executorOptions?: InterleavedExecutorOptions;
  statsOptions?: Omit<CompareOptions, "alpha" | "thresholdPct">;
  db?: Kysely<Database>;
  pullRequestId?: string;
  githubRepoId?: string;
  installationId?: string;
}

export interface ComparePipelineResult {
  baseSha: string;
  headSha: string;
  execution: InterleavedExecutionResult;
  report: ComparisonReport;
  persisted?: PersistedComparisonIds;
}

/**
 * Executes an interleaved A/B benchmark comparison for `(baseSha, headSha)`,
 * applies the Mann-Whitney U + Holm + bootstrap CI statistical decision rule,
 * and optionally persists runs, samples, fingerprints, and verdicts to Postgres.
 */
export async function runComparePipeline(
  input: ComparePipelineInput,
): Promise<ComparePipelineResult> {
  const resolvedBase = await input.gitService.resolveRef(input.repoPath, input.baseSha);
  const resolvedHead = await input.gitService.resolveRef(input.repoPath, input.headSha);

  const execution = await executeInterleavedComparison({
    repoDir: input.repoPath,
    baseSha: resolvedBase,
    headSha: resolvedHead,
    gitService: input.gitService,
    runner: input.runner,
    ...(input.executorOptions !== undefined ? { options: input.executorOptions } : {}),
  });

  const report = compareBenchmarks(
    execution.benchmarks.map((b) => ({
      name: b.name,
      unit: b.unit,
      direction: b.direction,
      baseSamples: b.baseSamples,
      headSamples: b.headSamples,
    })),
    {
      alpha: execution.config.alpha,
      thresholdPct: execution.config.threshold_pct,
      ...input.statsOptions,
    },
  );

  let persisted: PersistedComparisonIds | undefined;
  if (input.db !== undefined) {
    const baseCommit = await input.gitService.getCommitMetadata(input.repoPath, resolvedBase);
    const headCommit = await input.gitService.getCommitMetadata(input.repoPath, resolvedHead);
    const repoFullName =
      input.repoFullName ?? `local/${path.basename(path.resolve(input.repoPath))}`;

    persisted = await persistComparisonResult(input.db, {
      repoFullName,
      baseCommit,
      headCommit,
      fingerprint: execution.fingerprint,
      config: execution.config,
      benchmarks: execution.benchmarks,
      report,
      ...(input.pullRequestId !== undefined ? { pullRequestId: input.pullRequestId } : {}),
      ...(input.githubRepoId !== undefined ? { githubRepoId: input.githubRepoId } : {}),
      ...(input.installationId !== undefined ? { installationId: input.installationId } : {}),
    });
  }

  return {
    baseSha: resolvedBase,
    headSha: resolvedHead,
    execution,
    report,
    ...(persisted !== undefined ? { persisted } : {}),
  };
}
