import { StatsValidationError } from "./validation.js";

export interface ClopperPearsonInterval {
  successes: number;
  trials: number;
  confidence: number;
  rate: number;
  lower: number;
  upper: number;
}

function buildLogFactorials(n: number): Float64Array {
  const table = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) {
    table[i] = (table[i - 1] ?? 0) + Math.log(i);
  }
  return table;
}

/** Computes exact Binomial CDF P(X <= k | X ~ Binomial(n, p)) via log-factorials. */
function binomialCdf(k: number, n: number, p: number, logFact: Float64Array): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;

  const logFactN = logFact[n] ?? 0;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);

  let sum = 0;
  for (let j = 0; j <= k; j++) {
    const logCoeff = logFactN - (logFact[j] ?? 0) - (logFact[n - j] ?? 0);
    sum += Math.exp(logCoeff + j * logP + (n - j) * logQ);
  }
  return Math.min(1, Math.max(0, sum));
}

/**
 * Exact two-sided Clopper-Pearson binomial confidence interval for `successes / trials`.
 * Solves `P(X >= k | p_lo) = alpha / 2` and `P(X <= k | p_hi) = alpha / 2` directly
 * from the Binomial CDF via bisection.
 */
export function clopperPearsonInterval(
  successes: number,
  trials: number,
  confidence = 0.95,
): ClopperPearsonInterval {
  if (!Number.isInteger(trials) || trials < 1) {
    throw new StatsValidationError(`trials must be an integer >= 1, received ${trials}`);
  }
  if (!Number.isInteger(successes) || successes < 0 || successes > trials) {
    throw new StatsValidationError(
      `successes must be an integer in [0, ${trials}], received ${successes}`,
    );
  }
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new StatsValidationError(
      `confidence must be a finite number in (0, 1), received ${confidence}`,
    );
  }

  const halfAlpha = (1 - confidence) / 2;
  const rate = successes / trials;
  const logFact = buildLogFactorials(trials);

  let lower: number;
  if (successes === 0) {
    lower = 0;
  } else if (successes === trials) {
    lower = Math.pow(halfAlpha, 1 / trials);
  } else {
    let lo = 0;
    let hi = rate;
    for (let iter = 0; iter < 80; iter++) {
      const mid = (lo + hi) * 0.5;
      // Upper tail P(X >= k) = 1 - P(X <= k - 1) is strictly increasing in p.
      const upperTail = 1 - binomialCdf(successes - 1, trials, mid, logFact);
      if (upperTail < halfAlpha) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lower = (lo + hi) * 0.5;
  }

  let upper: number;
  if (successes === trials) {
    upper = 1;
  } else if (successes === 0) {
    upper = 1 - Math.pow(halfAlpha, 1 / trials);
  } else {
    let lo = rate;
    let hi = 1;
    for (let iter = 0; iter < 80; iter++) {
      const mid = (lo + hi) * 0.5;
      // Lower tail P(X <= k) is strictly decreasing in p.
      const lowerTail = binomialCdf(successes, trials, mid, logFact);
      if (lowerTail > halfAlpha) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    upper = (lo + hi) * 0.5;
  }

  return {
    successes,
    trials,
    confidence,
    rate,
    lower: Math.max(0, Math.min(rate, lower)),
    upper: Math.min(1, Math.max(rate, upper)),
  };
}
