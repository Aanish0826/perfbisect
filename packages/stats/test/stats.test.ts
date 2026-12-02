import { describe, expect, it } from "vitest";
import {
  StatsValidationError,
  compareBenchmarks,
  computeMedianRatioEffect,
  holmBonferroni,
  mannWhitneyU,
  median,
} from "../src/index.js";

describe("input validation", () => {
  it("rejects samples smaller than minimum size", () => {
    expect(() => mannWhitneyU([1, 2, 3, 4], [1, 2, 3, 4, 5])).toThrowError(StatsValidationError);
    expect(() => mannWhitneyU([1, 2, 3, 4, 5], [1, 2])).toThrowError(StatsValidationError);
  });

  it("rejects NaN, Infinity, and -Infinity", () => {
    expect(() => mannWhitneyU([1, 2, Number.NaN, 4, 5], [1, 2, 3, 4, 5])).toThrowError(
      StatsValidationError,
    );
    expect(() => mannWhitneyU([1, 2, 3, 4, 5], [1, 2, Infinity, 4, 5])).toThrowError(
      StatsValidationError,
    );
    expect(() => mannWhitneyU([1, 2, 3, 4, -Infinity], [1, 2, 3, 4, 5])).toThrowError(
      StatsValidationError,
    );
  });

  it("rejects non-positive samples in ratio effect size", () => {
    expect(() => computeMedianRatioEffect([0, 1, 2, 3, 4], [1, 2, 3, 4, 5])).toThrowError(
      StatsValidationError,
    );
    expect(() => computeMedianRatioEffect([1, 2, 3, 4, 5], [-1, 2, 3, 4, 5])).toThrowError(
      StatsValidationError,
    );
  });

  it("rejects invalid compareBenchmarks options", () => {
    expect(() =>
      compareBenchmarks([], {
        alpha: 1.5,
      }),
    ).toThrowError(StatsValidationError);
    expect(() =>
      compareBenchmarks([], {
        thresholdPct: -1,
      }),
    ).toThrowError(StatsValidationError);
  });
});

describe("median and bootstrap effect size", () => {
  it("computes odd and even medians accurately", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([10, 2, 8, 4])).toBe(6);
  });

  it("is deterministic for a fixed seed", () => {
    const base = [100, 102, 99, 101, 100, 98, 103, 100, 101, 99];
    const head = [110, 112, 109, 111, 110, 108, 113, 110, 111, 109];
    const r1 = computeMedianRatioEffect(base, head, { seed: 42, iterations: 1000 });
    const r2 = computeMedianRatioEffect(base, head, { seed: 42, iterations: 1000 });
    expect(r1).toEqual(r2);
    expect(r1.changePct).toBeCloseTo(10, 5);
    expect(r1.ciLowerPct).toBeGreaterThan(5);
    expect(r1.ciUpperPct).toBeLessThan(15);
  });
});

describe("holmBonferroni", () => {
  it("adjusts p-values monotonically in original order", () => {
    const adjusted = holmBonferroni([0.04, 0.001, 0.02, 0.5]);
    // Sorted: 0.001 (*4 = 0.004), 0.02 (*3 = 0.06), 0.04 (*2 = 0.08), 0.5 (*1 = 0.5)
    expect(adjusted[1]).toBeCloseTo(0.004, 12);
    expect(adjusted[2]).toBeCloseTo(0.06, 12);
    expect(adjusted[0]).toBeCloseTo(0.08, 12);
    expect(adjusted[3]).toBeCloseTo(0.5, 12);
  });

  it("enforces step-down monotonicity and clamps at 1", () => {
    const adjusted = holmBonferroni([0.01, 0.009, 0.6]);
    // Sorted: 0.009*3=0.027, 0.01*2=0.02 -> clamped up to 0.027, 0.6*1=0.6
    expect(adjusted[1]).toBeCloseTo(0.027, 12);
    expect(adjusted[0]).toBeCloseTo(0.027, 12);
    expect(adjusted[2]).toBeCloseTo(0.6, 12);
  });
});

