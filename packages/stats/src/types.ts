export type BenchmarkDirection = "lower_is_better" | "higher_is_better";

export type Verdict = "regression" | "improvement" | "no_change";

export interface MannWhitneyResult {
  /** Minimum of u1 and u2. */
  u: number;
  /** U statistic for the base (first) sample. */
  u1: number;
  /** U statistic for the head (second) sample. */
  u2: number;
  n1: number;
  n2: number;
  meanU: number;
  stdU: number;
  /** Sum of (t^3 - t) over all tie groups. */
  tieCorrectionSum: number;
  /** Non-negative continuity-corrected z-statistic. */
  z: number;
  /** Two-sided normal approximation p-value in [0, 1]. */
  pValue: number;
}

export interface EffectSizeResult {
  baseMedian: number;
  headMedian: number;
  /** Relative median ratio: median(head) / median(base) - 1. */
  estimate: number;
  /** Percentage change: estimate * 100. */
  changePct: number;
  ciLower: number;
  ciUpper: number;
  ciLowerPct: number;
  ciUpperPct: number;
  iterations: number;
  seed: number;
}

export interface BootstrapOptions {
  iterations?: number;
  confidence?: number;
  seed?: number;
  minSamples?: number;
}

export interface BenchmarkComparisonInput {
  name: string;
  unit: string;
  direction: BenchmarkDirection;
  baseSamples: readonly number[];
  headSamples: readonly number[];
}

export interface CompareOptions {
  alpha?: number;
  thresholdPct?: number;
  minSamples?: number;
  bootstrapIterations?: number;
  confidence?: number;
  seed?: number;
}

export interface BenchmarkVerdict {
  name: string;
  unit: string;
  direction: BenchmarkDirection;
  mannWhitney: MannWhitneyResult;
  adjustedPValue: number;
  effect: EffectSizeResult;
  verdict: Verdict;
}

export interface ComparisonReport {
  overallVerdict: Verdict;
  alpha: number;
  thresholdPct: number;
  benchmarks: readonly BenchmarkVerdict[];
}
