import type { Kysely } from "kysely";
import type { CompareOptions, ComparisonReport, Verdict } from "@perfbisect/stats";
import { compareBenchmarks } from "@perfbisect/stats";
import {
  type MemoizedBisectProbeRecord,
  type PersistBisectProbeEntry,
  ensureRepositoryRecord,
  getMemoizedBisectProbe,
  persistBisectResult,
} from "../db/repository.js";
import { saveMemoizedBisectProbe } from "../db/repository.js";
import type { BisectStatus, Database, StoredBenchmarkSeries } from "../db/schema.js";
import type { GitService } from "../git/git-service.js";
import type { Runner } from "../runner/types.js";
import {
  type InterleavedExecutorOptions,
  executeInterleavedComparison,
} from "./interleaved-executor.js";

export const DEFAULT_MAX_BISECT_COMMITS = 64;
export const DEFAULT_BISECT_MAX_EXTRA_ROUNDS = 15;

export function computeDefaultProbeBudget(commitCount: number): number {
  return Math.ceil(Math.log2(Math.max(1, commitCount))) + 3;
}

export interface BisectProbeMemoStore {
  get(baseSha: string, candidateSha: string): Promise<MemoizedBisectProbeRecord | null>;
  save(record: MemoizedBisectProbeRecord): Promise<void>;
}

export interface BisectProbeSummary {
  probeOrder: number;
  commitIndex: number;
  candidateSha: string;
  authorName?: string;
  authorEmail?: string;
  message?: string;
  committedAt?: Date;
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
  report: ComparisonReport;
}

export interface BisectCulprit {
  sha: string;
  commitIndex: number;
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
}

export interface BisectPipelineInput {
  repoPath: string;
  repoFullName?: string;
  goodSha: string;
  badSha: string;
  gitService: GitService;
  runner: Runner;
  executorOptions?: InterleavedExecutorOptions;
  statsOptions?: Omit<CompareOptions, "alpha" | "thresholdPct">;
  maxCommits?: number;
  maxProbes?: number;
  maxExtraRounds?: number;
  maxDurationMs?: number;
  /** Set true when invoked automatically after a PR compare detected a regression. */
  assumeHeadRegressed?: boolean;
  db?: Kysely<Database>;
  probeStore?: BisectProbeMemoStore;
  repositoryId?: string;
  pullRequestId?: string;
  jobId?: string;
  githubRepoId?: string;
  installationId?: string;
  nowMs?: () => number;
}

export interface BisectPipelineResult {
  baseSha: string;
  headSha: string;
  status: BisectStatus;
  inconclusiveReason?: string;
  totalCommitsInRange: number;
  bisectedCommits: readonly string[];
  truncatedToNewest: boolean;
  probesUsed: number;
  probeBudget: number;
  cachedProbeHits: number;
  culprit?: BisectCulprit;
  probes: readonly BisectProbeSummary[];
  orderedProbesByCommitIndex: readonly BisectProbeSummary[];
  confidenceNote: string;
  bisectRunId?: string;
}

interface InternalProbeState {
  probeOrder: number;
  commitIndex: number;
  candidateSha: string;
  meta: {
    authorName?: string;
    authorEmail?: string;
    message?: string;
    committedAt?: Date;
  };
  series: StoredBenchmarkSeries[];
  report: ComparisonReport;
  alpha: number;
  thresholdPct: number;
  samplesPerCommit: number;
  extraRounds: number;
  fromCache: boolean;
}

class BisectBudgetExceededError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BisectBudgetExceededError";
  }
}

/** Checks if a comparison verdict is borderline (CI straddles threshold or marginal direction). */
export function isBorderlineReport(report: ComparisonReport): boolean {
  for (const b of report.benchmarks) {
    const regThreshold =
      b.direction === "lower_is_better" ? report.thresholdPct : -report.thresholdPct;
    if (b.effect.ciLowerPct <= regThreshold && regThreshold <= b.effect.ciUpperPct) {
      return true;
    }
    const pastThreshold =
      b.direction === "lower_is_better"
        ? b.effect.changePct >= report.thresholdPct
        : -b.effect.changePct >= report.thresholdPct;
    if (b.verdict === "no_change" && pastThreshold) {
      return true;
    }
  }
  return false;
}