describe("compareBenchmarks decision rule", () => {
  const base30 = Array.from({ length: 30 }, (_, i) => 100 + (i % 3) - 1);
  const headRegression = Array.from({ length: 30 }, (_, i) => 112 + (i % 3) - 1); // +12%
  const headTinyShift = Array.from({ length: 30 }, (_, i) => 102 + (i % 3) - 1); // +2% (< 5%)
  const headThroughputDrop = Array.from({ length: 30 }, (_, i) => 85 + (i % 3) - 1); // -15%

  it("flags regression for lower_is_better when p < alpha, change >= threshold, and CI excludes 0", () => {
    const report = compareBenchmarks([
      {
        name: "parse_json",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: base30,
        headSamples: headRegression,
      },
    ]);
    expect(report.overallVerdict).toBe("regression");
    expect(report.benchmarks[0]?.verdict).toBe("regression");
  });

  it("flags improvement symmetrically when direction is lower_is_better and latency drops", () => {
    const report = compareBenchmarks([
      {
        name: "parse_json",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: headRegression,
        headSamples: base30,
      },
    ]);
    expect(report.overallVerdict).toBe("improvement");
    expect(report.benchmarks[0]?.verdict).toBe("improvement");
  });

  it("flags regression when higher_is_better throughput drops >= threshold", () => {
    const report = compareBenchmarks([
      {
        name: "requests_per_sec",
        unit: "req/s",
        direction: "higher_is_better",
        baseSamples: base30,
        headSamples: headThroughputDrop,
      },
    ]);
    expect(report.overallVerdict).toBe("regression");
    expect(report.benchmarks[0]?.verdict).toBe("regression");
  });

  it("returns no_change when statistically significant change is below thresholdPct", () => {
    const report = compareBenchmarks(
      [
        {
          name: "parse_json",
          unit: "ms",
          direction: "lower_is_better",
          baseSamples: base30,
          headSamples: headTinyShift,
        },
      ],
      { thresholdPct: 5, alpha: 0.01 },
    );
    expect(report.benchmarks[0]?.adjustedPValue).toBeLessThan(0.01);
    expect(report.benchmarks[0]?.verdict).toBe("no_change");
    expect(report.overallVerdict).toBe("no_change");
  });

  it("returns no_change when CI includes zero despite point estimate crossing threshold", () => {
    // High variance in head makes CI span across 0 even if median differs
    const noisyBase = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
    const noisyHead = [50, 50, 50, 50, 106, 106, 106, 106, 106, 106];
    const report = compareBenchmarks(
      [
        {
          name: "noisy",
          unit: "ms",
          direction: "lower_is_better",
          baseSamples: noisyBase,
          headSamples: noisyHead,
        },
      ],
      { alpha: 0.5, thresholdPct: 5 },
    );
    expect(report.benchmarks[0]?.effect.ciLower).toBeLessThanOrEqual(0);
    expect(report.benchmarks[0]?.verdict).toBe("no_change");
  });

  it("applies Holm correction across multiple benchmarks", () => {
    // Single benchmark has p < 0.01, but with 5 benchmarks Holm multiplies by 5
    const bBase = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
    const bHead = [13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
    const single = compareBenchmarks([
      {
        name: "b1",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: bBase,
        headSamples: bHead,
      },
    ]);
    const multi = compareBenchmarks([
      {
        name: "b1",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: bBase,
        headSamples: bHead,
      },
      {
        name: "b2",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: base30,
        headSamples: base30,
      },
      {
        name: "b3",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: base30,
        headSamples: base30,
      },
    ]);
    expect(multi.benchmarks[0]?.adjustedPValue).toBeCloseTo(
      Math.min(1, (single.benchmarks[0]?.mannWhitney.pValue ?? 0) * 3),
      12,
    );
  });
});
