import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mannWhitneyU, twoSidedNormalPValue, erfc } from "../src/index.js";

describe("normal approximation helpers", () => {
  it("matches published standard normal two-sided quantiles", () => {
    expect(twoSidedNormalPValue(0)).toBe(1);
    expect(twoSidedNormalPValue(1.959963984540054)).toBeCloseTo(0.05, 12);
    expect(twoSidedNormalPValue(2.5758293035489004)).toBeCloseTo(0.01, 12);
    expect(twoSidedNormalPValue(3.2905267314919255)).toBeCloseTo(0.001, 12);
  });

  it("is continuous across the series / continued-fraction boundary at x = 2.5", () => {
    const left = erfc(2.4999999999);
    const right = erfc(2.5);
    expect(Math.abs(left - right)).toBeLessThan(1e-10);
  });
});

describe("mannWhitneyU reference vectors", () => {
  /**
   * Reference calculations follow the asymptotic normal approximation with
   * average tie-ranking, tie variance correction, and 0.5 continuity correction
   * (Siegel & Castellan 1988, Ch. 6; Zar 2010, Ch. 8; Hollander, Wolfe & Chicken 2014, Ch. 4).
   */

  it("Vector 1: unequal sizes, no ties (n1=5, n2=7)", () => {
    // Ranks of base: 1, 3, 5, 7, 9 => R1 = 25, U1 = 25 - 15 = 10, U2 = 25
    // N = 12, mu = 17.5, var = 35 * 13 / 12 = 455/12, z = 7 / sqrt(455/12)
    const res = mannWhitneyU([12, 15, 18, 21, 24], [14, 17, 20, 22, 25, 28, 30]);
    const expectedStd = Math.sqrt(455 / 12);
    const expectedZ = 7 / expectedStd;
    expect(res.u1).toBe(10);
    expect(res.u2).toBe(25);
    expect(res.u).toBe(10);
    expect(res.tieCorrectionSum).toBe(0);
    expect(res.stdU).toBeCloseTo(expectedStd, 12);
    expect(res.z).toBeCloseTo(expectedZ, 12);
    expect(res.pValue).toBeCloseTo(twoSidedNormalPValue(expectedZ), 12);
  });

  it("Vector 2: unequal sizes, complete separation (n1=6, n2=9)", () => {
    // R1 = 21, U1 = 0, U2 = 54, mu = 27, var = 54 * 16 / 12 = 72, z = 26.5 / sqrt(72)
    const res = mannWhitneyU([1, 2, 3, 4, 5, 6], [10, 11, 12, 13, 14, 15, 16, 17, 18]);
    const expectedStd = Math.sqrt(72);
    const expectedZ = 26.5 / expectedStd;
    expect(res.u1).toBe(0);
    expect(res.u2).toBe(54);
    expect(res.u).toBe(0);
    expect(res.stdU).toBeCloseTo(expectedStd, 12);
    expect(res.z).toBeCloseTo(expectedZ, 12);
    expect(res.pValue).toBeCloseTo(twoSidedNormalPValue(expectedZ), 12);
    expect(res.pValue).toBeLessThan(0.002);
  });

  it("Vector 3: equal sizes with moderate ties across both groups (n1=6, n2=6)", () => {
    // Ties: three 12s (24), two 15s (6), two 18s (6) => T = 36
    // R1 = 1 + 3 + 3 + 5 + 6.5 + 9.5 = 28 => U1 = 7, U2 = 29, mu = 18
    // var = (36/12) * (13 - 36/132) = 420/11, z = 10.5 / sqrt(420/11)
    const res = mannWhitneyU([10, 12, 12, 14, 15, 18], [12, 15, 16, 18, 20, 22]);
    const expectedStd = Math.sqrt(420 / 11);
    const expectedZ = 10.5 / expectedStd;
    expect(res.u1).toBe(7);
    expect(res.u2).toBe(29);
    expect(res.u).toBe(7);
    expect(res.tieCorrectionSum).toBe(36);
    expect(res.stdU).toBeCloseTo(expectedStd, 12);
    expect(res.z).toBeCloseTo(expectedZ, 12);
    expect(res.pValue).toBeCloseTo(twoSidedNormalPValue(expectedZ), 12);
  });

  it("Vector 4: unequal sizes with heavy ties (n1=7, n2=9)", () => {
    // Ties: three 1s (24), four 2s (60), five 3s (120), three 4s (24) => T = 228
    // R1 = 3*2 + 2*5.5 + 2*10 = 37 => U1 = 37 - 28 = 9, U2 = 54, mu = 31.5
    // var = (63/12) * (17 - 228/240) = 84.2625, z = 22 / sqrt(84.2625)
    const res = mannWhitneyU([1, 1, 1, 2, 2, 3, 3], [2, 2, 3, 3, 3, 4, 4, 4, 5]);
    const expectedStd = Math.sqrt(84.2625);
    const expectedZ = 22 / expectedStd;
    expect(res.u1).toBe(9);
    expect(res.u2).toBe(54);
    expect(res.u).toBe(9);
    expect(res.tieCorrectionSum).toBe(228);
    expect(res.stdU).toBeCloseTo(expectedStd, 12);
    expect(res.z).toBeCloseTo(expectedZ, 12);
    expect(res.pValue).toBeCloseTo(twoSidedNormalPValue(expectedZ), 12);
  });

  it("Vector 5: larger sample complete separation (n1=15, n2=15)", () => {
    const base = Array.from({ length: 15 }, (_, i) => i + 1);
    const head = Array.from({ length: 15 }, (_, i) => i + 16);
    // U1 = 0, U2 = 225, mu = 112.5, var = 225 * 31 / 12 = 581.25, z = 112 / sqrt(581.25)
    const res = mannWhitneyU(base, head);
    const expectedStd = Math.sqrt(581.25);
    const expectedZ = 112 / expectedStd;
    expect(res.u1).toBe(0);
    expect(res.u2).toBe(225);
    expect(res.stdU).toBeCloseTo(expectedStd, 12);
    expect(res.z).toBeCloseTo(expectedZ, 12);
    expect(res.pValue).toBeCloseTo(twoSidedNormalPValue(expectedZ), 12);
  });

  it("Vector 6: all values identical across both groups (total tie)", () => {
    const res = mannWhitneyU([5, 5, 5, 5, 5], [5, 5, 5, 5, 5, 5]);
    expect(res.u1).toBe(15);
    expect(res.u2).toBe(15);
    expect(res.tieCorrectionSum).toBe(1320);
    expect(res.stdU).toBe(0);
    expect(res.z).toBe(0);
    expect(res.pValue).toBe(1);
  });

  it("Vector 7: continuity correction clamps |U - mu| = 0.5 to z = 0, p = 1", () => {
    // Ranks of base: 1, 4, 5, 8, 9 => R1 = 27, U1 = 12, U2 = 13, mu = 12.5
    const res = mannWhitneyU([1, 4, 5, 8, 9], [2, 3, 6, 7, 10]);
    expect(res.u1).toBe(12);
    expect(res.u2).toBe(13);
    expect(res.z).toBe(0);
    expect(res.pValue).toBe(1);
  });
});

