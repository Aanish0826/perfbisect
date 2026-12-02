import type { BenchmarkComparisonInput, CompareOptions } from "./types.js";

/**
 * Low-level sample size floor for the stats package.
 * Note: Normal-approximation accuracy degrades for small samples; `perfbisect.yml`
 * (Phase 2) enforces `samples >= 10` for benchmark configs.
 */
export const MIN_SAMPLE_SIZE = 5;
export const DEFAULT_ALPHA = 0.01;
export const DEFAULT_THRESHOLD_PCT = 5;
export const DEFAULT_BOOTSTRAP_ITERATIONS = 2000;
export const DEFAULT_CONFIDENCE = 0.95;
export const DEFAULT_BOOTSTRAP_SEED = 0x5f3759df;

/** Error raised when statistical inputs or options fail validation. */
export class StatsValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "StatsValidationError";
  }
}

/** Validates that a sample array has at least `minSamples` finite numbers. */
export function validateSamples(
  samples: readonly number[],
  label: string,
  minSamples: number = MIN_SAMPLE_SIZE,
): void {
  if (!Number.isInteger(minSamples) || minSamples < MIN_SAMPLE_SIZE) {
    throw new StatsValidationError(
      `minSamples must be an integer >= ${MIN_SAMPLE_SIZE}, received ${minSamples}`,
    );
  }
  const raw: unknown = samples;
  if (!Array.isArray(raw)) {
    throw new StatsValidationError(`${label} must be an array of numbers`);
  }
  if (samples.length < minSamples) {
    throw new StatsValidationError(
      `${label} requires at least ${minSamples} samples, received ${samples.length}`,
    );
  }
  for (let i = 0; i < samples.length; i++) {
    const value: unknown = samples[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new StatsValidationError(
        `${label}[${i}] must be a finite number, received ${String(value)}`,
      );
    }
  }
}

/** Validates that a p-value is finite and within [0, 1]. */
export function validatePValue(p: number, label = "pValue"): void {
  if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new StatsValidationError(`${label} must be a finite number in [0, 1], received ${p}`);
  }
}

/** Validates options for compareBenchmarks and resolves defaults. */
export function resolveCompareOptions(options: CompareOptions = {}): {
  alpha: number;
  thresholdPct: number;
  minSamples: number;
  bootstrapIterations: number;
  confidence: number;
  seed: number;
} {
  const alpha = options.alpha ?? DEFAULT_ALPHA;
  const thresholdPct = options.thresholdPct ?? DEFAULT_THRESHOLD_PCT;
  const minSamples = options.minSamples ?? MIN_SAMPLE_SIZE;
  const bootstrapIterations = options.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;

  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new StatsValidationError(`alpha must be in (0, 1), received ${alpha}`);
  }
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0) {
    throw new StatsValidationError(`thresholdPct must be >= 0, received ${thresholdPct}`);
  }
  if (!Number.isInteger(minSamples) || minSamples < MIN_SAMPLE_SIZE) {
    throw new StatsValidationError(
      `minSamples must be an integer >= ${MIN_SAMPLE_SIZE}, received ${minSamples}`,
    );
  }
  if (!Number.isInteger(bootstrapIterations) || bootstrapIterations < 100) {
    throw new StatsValidationError(
      `bootstrapIterations must be an integer >= 100, received ${bootstrapIterations}`,
    );
  }
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new StatsValidationError(`confidence must be in (0, 1), received ${confidence}`);
  }
  if (!Number.isInteger(seed)) {
    throw new StatsValidationError(`seed must be an integer, received ${seed}`);
  }

  return {
    alpha,
    thresholdPct,
    minSamples,
    bootstrapIterations,
    confidence,
    seed,
  };
}

/** Validates a benchmark comparison input record. */
export function validateBenchmarkInput(input: BenchmarkComparisonInput, minSamples: number): void {
  if (input.name.trim().length === 0) {
    throw new StatsValidationError("Benchmark name must be a non-empty string");
  }
  if (input.unit.trim().length === 0) {
    throw new StatsValidationError(`Benchmark "${input.name}" unit must be a non-empty string`);
  }
  const dir: string = input.direction;
  if (dir !== "lower_is_better" && dir !== "higher_is_better") {
    throw new StatsValidationError(`Benchmark "${input.name}" has invalid direction: ${dir}`);
  }
  validateSamples(input.baseSamples, `${input.name}.baseSamples`, minSamples);
  validateSamples(input.headSamples, `${input.name}.headSamples`, minSamples);
}
