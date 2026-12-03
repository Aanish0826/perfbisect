export { clopperPearsonInterval, type ClopperPearsonInterval } from "./clopper-pearson.js";
export { computeMedianRatioEffect, median } from "./effect.js";
export { holmBonferroni } from "./holm.js";
export { mannWhitneyU } from "./mann-whitney.js";
export { erfc, twoSidedNormalPValue } from "./normal.js";
export { createSeededRng, sampleNormal } from "./prng.js";
export { compareBenchmarks } from "./decision.js";
export {
  DEFAULT_ALPHA,
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_BOOTSTRAP_SEED,
  DEFAULT_CONFIDENCE,
  DEFAULT_THRESHOLD_PCT,
  MIN_SAMPLE_SIZE,
  StatsValidationError,
  validatePValue,
  validateSamples,
} from "./validation.js";
export type {
  BenchmarkComparisonInput,
  BenchmarkDirection,
  BenchmarkVerdict,
  BootstrapOptions,
  CompareOptions,
  ComparisonReport,
  EffectSizeResult,
  MannWhitneyResult,
  Verdict,
} from "./types.js";
