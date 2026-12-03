import {
  type BenchmarkSampleRecord,
  type EnvironmentFingerprint,
  MIN_CONFIG_SAMPLES,
  type PerfBisectConfig,
  assertFingerprintsCompatible,
  parsePerfBisectConfig,
} from "@perfbisect/shared";
import type { GitService, WorktreeHandle } from "../git/git-service.js";
import type { PreparedEnvironment, Runner } from "../runner/types.js";

export interface InterleavedExecutorOptions {
  configPath?: string;
  roundTimeoutMs?: number;
  maxOutputBytes?: number;
  /** Maximum paired rounds allowed to fail before aborting (default 0). */
  maxFailedRounds?: number;
  runIdPrefix?: string;
  /** Optional internal override used when collecting adaptive extra rounds during bisect. */
  samplesOverride?: number;
  /** Optional internal override for warmup rounds on follow-up batches. */
  warmupOverride?: number;
}

export interface BenchmarkSeries {
  name: string;
  unit: string;
  direction: "lower_is_better" | "higher_is_better";
  baseSamples: number[];
  headSamples: number[];
}

export interface InterleavedExecutionResult {
  config: PerfBisectConfig;
  fingerprint: EnvironmentFingerprint;
  benchmarks: readonly BenchmarkSeries[];
  roundsExecuted: number;
  warmupDiscarded: number;
  failedRounds: number;
}

export class PartialExecutionError extends Error {
  public readonly failedRounds: number;

  public constructor(message: string, failedRounds: number) {
    super(message);
    this.name = "PartialExecutionError";
    this.failedRounds = failedRounds;
  }
}

interface BenchmarkAccumulator {
  name: string;
  unit: string;
  direction: "lower_is_better" | "higher_is_better";
  baseSamples: number[];
  headSamples: number[];
}

function summarizeRoundByBenchmark(
  records: readonly BenchmarkSampleRecord[],
): Map<
  string,
  { unit: string; direction: "lower_is_better" | "higher_is_better"; values: number[] }
> {
  const map = new Map<
    string,
    { unit: string; direction: "lower_is_better" | "higher_is_better"; values: number[] }
  >();
  for (const rec of records) {
    const existing = map.get(rec.name);
    if (existing === undefined) {
      map.set(rec.name, {
        unit: rec.unit,
        direction: rec.direction,
        values: [rec.value],
      });
    } else {
      existing.values.push(rec.value);
    }
  }
  return map;
}

/**
 * Runs interleaved A/B benchmark rounds (`base`, `head`, `base`, `head`, ...)
 * reading `perfbisect.yml` strictly from `baseSha`, verifying environment fingerprint
 * compatibility, discarding warmup rounds, and guaranteeing cleanup on failure.
 */
