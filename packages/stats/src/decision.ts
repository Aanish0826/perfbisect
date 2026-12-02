import { computeMedianRatioEffect } from "./effect.js";
import { holmBonferroni } from "./holm.js";
import { mannWhitneyU } from "./mann-whitney.js";
import type {
  BenchmarkComparisonInput,
  BenchmarkDirection,
  BenchmarkVerdict,
  CompareOptions,
  ComparisonReport,
  EffectSizeResult,
  Verdict,
} from "./types.js";
import { resolveCompareOptions, validateBenchmarkInput } from "./validation.js";

function classifyBenchmark(
  adjustedPValue: number,
  effect: EffectSizeResult,
  direction: BenchmarkDirection,
  alpha: number,
  thresholdPct: number,
): Verdict {
  if (adjustedPValue >= alpha) {
    return "no_change";
  }

  // Strictly positive or strictly negative CI excludes zero.
  const ciStrictlyPositive = effect.ciLower > 0;
  const ciStrictlyNegative = effect.ciUpper < 0;

  if (direction === "lower_is_better") {
    if (effect.changePct >= thresholdPct && ciStrictlyPositive) {
      return "regression";
    }
    if (-effect.changePct >= thresholdPct && ciStrictlyNegative) {
      return "improvement";
    }
    return "no_change";
  }

  // higher_is_better: decreases are regressions, increases are improvements.
  if (-effect.changePct >= thresholdPct && ciStrictlyNegative) {
    return "regression";
  }
  if (effect.changePct >= thresholdPct && ciStrictlyPositive) {
    return "improvement";
  }
  return "no_change";
}

/**
 * Compares multiple benchmarks between base and head samples using:
 * 1) Two-sided Mann-Whitney U test (ties + continuity correction),
 * 2) Median ratio effect size with seeded bootstrap CI,
 * 3) Holm-Bonferroni correction across benchmarks,
 * 4) Direction-aware regression/improvement decision rule.
 */
export function compareBenchmarks(
  benchmarks: readonly BenchmarkComparisonInput[],
  options: CompareOptions = {},
): ComparisonReport {
  const resolved = resolveCompareOptions(options);

  if (benchmarks.length === 0) {
    return {
      overallVerdict: "no_change",
      alpha: resolved.alpha,
      thresholdPct: resolved.thresholdPct,
      benchmarks: [],
    };
  }

  for (const benchmark of benchmarks) {
    validateBenchmarkInput(benchmark, resolved.minSamples);
  }

  const mwResults = benchmarks.map((b) =>
    mannWhitneyU(b.baseSamples, b.headSamples, resolved.minSamples),
  );
  const adjustedPValues = holmBonferroni(mwResults.map((r) => r.pValue));

  const results: BenchmarkVerdict[] = benchmarks.map((benchmark, idx) => {
    const mw = mwResults[idx];
    const adjustedP = adjustedPValues[idx];
    if (mw === undefined || adjustedP === undefined) {
      throw new Error(`Missing statistical result at benchmark index ${idx}`);
    }
    // Derive independent deterministic seed per benchmark.
    const benchmarkSeed = (resolved.seed + Math.imul(idx + 1, 0x9e3779b9)) >>> 0;
    const effect = computeMedianRatioEffect(benchmark.baseSamples, benchmark.headSamples, {
      iterations: resolved.bootstrapIterations,
      confidence: resolved.confidence,
      seed: benchmarkSeed,
      minSamples: resolved.minSamples,
    });

    const verdict = classifyBenchmark(
      adjustedP,
      effect,
      benchmark.direction,
      resolved.alpha,
      resolved.thresholdPct,
    );

    return {
      name: benchmark.name,
      unit: benchmark.unit,
      direction: benchmark.direction,
      mannWhitney: mw,
      adjustedPValue: adjustedP,
      effect,
      verdict,
    };
  });

  let overallVerdict: Verdict = "no_change";
  if (results.some((r) => r.verdict === "regression")) {
    overallVerdict = "regression";
  } else if (results.some((r) => r.verdict === "improvement")) {
    overallVerdict = "improvement";
  }

  return {
    overallVerdict,
    alpha: resolved.alpha,
    thresholdPct: resolved.thresholdPct,
    benchmarks: results,
  };
}