function selectPrimaryBenchmark(report: ComparisonReport) {
  return report.benchmarks.find((b) => b.verdict === "regression") ?? report.benchmarks[0];
}

function createPgMemoStore(db: Kysely<Database>, repositoryId: string): BisectProbeMemoStore {
  return {
    get: async (baseSha, candidateSha) =>
      await getMemoizedBisectProbe(db, { repositoryId, baseSha, candidateSha }),
    save: async (record) => {
      await saveMemoizedBisectProbe(db, record);
    },
  };
}

function buildConfidenceNote(params: {
  status: BisectStatus;
  probesUsed: number;
  probeBudget: number;
  cachedProbeHits: number;
  truncatedToNewest: boolean;
  totalCommitsInRange: number;
  bisectedCommitsCount: number;
  culpritExtraRounds?: number;
  culpritBorderline?: boolean;
}): string {
  const parts: string[] = [
    `Bisect evaluated ${params.probesUsed} fresh probe(s) (budget ${params.probeBudget}, cached hits ${params.cachedProbeHits}) using interleaved Mann-Whitney U tests with Holm correction and seeded 95% bootstrap CIs.`,
  ];
  if (params.truncatedToNewest) {
    parts.push(
      `Commit range had ${params.totalCommitsInRange} commits; search was capped to the newest ${params.bisectedCommitsCount}.`,
    );
  }
  if (params.status === "culprit_found") {
    if ((params.culpritExtraRounds ?? 0) > 0) {
      parts.push(
        `Collected ${params.culpritExtraRounds} extra paired round(s) on the culprit to resolve borderline variance.`,
      );
    }
    if (params.culpritBorderline) {
      parts.push(
        "The culprit's 95% CI still touches the threshold; treat the attribution cautiously under shared-host contention.",
      );
    }
  } else if (params.status === "inconclusive") {
    parts.push("Evidence was insufficient or inconsistent to isolate a single commit responsibly.");
  }
  return parts.join(" ");
}

function toProbeSummary(state: InternalProbeState): BisectProbeSummary {
  const primary = selectPrimaryBenchmark(state.report);
  return {
    probeOrder: state.probeOrder,
    commitIndex: state.commitIndex,
    candidateSha: state.candidateSha,
    ...(state.meta.authorName !== undefined ? { authorName: state.meta.authorName } : {}),
    ...(state.meta.authorEmail !== undefined ? { authorEmail: state.meta.authorEmail } : {}),
    ...(state.meta.message !== undefined ? { message: state.meta.message } : {}),
    ...(state.meta.committedAt !== undefined ? { committedAt: state.meta.committedAt } : {}),
    benchmarkName: primary?.name ?? "default",
    unit: primary?.unit ?? "ms",
    baseMedian: primary?.effect.baseMedian ?? 0,
    candidateMedian: primary?.effect.headMedian ?? 0,
    changePct: primary?.effect.changePct ?? 0,
    ciLowerPct: primary?.effect.ciLowerPct ?? 0,
    ciUpperPct: primary?.effect.ciUpperPct ?? 0,
    adjustedPValue: primary?.adjustedPValue ?? 1,
    verdict: state.report.overallVerdict,
    borderline: isBorderlineReport(state.report),
    extraRounds: state.extraRounds,
    fromCache: state.fromCache,
    report: state.report,
  };
}

/**
 * Runs statistical binary search over linearized PR commits `(goodSha, badSha]`
 * using interleaved A/B probes, adaptive extra sampling on borderline or contradictory
 * points, DB memoization per `(repo, baseSha, candidateSha)`, and a bounded probe budget.
 */