export async function executeInterleavedComparison(params: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  gitService: GitService;
  runner: Runner;
  options?: InterleavedExecutorOptions;
}): Promise<InterleavedExecutionResult> {
  const { repoDir, baseSha, headSha, gitService, runner, options = {} } = params;
  const configPath = options.configPath ?? "perfbisect.yml";
  const maxFailedRounds = options.maxFailedRounds ?? 0;
  const runIdPrefix = options.runIdPrefix ?? `${baseSha.slice(0, 7)}-${headSha.slice(0, 7)}`;

  // SECURITY: Read config strictly from BASE commit, never PR head.
  const rawConfig = await gitService.readFileAtCommit(repoDir, baseSha, configPath);
  const config = parsePerfBisectConfig(rawConfig);

  let baseWorktree: WorktreeHandle | undefined;
  let headWorktree: WorktreeHandle | undefined;
  let baseEnv: PreparedEnvironment | undefined;
  let headEnv: PreparedEnvironment | undefined;

  try {
    baseWorktree = await gitService.createWorktree(repoDir, baseSha);
    headWorktree = await gitService.createWorktree(repoDir, headSha);

    baseEnv = await runner.prepare({
      commitSha: baseSha,
      worktreePath: baseWorktree.path,
      config,
      runId: `${runIdPrefix}-base`,
    });
    headEnv = await runner.prepare({
      commitSha: headSha,
      worktreePath: headWorktree.path,
      config,
      runId: `${runIdPrefix}-head`,
    });

    assertFingerprintsCompatible(baseEnv.fingerprint, headEnv.fingerprint);

    const accumulators = new Map<string, BenchmarkAccumulator>();
    const warmupRounds = Math.max(0, options.warmupOverride ?? config.warmup);
    const targetSamples = Math.max(1, options.samplesOverride ?? config.samples);
    const totalRounds = warmupRounds + targetSamples;
    const minRequiredSamples =
      options.samplesOverride !== undefined
        ? Math.min(MIN_CONFIG_SAMPLES, targetSamples)
        : MIN_CONFIG_SAMPLES;
    let failedRounds = 0;

    for (let round = 0; round < totalRounds; round++) {
      const roundOpts = {
        roundIndex: round,
        ...(options.roundTimeoutMs !== undefined ? { timeoutMs: options.roundTimeoutMs } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      };

      try {
        // Interleave: run base then head for each paired round.
        const baseRes = await runner.run(baseEnv, roundOpts);
        const headRes = await runner.run(headEnv, roundOpts);

        if (round < warmupRounds) {
          continue;
        }

        const baseMap = summarizeRoundByBenchmark(baseRes.samples);
        const headMap = summarizeRoundByBenchmark(headRes.samples);

        if (baseMap.size !== headMap.size) {
          throw new PartialExecutionError(
            `Round ${round} benchmark count mismatch between base (${baseMap.size}) and head (${headMap.size})`,
            failedRounds,
          );
        }

        for (const [name, bEntry] of baseMap) {
          const hEntry = headMap.get(name);
          if (hEntry === undefined) {
            throw new PartialExecutionError(
              `Benchmark "${name}" present in base output but missing in head output on round ${round}`,
              failedRounds,
            );
          }
          if (bEntry.unit !== hEntry.unit || bEntry.direction !== hEntry.direction) {
            throw new PartialExecutionError(
              `Benchmark "${name}" metadata mismatch between base and head on round ${round}`,
              failedRounds,
            );
          }

          let acc = accumulators.get(name);
          if (acc === undefined) {
            acc = {
              name,
              unit: bEntry.unit,
              direction: bEntry.direction,
              baseSamples: [],
              headSamples: [],
            };
            accumulators.set(name, acc);
          } else if (acc.unit !== bEntry.unit || acc.direction !== hEntry.direction) {
            throw new PartialExecutionError(
              `Benchmark "${name}" metadata changed on round ${round}`,
              failedRounds,
            );
          }

          acc.baseSamples.push(...bEntry.values);
          acc.headSamples.push(...hEntry.values);
        }
      } catch (error) {
        if (error instanceof PartialExecutionError) {
          throw error;
        }
        failedRounds++;
        if (failedRounds > maxFailedRounds) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new PartialExecutionError(
            `Exceeded maxFailedRounds (${maxFailedRounds}) at round ${round}: ${msg}`,
            failedRounds,
          );
        }
      }
    }

    const benchmarks = Array.from(accumulators.values());
    if (benchmarks.length === 0) {
      throw new PartialExecutionError("No benchmark samples collected after warmup", failedRounds);
    }

    for (const bench of benchmarks) {
      if (
        bench.baseSamples.length < minRequiredSamples ||
        bench.headSamples.length < minRequiredSamples
      ) {
        throw new PartialExecutionError(
          `Benchmark "${bench.name}" collected too few valid samples (base=${bench.baseSamples.length}, head=${bench.headSamples.length}, minimum=${minRequiredSamples})`,
          failedRounds,
        );
      }
    }

    return {
      config,
      fingerprint: baseEnv.fingerprint,
      benchmarks,
      roundsExecuted: totalRounds,
      warmupDiscarded: warmupRounds,
      failedRounds,
    };
  } finally {
    const cleanups: Promise<unknown>[] = [];
    if (headEnv !== undefined) {
      cleanups.push(runner.cleanup(headEnv));
    }
    if (baseEnv !== undefined) {
      cleanups.push(runner.cleanup(baseEnv));
    }
    if (headWorktree !== undefined) {
      cleanups.push(headWorktree.cleanup());
    }
    if (baseWorktree !== undefined) {
      cleanups.push(baseWorktree.cleanup());
    }
    await Promise.allSettled(cleanups);
  }
}
