import { createSeededRng } from "./prng.js";
import type { BootstrapOptions, EffectSizeResult } from "./types.js";
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_BOOTSTRAP_SEED,
  DEFAULT_CONFIDENCE,
  MIN_SAMPLE_SIZE,
  StatsValidationError,
  validateSamples,
} from "./validation.js";

/** Computes the sample median of a non-empty finite numeric array. */
export function median(values: readonly number[]): number {
  if (values.length === 0) {
    throw new StatsValidationError("Cannot compute median of an empty array");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid];
  if (upper === undefined) {
    throw new StatsValidationError("Unexpected empty value in sorted median array");
  }
  if (sorted.length % 2 === 1) {
    return upper;
  }
  const lower = sorted[mid - 1];
  if (lower === undefined) {
    throw new StatsValidationError("Unexpected empty value in sorted median array");
  }
  return (lower + upper) / 2;
}

/** Linear-interpolated quantile on a pre-sorted ascending array. */
function sortedQuantile(sorted: ArrayLike<number>, q: number): number {
  if (sorted.length === 0) {
    throw new StatsValidationError("Cannot compute quantile of an empty array");
  }
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const loVal = sorted[lo];
  const hiVal = sorted[hi];
  if (loVal === undefined || hiVal === undefined) {
    throw new StatsValidationError("Quantile index out of bounds");
  }
  if (lo === hi) {
    return loVal;
  }
  const weight = pos - lo;
  return loVal * (1 - weight) + hiVal * weight;
}

function resampleMedian(
  samples: readonly number[],
  rng: () => number,
  scratch: Float64Array,
): number {
  const n = samples.length;
  for (let i = 0; i < n; i++) {
    const idx = Math.floor(rng() * n);
    const val = samples[idx];
    if (val === undefined) {
      throw new StatsValidationError("Bootstrap resample index out of bounds");
    }
    scratch[i] = val;
  }
  scratch.sort();
  const mid = Math.floor(n / 2);
  const upper = scratch[mid];
  if (upper === undefined) {
    throw new StatsValidationError("Bootstrap scratch array empty");
  }
  if (n % 2 === 1) {
    return upper;
  }
  const lower = scratch[mid - 1];
  if (lower === undefined) {
    throw new StatsValidationError("Bootstrap scratch array empty");
  }
  return (lower + upper) / 2;
}

/**
 * Computes relative median effect size `median(head) / median(base) - 1`
 * and a deterministic seeded percentile bootstrap confidence interval.
 */
export function computeMedianRatioEffect(
  base: readonly number[],
  head: readonly number[],
  options: BootstrapOptions = {},
): EffectSizeResult {
  const minSamples = options.minSamples ?? MIN_SAMPLE_SIZE;
  const iterations = options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;

  validateSamples(base, "base", minSamples);
  validateSamples(head, "head", minSamples);

  if (!Number.isInteger(iterations) || iterations < 100) {
    throw new StatsValidationError(
      `bootstrap iterations must be an integer >= 100, received ${iterations}`,
    );
  }
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new StatsValidationError(`confidence must be in (0, 1), received ${confidence}`);
  }
  if (!Number.isInteger(seed)) {
    throw new StatsValidationError(`seed must be an integer, received ${seed}`);
  }

  for (let i = 0; i < base.length; i++) {
    const v = base[i];
    if (v === undefined || v <= 0) {
      throw new StatsValidationError(
        `base[${i}] must be > 0 for median ratio effect size, received ${String(v)}`,
      );
    }
  }
  for (let i = 0; i < head.length; i++) {
    const v = head[i];
    if (v === undefined || v <= 0) {
      throw new StatsValidationError(
        `head[${i}] must be > 0 for median ratio effect size, received ${String(v)}`,
      );
    }
  }

  const baseMedian = median(base);
  const headMedian = median(head);
  const estimate = headMedian / baseMedian - 1;

  const rng = createSeededRng(seed);
  const baseScratch = new Float64Array(base.length);
  const headScratch = new Float64Array(head.length);
  const bootEffects = new Float64Array(iterations);

  for (let b = 0; b < iterations; b++) {
    const bMed = resampleMedian(base, rng, baseScratch);
    const hMed = resampleMedian(head, rng, headScratch);
    bootEffects[b] = hMed / bMed - 1;
  }

  bootEffects.sort();

  const tail = (1 - confidence) / 2;
  const ciLower = sortedQuantile(bootEffects, tail);
  const ciUpper = sortedQuantile(bootEffects, 1 - tail);

  return {
    baseMedian,
    headMedian,
    estimate,
    changePct: estimate * 100,
    ciLower,
    ciUpper,
    ciLowerPct: ciLower * 100,
    ciUpperPct: ciUpper * 100,
    iterations,
    seed,
  };
}
