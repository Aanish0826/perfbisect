import { twoSidedNormalPValue } from "./normal.js";
import type { MannWhitneyResult } from "./types.js";
import { MIN_SAMPLE_SIZE, validateSamples } from "./validation.js";

interface RankedEntry {
  value: number;
  group: 0 | 1;
}

/**
 * Two-sided Mann-Whitney U test using the asymptotic normal approximation with
 * average tie-ranking, tie variance correction, and 0.5 continuity correction.
 *
 * Note: The asymptotic normal approximation is less accurate for small samples
 * (e.g. n < 10 per group). This function enforces `MIN_SAMPLE_SIZE` (5) as a
 * low-level floor, while `perfbisect.yml` (Phase 2) requires `samples >= 10`.
 */
export function mannWhitneyU(
  base: readonly number[],
  head: readonly number[],
  minSamples: number = MIN_SAMPLE_SIZE,
): MannWhitneyResult {
  validateSamples(base, "base", minSamples);
  validateSamples(head, "head", minSamples);

  const n1 = base.length;
  const n2 = head.length;
  const total = n1 + n2;

  const combined: RankedEntry[] = new Array<RankedEntry>(total);
  for (let i = 0; i < n1; i++) {
    const val = base[i];
    if (val === undefined) continue;
    combined[i] = { value: val, group: 0 };
  }
  for (let j = 0; j < n2; j++) {
    const val = head[j];
    if (val === undefined) continue;
    combined[n1 + j] = { value: val, group: 1 };
  }

  combined.sort((a, b) => a.value - b.value);

  let rankSumBase = 0;
  let tieCorrectionSum = 0;
  let idx = 0;

  while (idx < total) {
    const current = combined[idx];
    if (current === undefined) break;

    let end = idx + 1;
    while (end < total) {
      const next = combined[end];
      if (next === undefined || next.value !== current.value) break;
      end++;
    }

    const tieCount = end - idx;
    const avgRank = (idx + 1 + end) / 2;

    if (tieCount > 1) {
      tieCorrectionSum += tieCount * tieCount * tieCount - tieCount;
    }

    for (let k = idx; k < end; k++) {
      const entry = combined[k];
      if (entry !== undefined && entry.group === 0) {
        rankSumBase += avgRank;
      }
    }

    idx = end;
  }

  const u1 = rankSumBase - (n1 * (n1 + 1)) / 2;
  const u2 = n1 * n2 - u1;
  const u = Math.min(u1, u2);
  const meanU = (n1 * n2) / 2;

  const tieFactor = total + 1 - tieCorrectionSum / (total * (total - 1));
  const variance = ((n1 * n2) / 12) * tieFactor;
  const stdU = variance <= 0 ? 0 : Math.sqrt(variance);

  let z = 0;
  if (stdU > 0) {
    const diff = Math.abs(u1 - meanU);
    z = diff > 0.5 ? (diff - 0.5) / stdU : 0;
  }

  const pValue = stdU === 0 ? 1 : twoSidedNormalPValue(z);

  return {
    u,
    u1,
    u2,
    n1,
    n2,
    meanU,
    stdU,
    tieCorrectionSum,
    z,
    pValue,
  };
}
