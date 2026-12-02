const TWO_OVER_SQRT_PI = 2 / Math.sqrt(Math.PI);
const ONE_OVER_SQRT_PI = 1 / Math.sqrt(Math.PI);

/**
 * Computes erf(x) for 0 <= x < 2.5 via Maclaurin series to IEEE-754 double precision.
 * All intermediate terms are bounded and converge within ~30 iterations.
 */
function erfSeries(x: number): number {
  const x2 = x * x;
  let term = x;
  let sum = x;
  for (let k = 1; k <= 60; k++) {
    term *= -x2 / k;
    const delta = term / (2 * k + 1);
    sum += delta;
    if (Math.abs(delta) <= Math.abs(sum) * 1e-16) {
      break;
    }
  }
  return TWO_OVER_SQRT_PI * sum;
}

/**
 * Computes erfc(x) for x >= 2.5 via Legendre's continued fraction for Gamma(1/2, x^2)
 * evaluated with the modified Lentz method.
 */
function erfcContinuedFraction(x: number): number {
  if (x >= 27) {
    return 0;
  }
  const tiny = 1e-300;
  let f = x;
  let c = f;
  let d = 0;

  for (let k = 1; k <= 200; k++) {
    const a = k * 0.5;
    d = x + a * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = x + a / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) <= 1e-15) {
      break;
    }
  }

  return (Math.exp(-x * x) * ONE_OVER_SQRT_PI) / f;
}

/** Complementary error function erfc(x) accurate to ~1e-15 across all real numbers. */
export function erfc(x: number): number {
  if (x < 0) {
    return 2 - erfc(-x);
  }
  if (x === 0) {
    return 1;
  }
  if (x < 2.5) {
    return Math.max(0, 1 - erfSeries(x));
  }
  return Math.max(0, erfcContinuedFraction(x));
}

/**
 * Two-sided standard normal p-value: P(|Z| >= |z|) = erfc(|z| / sqrt(2)).
 */
export function twoSidedNormalPValue(z: number): number {
  const absZ = Math.abs(z);
  if (absZ === 0) {
    return 1;
  }
  const p = erfc(absZ / Math.SQRT2);
  return Math.min(1, Math.max(0, p));
}
