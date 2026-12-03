import type {
  PrepareContext,
  PreparedEnvironment,
  RunRoundOptions,
  RunRoundResult,
  Runner,
} from "@perfbisect/server";
import { collectEnvironmentFingerprint } from "@perfbisect/server";
import { createSeededRng, sampleNormal } from "@perfbisect/stats";

export interface SimulatedNoiseSource {
  /** If provided, bootstrap-resample from these real measured baseline samples (in ms). */
  realBaselineSamples?: readonly number[] | undefined;
  /** Baseline median (ms) used when sampling parametrically (fallback when no real samples exist). */
  fallbackMedianMs?: number | undefined;
  /** Coefficient of variation (%) used in parametric fallback mode. */
  fallbackCvPct?: number | undefined;
}

export function sampleFromNoiseSource(
  noise: SimulatedNoiseSource,
  rng: () => number,
  scaleFactor = 1.0,
): number {
  if (noise.realBaselineSamples !== undefined && noise.realBaselineSamples.length > 0) {
    const idx = Math.floor(rng() * noise.realBaselineSamples.length);
    const val = noise.realBaselineSamples[idx] ?? noise.realBaselineSamples[0] ?? 10;
    return Math.max(0.001, val * scaleFactor);
  }
  const baseMedian = noise.fallbackMedianMs ?? 20;
  const cvPct = noise.fallbackCvPct ?? 2.5;
  const sd = (baseMedian * cvPct) / 100;
  return Math.max(0.001, sampleNormal(rng, baseMedian * scaleFactor, sd * scaleFactor));
}

export function samplePairedArrays(params: {
  samples: number;
  effectPct: number;
  seed: number;
  noise: SimulatedNoiseSource;
}): { baseSamples: number[]; headSamples: number[] } {
  const rng = createSeededRng(params.seed);
  const scale = 1 + params.effectPct / 100;
  const baseSamples: number[] = [];
  const headSamples: number[] = [];

  for (let i = 0; i < params.samples; i++) {
    baseSamples.push(sampleFromNoiseSource(params.noise, rng, 1.0));
    headSamples.push(sampleFromNoiseSource(params.noise, rng, scale));
  }
  return { baseSamples, headSamples };
}

/**
 * In-memory simulated Runner using either real bootstrap-resampled baseline samples
 * or parametric Gaussian samples while exercising the real `runBisectPipeline`.
 */
export class BootstrapSimulatedRunner implements Runner {
  public readonly name = "fake" as const;
  private readonly noise: SimulatedNoiseSource;
  private readonly multipliersByCommit: Readonly<Record<string, number>>;
  private readonly seed: number;

  public constructor(params: {
    noise: SimulatedNoiseSource;
    multipliersByCommit: Readonly<Record<string, number>>;
    seed: number;
  }) {
    this.noise = params.noise;
    this.multipliersByCommit = params.multipliersByCommit;
    this.seed = params.seed;
  }

  public async prepare(ctx: PrepareContext): Promise<PreparedEnvironment> {
    await Promise.resolve();
    const fp = collectEnvironmentFingerprint({ runnerType: "fake" });
    return {
      commitSha: ctx.commitSha,
      worktreePath: ctx.worktreePath,
      workspaceHostPath: ctx.worktreePath,
      ownsWorkspaceCopy: false,
      config: ctx.config,
      fingerprint: fp,
      runId: ctx.runId,
    };
  }

  public async run(env: PreparedEnvironment, options: RunRoundOptions): Promise<RunRoundResult> {
    await Promise.resolve();
    const mult = this.multipliersByCommit[env.commitSha] ?? 1.0;
    let commitHash = 2166136261;
    for (let i = 0; i < env.commitSha.length; i++) {
      commitHash ^= env.commitSha.charCodeAt(i);
      commitHash = Math.imul(commitHash, 16777619);
    }
    const rng = createSeededRng(
      (this.seed ^ commitHash ^ Math.imul(options.roundIndex + 1, 0x9e3779b9)) >>> 0,
    );
    const val = sampleFromNoiseSource(this.noise, rng, mult);

    return {
      samples: [
        {
          name: "sort_seeded_array",
          unit: "ms",
          value: val,
          direction: "lower_is_better",
        },
      ],
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
  }

  public async cleanup(): Promise<void> {
    await Promise.resolve();
  }
}
