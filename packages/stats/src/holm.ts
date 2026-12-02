import { validatePValue } from "./validation.js";

/**
 * Applies the Holm-Bonferroni step-down procedure to control family-wise error rate.
 * Returns adjusted p-values in the original input order, clamped to [0, 1].
 */
export function holmBonferroni(pValues: readonly number[]): number[] {
  const m = pValues.length;
  if (m === 0) {
    return [];
  }

  for (let i = 0; i < m; i++) {
    const p = pValues[i];
    if (p === undefined) continue;
    validatePValue(p, `pValues[${i}]`);
  }

  const indexed = pValues.map((p, idx) => ({ p, idx }));
  indexed.sort((a, b) => a.p - b.p);

  const adjusted = new Array<number>(m);
  let runningMax = 0;

  for (let rank = 0; rank < m; rank++) {
    const item = indexed[rank];
    if (item === undefined) continue;
    const rawAdjusted = (m - rank) * item.p;
    runningMax = Math.min(1, Math.max(runningMax, rawAdjusted));
    adjusted[item.idx] = runningMax;
  }

  return adjusted;
}