describe("mannWhitneyU property tests", () => {
  const sampleArb = fc.array(fc.integer({ min: -10_000, max: 10_000 }), {
    minLength: 5,
    maxLength: 60,
  });

  it("swapping groups yields identical p-value, z, and min U", () => {
    fc.assert(
      fc.property(sampleArb, sampleArb, (a, b) => {
        const ab = mannWhitneyU(a, b);
        const ba = mannWhitneyU(b, a);
        expect(ab.pValue).toBeCloseTo(ba.pValue, 14);
        expect(ab.z).toBeCloseTo(ba.z, 14);
        expect(ab.u).toBe(ba.u);
        expect(ab.u1).toBe(ba.u2);
      }),
      { numRuns: 200 },
    );
  });

  it("adding a constant shift to both groups leaves U, z, and p-value unchanged", () => {
    fc.assert(
      fc.property(
        sampleArb,
        sampleArb,
        fc.integer({ min: -100_000, max: 100_000 }),
        (a, b, shift) => {
          const orig = mannWhitneyU(a, b);
          const shifted = mannWhitneyU(
            a.map((v) => v + shift),
            b.map((v) => v + shift),
          );
          expect(shifted.u1).toBe(orig.u1);
          expect(shifted.u2).toBe(orig.u2);
          expect(shifted.z).toBeCloseTo(orig.z, 14);
          expect(shifted.pValue).toBeCloseTo(orig.pValue, 14);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("p-value is always finite and within [0, 1]", () => {
    fc.assert(
      fc.property(sampleArb, sampleArb, (a, b) => {
        const res = mannWhitneyU(a, b);
        expect(Number.isFinite(res.pValue)).toBe(true);
        expect(res.pValue).toBeGreaterThanOrEqual(0);
        expect(res.pValue).toBeLessThanOrEqual(1);
      }),
      { numRuns: 200 },
    );
  });

  it("identical samples yield p-value equal to 1", () => {
    fc.assert(
      fc.property(sampleArb, (a) => {
        const res = mannWhitneyU(a, [...a]);
        expect(res.z).toBe(0);
        expect(res.pValue).toBe(1);
      }),
      { numRuns: 150 },
    );
  });
});
