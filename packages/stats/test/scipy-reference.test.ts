import { describe, expect, it } from "vitest";
import { mannWhitneyU } from "../src/index.js";

interface ScipyReferenceCase {
  name: string;
  a: readonly number[];
  b: readonly number[];
  u1: number;
  u2: number;
  p: number;
}

// Generated externally with SciPy 1.18.1:
// mannwhitneyu(a, b, alternative="two-sided", use_continuity=True, method="asymptotic")
const cases: readonly ScipyReferenceCase[] = [
  {
    name: "separation_10_10",
    a: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    b: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    u1: 0,
    u2: 100,
    p: 0.00018267179110955002,
  },
  {
    name: "unequal_no_ties_7_10",
    a: [1.1, 2.3, 3.7, 4.2, 5.9, 6.4, 7.8],
    b: [2.9, 3.1, 8.5, 9.2, 10.4, 11.7, 12.3, 13.9, 14.1, 15.6],
    u1: 10,
    u2: 60,
    p: 0.016804604239087043,
  },
  {
    name: "heavy_ties_10_12",
    a: [1, 1, 2, 2, 2, 3, 3, 3, 3, 4],
    b: [2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 5],
    u1: 23.5,
    u2: 96.5,
    p: 0.014623335223877506,
  },
  {
    name: "overlap_8_8",
    a: [10.2, 11.5, 9.8, 12.1, 10.9, 11.1, 10.4, 11.8],
    b: [10.8, 12.4, 11.9, 13.0, 12.2, 11.6, 12.8, 13.4],
    u1: 8,
    u2: 56,
    p: 0.01358727306399339,
  },
  {
    name: "lognormal_ties_30_30",
    a: [
      105.1, 98.6, 106.7, 116.5, 97.7, 97.7, 117.1, 108.0, 95.4, 105.6, 95.5, 95.4, 102.4, 82.6,
      84.2, 94.5, 90.4, 103.2, 91.3, 86.8, 115.8, 97.8, 100.7, 86.7, 94.7, 101.1, 89.1, 103.8, 94.2,
      97.1,
    ],
    b: [
      98.9, 126.4, 104.9, 94.5, 114.0, 92.9, 107.2, 86.3, 91.9, 107.1, 113.0, 106.8, 103.8, 101.9,
      90.6, 97.7, 100.3, 116.7, 108.7, 88.0, 108.5, 101.0, 98.1, 111.6, 116.4, 115.2, 96.5, 101.8,
      108.5, 115.8,
    ],
    u1: 298.5,
    u2: 601.5,
    p: 0.025566924821611502,
  },
  {
    name: "aa_normal_25_35",
    a: [
      97.6, 99.07, 94.47, 94.02, 104.06, 106.78, 99.64, 105.02, 101.81, 96.77, 101.81, 107.69,
      99.82, 107.82, 86.9, 104.11, 100.44, 98.5, 100.46, 90.06, 98.9, 101.79, 107.39, 97.41, 95.96,
    ],
    b: [
      97.49, 104.58, 101.64, 97.35, 102.57, 100.49, 104.84, 96.49, 98.36, 98.04, 92.68, 101.48,
      101.31, 100.03, 98.83, 92.92, 97.9, 98.29, 95.99, 99.19, 102.02, 109.43, 100.87, 101.29,
      99.63, 90.41, 99.87, 100.3, 112.32, 99.04, 101.51, 99.83, 94.16, 105.71, 103.76,
    ],
    u1: 448,
    u2: 427,
    p: 0.8808091729127223,
  },
  {
    name: "rounded_ties_30_30",
    a: [
      103, 96, 106, 94, 102, 109, 96, 98, 100, 98, 94, 100, 96, 102, 96, 106, 97, 99, 103, 95, 101,
      105, 94, 101, 101, 103, 95, 95, 102, 101,
    ],
    b: [
      105, 105, 101, 105, 105, 101, 111, 106, 99, 107, 100, 107, 109, 101, 108, 106, 107, 112, 103,
      101, 100, 101, 104, 105, 105, 107, 104, 110, 103, 115,
    ],
    u1: 156,
    u2: 744,
    p: 0.000013337059874478984,
  },
];

describe("mannWhitneyU SciPy 1.18.1 reference vectors", () => {
  for (const tc of cases) {
    it(`matches SciPy for ${tc.name}`, () => {
      const forward = mannWhitneyU(tc.a, tc.b);
      const swapped = mannWhitneyU(tc.b, tc.a);

      expect(new Set([forward.u1, forward.u2])).toEqual(new Set([tc.u1, tc.u2]));
      expect(forward.u).toBe(Math.min(tc.u1, tc.u2));

      const absErr = Math.abs(forward.pValue - tc.p);
      const relErr = absErr / tc.p;
      expect(absErr <= 1e-9 || relErr <= 1e-7).toBe(true);

      expect(swapped.pValue).toBeCloseTo(forward.pValue, 14);
      expect(new Set([swapped.u1, swapped.u2])).toEqual(new Set([tc.u1, tc.u2]));
    });
  }
});