export async function runBisectPipeline(input: BisectPipelineInput): Promise<BisectPipelineResult> {
  const nowMs = input.nowMs ?? (() => Date.now());
  const startMs = nowMs();
  const maxCommits = Math.max(1, input.maxCommits ?? DEFAULT_MAX_BISECT_COMMITS);
  const maxExtraRounds = Math.max(0, input.maxExtraRounds ?? DEFAULT_BISECT_MAX_EXTRA_ROUNDS);
  const assumeHeadRegressed = input.assumeHeadRegressed ?? false;

  const resolvedGood = await input.gitService.resolveRef(input.repoPath, input.goodSha);
  const resolvedBad = await input.gitService.resolveRef(input.repoPath, input.badSha);

  const fullCommits = await input.gitService.linearizeFirstParent(
    input.repoPath,
    resolvedGood,
    resolvedBad,
  );
  const truncatedToNewest = fullCommits.length > maxCommits;
  const commits = truncatedToNewest
    ? fullCommits.slice(fullCommits.length - maxCommits)
    : fullCommits;

  const probeBudget = input.maxProbes ?? computeDefaultProbeBudget(commits.length);
  const repoFullName = input.repoFullName ?? "local/repo";

  let effectiveRepositoryId = input.repositoryId;
  if (effectiveRepositoryId === undefined && input.db !== undefined) {
    effectiveRepositoryId = await ensureRepositoryRecord(input.db, {
      repoFullName,
      ...(input.githubRepoId !== undefined ? { githubRepoId: input.githubRepoId } : {}),
      ...(input.installationId !== undefined ? { installationId: input.installationId } : {}),
    });
  }

  const memoStore: BisectProbeMemoStore | undefined =
    input.probeStore ??
    (input.db !== undefined && effectiveRepositoryId !== undefined
      ? createPgMemoStore(input.db, effectiveRepositoryId)
      : undefined);

  if (commits.length === 0) {
    const status: BisectStatus = assumeHeadRegressed ? "inconclusive" : "no_regression";
    const inconclusiveReason = assumeHeadRegressed
      ? `No first-parent commits found between ${resolvedGood.slice(0, 7)} and ${resolvedBad.slice(0, 7)}`
      : undefined;
    const confidenceNote = buildConfidenceNote({
      status,
      probesUsed: 0,
      probeBudget,
      cachedProbeHits: 0,
      truncatedToNewest: false,
      totalCommitsInRange: 0,
      bisectedCommitsCount: 0,
    });
    let bisectRunId: string | undefined;
    if (input.db !== undefined) {
      const saved = await persistBisectResult(input.db, {
        repoFullName,
        ...(input.githubRepoId !== undefined ? { githubRepoId: input.githubRepoId } : {}),
        ...(input.installationId !== undefined ? { installationId: input.installationId } : {}),
        ...(input.pullRequestId !== undefined ? { pullRequestId: input.pullRequestId } : {}),
        ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
        baseSha: resolvedGood,
        headSha: resolvedBad,
        status,
        ...(inconclusiveReason !== undefined ? { inconclusiveReason } : {}),
        totalCommitsInRange: 0,
        bisectedCommitsCount: 0,
        truncatedToNewest: false,
        probesUsed: 0,
        probeBudget,
        confidenceNote,
        probes: [],
      });
      bisectRunId = saved.bisectRunId;
    }
    return {
      baseSha: resolvedGood,
      headSha: resolvedBad,
      status,
      ...(inconclusiveReason !== undefined ? { inconclusiveReason } : {}),
      totalCommitsInRange: 0,
      bisectedCommits: [],
      truncatedToNewest: false,
      probesUsed: 0,
      probeBudget,
      cachedProbeHits: 0,
      probes: [],
      orderedProbesByCommitIndex: [],
      confidenceNote,
      ...(bisectRunId !== undefined ? { bisectRunId } : {}),
    };
  }

  const probesByIndex = new Map<number, InternalProbeState>();
  const probeSequence: InternalProbeState[] = [];
  let probesUsed = 0;
  let cachedProbeHits = 0;
  let nextProbeOrder = 1;

  const findContradictionFor = (
    state: InternalProbeState,
  ): { earlier: InternalProbeState; later: InternalProbeState } | null => {
    for (const other of probesByIndex.values()) {
      if (other.commitIndex === state.commitIndex) continue;
      if (
        other.commitIndex < state.commitIndex &&
        other.report.overallVerdict === "regression" &&
        state.report.overallVerdict !== "regression"
      ) {
        return { earlier: other, later: state };
      }
      if (
        state.commitIndex < other.commitIndex &&
        state.report.overallVerdict === "regression" &&
        other.report.overallVerdict !== "regression"
      ) {
        return { earlier: state, later: other };
      }
    }
    return null;
  };

  const findAnyContradiction = (): {
    earlier: InternalProbeState;
    later: InternalProbeState;
  } | null => {
    const ordered = Array.from(probesByIndex.values()).sort(
      (a, b) => a.commitIndex - b.commitIndex,
    );
    for (let i = 0; i < ordered.length; i++) {
      const left = ordered[i];
      if (left === undefined || left.report.overallVerdict !== "regression") continue;
      for (let j = i + 1; j < ordered.length; j++) {
        const right = ordered[j];
        if (right !== undefined && right.report.overallVerdict !== "regression") {
          return { earlier: left, later: right };
        }
      }
    }
    return null;
  };

  const saveProbeMemo = async (state: InternalProbeState): Promise<void> => {
    if (memoStore === undefined) return;
    await memoStore.save({
      repositoryId: effectiveRepositoryId ?? repoFullName,
      baseSha: resolvedGood,
      candidateSha: state.candidateSha,
      verdict: state.report.overallVerdict,
      extraRoundsCollected: state.extraRounds,
      samplesPerCommit: state.samplesPerCommit,
      report: state.report,
      series: state.series,
    });
  };

  const collectExtraRoundsIfNeeded = async (
    state: InternalProbeState,
    forceContradictionCheck: boolean,
  ): Promise<void> => {
    while (
      state.extraRounds < maxExtraRounds &&
      (isBorderlineReport(state.report) ||
        (forceContradictionCheck && findContradictionFor(state) !== null))
    ) {
      if (input.maxDurationMs !== undefined && nowMs() - startMs > input.maxDurationMs) {
        break;
      }
      const remaining = maxExtraRounds - state.extraRounds;
      const batch = Math.min(remaining, Math.max(4, Math.ceil(maxExtraRounds / 2)));

      const extraExec = await executeInterleavedComparison({
        repoDir: input.repoPath,
        baseSha: resolvedGood,
        headSha: state.candidateSha,
        gitService: input.gitService,
        runner: input.runner,
        options: {
          ...input.executorOptions,
          samplesOverride: batch,
          warmupOverride: 0,
        },
      });

      const byName = new Map(state.series.map((s) => [s.name, s]));
      for (const extraBench of extraExec.benchmarks) {
        const existing = byName.get(extraBench.name);
        if (existing !== undefined) {
          existing.baseSamples.push(...extraBench.baseSamples);
          existing.headSamples.push(...extraBench.headSamples);
        }
      }

      state.extraRounds += batch;
      state.samplesPerCommit += batch;
      state.report = compareBenchmarks(state.series, {
        alpha: state.alpha,
        thresholdPct: state.thresholdPct,
        ...input.statsOptions,
      });

      await saveProbeMemo(state);
    }
  };

  const probeCommit = async (commitIndex: number): Promise<InternalProbeState> => {
    const existing = probesByIndex.get(commitIndex);
    if (existing !== undefined) {
      return existing;
    }

    const candidateSha = commits[commitIndex];
    if (candidateSha === undefined) {
      throw new Error(`Invalid bisect commit index ${commitIndex}`);
    }

    const meta = await input.gitService.getCommitMetadata(input.repoPath, candidateSha);

    if (memoStore !== undefined) {
      const cached = await memoStore.get(resolvedGood, candidateSha);
      if (cached !== null) {
        cachedProbeHits++;
        const state: InternalProbeState = {
          probeOrder: nextProbeOrder++,
          commitIndex,
          candidateSha,
          meta,
          series: cached.series.map((s) => ({
            ...s,
            baseSamples: [...s.baseSamples],
            headSamples: [...s.headSamples],
          })),
          report: cached.report,
          alpha: cached.report.alpha,
          thresholdPct: cached.report.thresholdPct,
          samplesPerCommit: cached.samplesPerCommit,
          extraRounds: cached.extraRoundsCollected,
          fromCache: true,
        };
        probesByIndex.set(commitIndex, state);
        probeSequence.push(state);
        await collectExtraRoundsIfNeeded(state, true);
        return state;
      }
    }

    if (probesUsed >= probeBudget) {
      throw new BisectBudgetExceededError(
        `Bisect probe budget exceeded (${probesUsed}/${probeBudget} probes used)`,
      );
    }
    if (input.maxDurationMs !== undefined && nowMs() - startMs > input.maxDurationMs) {
      throw new BisectBudgetExceededError(
        `Bisect duration budget exceeded (${input.maxDurationMs} ms)`,
      );
    }

    probesUsed++;
    const execution = await executeInterleavedComparison({
      repoDir: input.repoPath,
      baseSha: resolvedGood,
      headSha: candidateSha,
      gitService: input.gitService,
      runner: input.runner,
      ...(input.executorOptions !== undefined ? { options: input.executorOptions } : {}),
    });

    const series: StoredBenchmarkSeries[] = execution.benchmarks.map((b) => ({
      name: b.name,
      unit: b.unit,
      direction: b.direction,
      baseSamples: [...b.baseSamples],
      headSamples: [...b.headSamples],
    }));

    const report = compareBenchmarks(series, {
      alpha: execution.config.alpha,
      thresholdPct: execution.config.threshold_pct,
      ...input.statsOptions,
    });

    const state: InternalProbeState = {
      probeOrder: nextProbeOrder++,
      commitIndex,
      candidateSha,
      meta,
      series,
      report,
      alpha: execution.config.alpha,
      thresholdPct: execution.config.threshold_pct,
      samplesPerCommit: execution.config.samples,
      extraRounds: 0,
      fromCache: false,
    };

    probesByIndex.set(commitIndex, state);
    probeSequence.push(state);

    await saveProbeMemo(state);
    await collectExtraRoundsIfNeeded(state, true);
    return state;
  };

  let status: BisectStatus = "inconclusive";
  let inconclusiveReason: string | undefined;
  let culpritState: InternalProbeState | undefined;

  try {
    // Verify head commit (`commits[n - 1]`) first so non-reproducible head flakes or
    // no-regression ranges terminate early without blaming an arbitrary commit.
    const headIndex = commits.length - 1;
    const headProbe = await probeCommit(headIndex);

    if (headProbe.report.overallVerdict !== "regression") {
      if (assumeHeadRegressed) {
        status = "inconclusive";
        inconclusiveReason = `Head commit ${headProbe.candidateSha.slice(0, 7)} did not reproduce a regression against baseline ${resolvedGood.slice(0, 7)} (only observed on initial comparison; verdict: ${headProbe.report.overallVerdict})`;
      } else {
        status = "no_regression";
      }
    } else if (commits.length === 1) {
      if (truncatedToNewest) {
        status = "inconclusive";
        inconclusiveReason = `Regression was already present at the oldest commit in the capped window (newest ${commits.length} of ${fullCommits.length} commits); earlier commits were not searched`;
      } else {
        status = "culprit_found";
        culpritState = headProbe;
      }
    } else {
      let knownGoodMax = -1;
      let knownBadMin = headIndex;

      const checkAndRecordNonMonotonic = async (): Promise<boolean> => {
        let contradiction = findAnyContradiction();
        if (contradiction === null) {
          return false;
        }
        await collectExtraRoundsIfNeeded(contradiction.earlier, true);
        await collectExtraRoundsIfNeeded(contradiction.later, true);
        contradiction = findAnyContradiction();
        if (contradiction !== null) {
          status = "inconclusive";
          inconclusiveReason = `Non-monotonic performance history detected: earlier commit ${contradiction.earlier.candidateSha.slice(0, 7)} showed regression while later commit ${contradiction.later.candidateSha.slice(0, 7)} showed ${contradiction.later.report.overallVerdict}`;
          return true;
        }
        return false;
      };

      while (knownGoodMax + 1 < knownBadMin) {
        const lo = knownGoodMax + 1;
        const hi = knownBadMin - 1;
        const mid = Math.floor((lo + hi) / 2);

        const midProbe = await probeCommit(mid);
        if (await checkAndRecordNonMonotonic()) {
          break;
        }

        if (midProbe.report.overallVerdict === "regression") {
          knownBadMin = mid;
        } else {
          knownGoodMax = mid;
        }
      }

      if (inconclusiveReason === undefined) {
        if (knownBadMin === 0 && truncatedToNewest) {
          status = "inconclusive";
          inconclusiveReason = `Regression was already present at the oldest commit in the capped window (newest ${commits.length} of ${fullCommits.length} commits); earlier commits were not searched`;
        } else {
          // Verify monotonicity across unprobed intervals when spare probe budget remains
          // (catches transient mid-branch spikes and alternating/non-monotonic history).
          let foundContradiction = false;
          const hasRightIntervalProbe = Array.from(probesByIndex.keys()).some(
            (idx) => idx > knownBadMin && idx < headIndex,
          );
          if (!hasRightIntervalProbe && knownBadMin + 1 < headIndex && probesUsed < probeBudget) {
            await probeCommit(Math.floor((knownBadMin + headIndex) / 2));
            foundContradiction = await checkAndRecordNonMonotonic();
          }

          if (!foundContradiction) {
            const goodIndices = Array.from(probesByIndex.values())
              .filter((p) => p.report.overallVerdict !== "regression")
              .map((p) => p.commitIndex);
            const minGoodIndex = goodIndices.length > 0 ? Math.min(...goodIndices) : -1;
            const hasLeftIntervalProbe = Array.from(probesByIndex.keys()).some(
              (idx) => idx >= 0 && idx < minGoodIndex,
            );
            if (!hasLeftIntervalProbe && minGoodIndex >= 2 && probesUsed < probeBudget) {
              await probeCommit(Math.floor(minGoodIndex / 2));
              foundContradiction = await checkAndRecordNonMonotonic();
            }
          }

          if (!foundContradiction) {
            const candidateCulprit = probesByIndex.get(knownBadMin);
            if (candidateCulprit === undefined) {
              status = "inconclusive";
              inconclusiveReason = "Bisect completed without a probed culprit commit";
            } else {
              status = "culprit_found";
              culpritState = candidateCulprit;
            }
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof BisectBudgetExceededError) {
      status = "inconclusive";
      inconclusiveReason = error.message;
    } else {
      throw error;
    }
  }

  const probeSummaries = probeSequence.map(toProbeSummary);
  const orderedProbesByCommitIndex = [...probeSummaries].sort(
    (a, b) => a.commitIndex - b.commitIndex,
  );

  let culprit: BisectCulprit | undefined;
  let culpritPrimary: ReturnType<typeof selectPrimaryBenchmark> | undefined;
  if (status === "culprit_found" && culpritState !== undefined) {
    culpritPrimary = selectPrimaryBenchmark(culpritState.report);
    if (culpritPrimary !== undefined) {
      culprit = {
        sha: culpritState.candidateSha,
        commitIndex: culpritState.commitIndex,
        ...(culpritState.meta.authorName !== undefined
          ? { authorName: culpritState.meta.authorName }
          : {}),
        ...(culpritState.meta.authorEmail !== undefined
          ? { authorEmail: culpritState.meta.authorEmail }
          : {}),
        ...(culpritState.meta.message !== undefined ? { message: culpritState.meta.message } : {}),
        ...(culpritState.meta.committedAt !== undefined
          ? { committedAt: culpritState.meta.committedAt }
          : {}),
        benchmarkName: culpritPrimary.name,
        unit: culpritPrimary.unit,
        baseMedian: culpritPrimary.effect.baseMedian,
        headMedian: culpritPrimary.effect.headMedian,
        changePct: culpritPrimary.effect.changePct,
        ciLowerPct: culpritPrimary.effect.ciLowerPct,
        ciUpperPct: culpritPrimary.effect.ciUpperPct,
        adjustedPValue: culpritPrimary.adjustedPValue,
      };
    }
  }

  const confidenceNote = buildConfidenceNote({
    status,
    probesUsed,
    probeBudget,
    cachedProbeHits,
    truncatedToNewest,
    totalCommitsInRange: fullCommits.length,
    bisectedCommitsCount: commits.length,
    ...(culpritState !== undefined
      ? {
          culpritExtraRounds: culpritState.extraRounds,
          culpritBorderline: isBorderlineReport(culpritState.report),
        }
      : {}),
  });

  let bisectRunId: string | undefined;
  if (input.db !== undefined) {
    const dbProbes: PersistBisectProbeEntry[] = probeSummaries.map((p) => ({
      probeOrder: p.probeOrder,
      commitIndex: p.commitIndex,
      candidateSha: p.candidateSha,
      ...(p.authorName !== undefined ? { authorName: p.authorName } : {}),
      ...(p.message !== undefined ? { message: p.message } : {}),
      benchmarkName: p.benchmarkName,
      unit: p.unit,
      baseMedian: p.baseMedian,
      candidateMedian: p.candidateMedian,
      changePct: p.changePct,
      ciLowerPct: p.ciLowerPct,
      ciUpperPct: p.ciUpperPct,
      adjustedPValue: p.adjustedPValue,
      verdict: p.verdict,
      borderline: p.borderline,
      extraRounds: p.extraRounds,
      fromCache: p.fromCache,
    }));

    const persisted = await persistBisectResult(input.db, {
      repoFullName,
      ...(input.githubRepoId !== undefined ? { githubRepoId: input.githubRepoId } : {}),
      ...(input.installationId !== undefined ? { installationId: input.installationId } : {}),
      ...(input.pullRequestId !== undefined ? { pullRequestId: input.pullRequestId } : {}),
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      baseSha: resolvedGood,
      headSha: resolvedBad,
      status,
      ...(inconclusiveReason !== undefined ? { inconclusiveReason } : {}),
      totalCommitsInRange: fullCommits.length,
      bisectedCommitsCount: commits.length,
      truncatedToNewest,
      probesUsed,
      probeBudget,
      ...(culprit !== undefined
        ? {
            culprit: {
              sha: culprit.sha,
              ...(culprit.authorName !== undefined ? { authorName: culprit.authorName } : {}),
              ...(culprit.authorEmail !== undefined ? { authorEmail: culprit.authorEmail } : {}),
              ...(culprit.message !== undefined ? { message: culprit.message } : {}),
              ...(culprit.committedAt !== undefined ? { committedAt: culprit.committedAt } : {}),
              benchmarkName: culprit.benchmarkName,
              unit: culprit.unit,
              baseMedian: culprit.baseMedian,
              headMedian: culprit.headMedian,
              changePct: culprit.changePct,
              ciLowerPct: culprit.ciLowerPct,
              ciUpperPct: culprit.ciUpperPct,
              adjustedPValue: culprit.adjustedPValue,
            },
          }
        : {}),
      confidenceNote,
      probes: dbProbes,
    });
    bisectRunId = persisted.bisectRunId;
  }

  return {
    baseSha: resolvedGood,
    headSha: resolvedBad,
    status,
    ...(inconclusiveReason !== undefined ? { inconclusiveReason } : {}),
    totalCommitsInRange: fullCommits.length,
    bisectedCommits: commits,
    truncatedToNewest,
    probesUsed,
    probeBudget,
    cachedProbeHits,
    ...(culprit !== undefined ? { culprit } : {}),
    probes: probeSummaries,
    orderedProbesByCommitIndex,
    confidenceNote,
    ...(bisectRunId !== undefined ? { bisectRunId } : {}),
  };
}
