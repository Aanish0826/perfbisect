import { describe, expect, it } from "vitest";
import { clopperPearsonInterval } from "../src/clopper-pearson.js";
import { StatsValidationError } from "../src/validation.js";

describe("Clopper-Pearson exact binomial confidence interval", () => {
  it("matches exact reference values from R binom.test / SciPy binomtest", () => {
    // 0 / 20 -> [0, 1 - 0.025^(1/20)] = [0, 0.168433...]
    const zero = clopperPearsonInterval(0, 20, 0.95);
    expect(zero.rate).toBe(0);
    expect(zero.lower).toBe(0);
    expect(zero.upper).toBeCloseTo(0.16843347, 6);

    // 20 / 20 -> [0.025^(1/20), 1] = [0.831566..., 1]
    const all = clopperPearsonInterval(20, 20, 0.95);
    expect(all.rate).toBe(1);
    expect(all.lower).toBeCloseTo(0.83156653, 6);
    expect(all.upper).toBe(1);

    // 5 / 20 -> R binom.test(5, 20): [0.08657147, 0.49104587]
    const quarter = clopperPearsonInterval(5, 20, 0.95);
    expect(quarter.rate).toBeCloseTo(0.25, 10);
    expect(quarter.lower).toBeCloseTo(0.08657147, 6);
    expect(quarter.upper).toBeCloseTo(0.49104587, 6);

    // 1 / 30 -> R binom.test(1, 30): [0.00084376, 0.17216948]
    const oneOfThirty = clopperPearsonInterval(1, 30, 0.95);
    expect(oneOfThirty.lower).toBeCloseTo(0.00084376, 6);
    expect(oneOfThirty.upper).toBeCloseTo(0.17216948, 6);

    // 18 / 20 -> R binom.test(18, 20): [0.68301729, 0.98765147]
    const eighteenOfTwenty = clopperPearsonInterval(18, 20, 0.95);
    expect(eighteenOfTwenty.lower).toBeCloseTo(0.68301729, 6);
    expect(eighteenOfTwenty.upper).toBeCloseTo(0.98765147, 6);

    // 99% interval for 5 / 20 -> P(X>=5 | p_lo) = 0.005, P(X<=5 | p_hi) = 0.005
    const ci99 = clopperPearsonInterval(5, 20, 0.99);
    expect(ci99.lower).toBeCloseTo(0.05833394, 6);
    expect(ci99.upper).toBeCloseTo(0.55976091, 6);
  });

  it("rejects invalid trials, successes, or confidence levels", () => {
    expect(() => clopperPearsonInterval(0, 0)).toThrowError(StatsValidationError);
    expect(() => clopperPearsonInterval(-1, 10)).toThrowError(StatsValidationError);
    expect(() => clopperPearsonInterval(11, 10)).toThrowError(StatsValidationError);
    expect(() => clopperPearsonInterval(1, 10, 1)).toThrowError(StatsValidationError);
    expect(() => clopperPearsonInterval(1, 10, 0)).toThrowError(StatsValidationError);
  });
});
