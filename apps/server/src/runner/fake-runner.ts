import type { BenchmarkSampleRecord, EnvironmentFingerprint } from "@perfbisect/shared";
import { createSeededRng, sampleNormal } from "@perfbisect/stats";
import { collectEnvironmentFingerprint } from "./fingerprint.js";
import {
  type PrepareContext,
  type PreparedEnvironment,
  type RunRoundOptions,
  type RunRoundResult,
  type Runner,
  RunnerExecutionError,
  RunnerSetupError,
} from "./types.js";

export interface FakeBenchmarkDefinition {
  name: string;
  unit: string;
  baseMedian: number;
  direction: "lower_is_better" | "higher_is_better";
  noiseStd?: number;
}

export interface FakeRunnerCall {
  action: "prepare" | "run" | "cleanup";
  commitSha: string;
  roundIndex?: number;
}

export interface FakeRunnerOptions {
  benchmarks?: readonly FakeBenchmarkDefinition[];
  /** Multiplier applied per commit SHA (e.g. 1.15 for +15%). */
  multipliersByCommit?: Readonly<Record<string, number>>;
  /** Per-commit per-benchmark multipliers for multi-benchmark tests. */
  benchmarkMultipliers?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Commits that fail in prepare() to simulate build errors. */
  failPrepareCommits?: ReadonlySet<string>;
  /** Specific (commitSha, roundIndex) failures for testing partial-failure handling. */
  failRounds?: ReadonlyArray<{ commitSha: string; roundIndex: number }>;
  /** Optional fingerprint overrides keyed by commitSha for mismatch testing. */
  fingerprintOverrides?: Readonly<Record<string, Partial<EnvironmentFingerprint>>>;
  seed?: number;
}

const DEFAULT_FAKE_BENCHMARKS: readonly FakeBenchmarkDefinition[] = [
  {
    name: "parse_json",
    unit: "ms",
    baseMedian: 100,
    direction: "lower_is_better",
    noiseStd: 2,
  },
];

function hashCommitSha(sha: string): number {
  let hash = 2166136261;
  for (let i = 0; i < sha.length; i++) {
    hash ^= sha.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic in-memory runner for tests without Docker.
 * Produces seeded synthetic samples keyed by commit SHA and records exact call order.
 */
export class FakeRunner implements Runner {
  public readonly name = "fake" as const;
  public readonly calls: FakeRunnerCall[] = [];
  private readonly benchmarks: readonly FakeBenchmarkDefinition[];
  private readonly multipliersByCommit: Readonly<Record<string, number>>;
  private readonly benchmarkMultipliers: Readonly<Record<string, Readonly<Record<string, number>>>>;
  private readonly failPrepareCommits: ReadonlySet<string>;
  private readonly failRounds: ReadonlyArray<{ commitSha: string; roundIndex: number }>;
  private readonly fingerprintOverrides: Readonly<Record<string, Partial<EnvironmentFingerprint>>>;
  private readonly seed: number;

  public constructor(options: FakeRunnerOptions = {}) {
    this.benchmarks = options.benchmarks ?? DEFAULT_FAKE_BENCHMARKS;
    this.multipliersByCommit = options.multipliersByCommit ?? {};
    this.benchmarkMultipliers = options.benchmarkMultipliers ?? {};
    this.failPrepareCommits = options.failPrepareCommits ?? new Set<string>();
    this.failRounds = options.failRounds ?? [];
    this.fingerprintOverrides = options.fingerprintOverrides ?? {};
    this.seed = options.seed ?? 1337;
  }

  public async prepare(ctx: PrepareContext): Promise<PreparedEnvironment> {
    this.calls.push({ action: "prepare", commitSha: ctx.commitSha });
    await Promise.resolve();

    if (this.failPrepareCommits.has(ctx.commitSha)) {
      throw new RunnerSetupError(ctx.commitSha, "injected FakeRunner build failure");
    }

    const baseFp = collectEnvironmentFingerprint({
      runnerType: "fake",
      image: ctx.config.image,
    });
    const override = this.fingerprintOverrides[ctx.commitSha];

    return {
      commitSha: ctx.commitSha,
      worktreePath: ctx.worktreePath,
      workspaceHostPath: ctx.worktreePath,
      ownsWorkspaceCopy: false,
      config: ctx.config,
      fingerprint: override ? { ...baseFp, ...override } : baseFp,
      runId: ctx.runId,
    };
  }

  public async run(env: PreparedEnvironment, options: RunRoundOptions): Promise<RunRoundResult> {
    this.calls.push({
      action: "run",
      commitSha: env.commitSha,
      roundIndex: options.roundIndex,
    });
    await Promise.resolve();

    const shouldFail = this.failRounds.some(
      (f) => f.commitSha === env.commitSha && f.roundIndex === options.roundIndex,
    );
    if (shouldFail) {
      throw new RunnerExecutionError(
        `Injected round failure for ${env.commitSha} round ${options.roundIndex}`,
        1,
        "injected error",
      );
    }

    const commitHash = hashCommitSha(env.commitSha);
    const roundSeed =
      (this.seed ^ commitHash ^ Math.imul(options.roundIndex + 1, 0x9e3779b9)) >>> 0;
    const rng = createSeededRng(roundSeed);

    const commitMult = this.multipliersByCommit[env.commitSha] ?? 1;
    const perBenchMults = this.benchmarkMultipliers[env.commitSha];

    const samples: BenchmarkSampleRecord[] = this.benchmarks.map((b) => {
      const mult = perBenchMults?.[b.name] ?? commitMult;
      const noise = sampleNormal(rng, 0, b.noiseStd ?? 2);
      const value = Math.max(0.001, b.baseMedian * mult + noise);
      return {
        name: b.name,
        unit: b.unit,
        value,
        direction: b.direction,
      };
    });

    return {
      samples,
      stdout: "",
      stderr: "",
      durationMs: 1,
    };
  }

  public async cleanup(env: PreparedEnvironment): Promise<void> {
    this.calls.push({ action: "cleanup", commitSha: env.commitSha });
    await Promise.resolve();
  }
}
