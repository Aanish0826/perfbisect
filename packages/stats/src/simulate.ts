import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareBenchmarks } from "./decision.js";
import { createSeededRng, sampleNormal } from "./prng.js";

type NoiseModel =
  | { kind: "normal"; label: string; cvPct: number; sd: number }
  | { kind: "lognormal"; label: string; cvPct: number; sigmaLn: number }
  | { kind: "bimodal"; label: string; cvPct: number }
  | { kind: "drifting_interleaved"; label: string; cvPct: number; driftPerRoundPct: number };

interface ScenarioResult {
  noiseLabel: string;
  cvPct: number;
  slowdownPct: number;
  trials: number;
  rawPCount: number;
  rawPRate: number;
  rawPUpper95: number;
  regressionCount: number;
  regressionRate: number;
  regressionUpper95: number;
  meanMedianChangePct: number;
}

interface DriftComparisonRow {
  driftPerRoundPct: number;
  nonInterleavedFpr: number;
  nonInterleavedUpper95: number;
  nonInterleavedMeanChangePct: number;
  interleavedFpr: number;
  interleavedUpper95: number;
  interleavedMeanChangePct: number;
}

const TRIALS_AA = 1000;
const TRIALS_POWER = 400;
const SAMPLES = 30;
const ALPHA = 0.01;
const THRESHOLD_PCT = 5;
const BOOTSTRAP_ITERATIONS = 500;
const BASE_SEED = 20261202;

/**
 * Exact two-sided 95% Clopper-Pearson confidence interval upper bound for k/n successes.
 * Uses the exact binomial CDF (with log-factorials) and bisection.
 */
function clopperPearsonUpper95(k: number, n: number): number {
  const halfAlpha = 0.025;
  if (k >= n) {
    return 1;
  }
  if (k <= 0) {
    return 1 - Math.pow(halfAlpha, 1 / n);
  }

  const logFact = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) {
    logFact[i] = (logFact[i - 1] ?? 0) + Math.log(i);
  }
  const logFactN = logFact[n] ?? 0;

  const binomCdf = (p: number): number => {
    const logP = Math.log(p);
    const logQ = Math.log(1 - p);
    let sum = 0;
    for (let j = 0; j <= k; j++) {
      const logCoeff = logFactN - (logFact[j] ?? 0) - (logFact[n - j] ?? 0);
      sum += Math.exp(logCoeff + j * logP + (n - j) * logQ);
    }
    return sum;
  };

  let lo = k / n;
  let hi = 1;
  for (let iter = 0; iter < 64; iter++) {
    const mid = (lo + hi) * 0.5;
    if (binomCdf(mid) > halfAlpha) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) * 0.5;
}

function sampleBaseValue(
  model: Exclude<NoiseModel, { kind: "drifting_interleaved" }>,
  rng: () => number,
): number {
  if (model.kind === "normal") {
    return Math.max(0.1, 100 + sampleNormal(rng, 0, model.sd));
  }
  if (model.kind === "lognormal") {
    return 100 * Math.exp(sampleNormal(rng, 0, model.sigmaLn));
  }
  // Bimodal: 75% N(100, 2^2), 25% N(112, 3^2) => mean=103.0, sd=5.6789, CV=5.51%
  if (rng() < 0.75) {
    return Math.max(0.1, 100 + sampleNormal(rng, 0, 2));
  }
  return Math.max(0.1, 112 + sampleNormal(rng, 0, 3));
}

function generateSamples(
  model: NoiseModel,
  slowdownPct: number,
  rng: () => number,
  interleaved = true,
): { baseSamples: number[]; headSamples: number[] } {
  const multiplier = 1 + slowdownPct / 100;
  const baseSamples: number[] = [];
  const headSamples: number[] = [];

  if (model.kind !== "drifting_interleaved") {
    for (let i = 0; i < SAMPLES; i++) {
      baseSamples.push(sampleBaseValue(model, rng));
      headSamples.push(sampleBaseValue(model, rng) * multiplier);
    }
    return { baseSamples, headSamples };
  }

  const sd = model.cvPct; // mean = 100, so sd = cvPct
  if (interleaved) {
    for (let round = 0; round < SAMPLES; round++) {
      const baseDrift = 1 + (2 * round * model.driftPerRoundPct) / 100;
      const headDrift = 1 + ((2 * round + 1) * model.driftPerRoundPct) / 100;
      baseSamples.push(Math.max(0.1, (100 + sampleNormal(rng, 0, sd)) * baseDrift));
      headSamples.push(Math.max(0.1, (100 + sampleNormal(rng, 0, sd)) * multiplier * headDrift));
    }
  } else {
    for (let i = 0; i < SAMPLES; i++) {
      const baseDrift = 1 + (i * model.driftPerRoundPct) / 100;
      baseSamples.push(Math.max(0.1, (100 + sampleNormal(rng, 0, sd)) * baseDrift));
    }
    for (let i = 0; i < SAMPLES; i++) {
      const headDrift = 1 + ((SAMPLES + i) * model.driftPerRoundPct) / 100;
      headSamples.push(Math.max(0.1, (100 + sampleNormal(rng, 0, sd)) * multiplier * headDrift));
    }
  }

  return { baseSamples, headSamples };
}

function runScenario(
  model: NoiseModel,
  slowdownPct: number,
  trials: number,
  seedOffset: number,
): ScenarioResult {
  const rng = createSeededRng(BASE_SEED + seedOffset);
  let rawPCount = 0;
  let regressionCount = 0;
  let sumChangePct = 0;

  for (let t = 0; t < trials; t++) {
    const { baseSamples, headSamples } = generateSamples(model, slowdownPct, rng);
    const report = compareBenchmarks(
      [
        {
          name: "bench",
          unit: "ms",
          direction: "lower_is_better",
          baseSamples,
          headSamples,
        },
      ],
      {
        alpha: ALPHA,
        thresholdPct: THRESHOLD_PCT,
        bootstrapIterations: BOOTSTRAP_ITERATIONS,
        seed: BASE_SEED + seedOffset * 10000 + t,
      },
    );

    const bench = report.benchmarks[0];
    if (bench === undefined) continue;
    if (bench.mannWhitney.pValue < ALPHA) {
      rawPCount++;
    }
    if (bench.verdict === "regression") {
      regressionCount++;
    }
    sumChangePct += bench.effect.changePct;
  }

  return {
    noiseLabel: model.label,
    cvPct: model.cvPct,
    slowdownPct,
    trials,
    rawPCount,
    rawPRate: rawPCount / trials,
    rawPUpper95: clopperPearsonUpper95(rawPCount, trials),
    regressionCount,
    regressionRate: regressionCount / trials,
    regressionUpper95: clopperPearsonUpper95(regressionCount, trials),
    meanMedianChangePct: sumChangePct / trials,
  };
}

function runDriftComparison(driftPerRoundPct: number, seedOffset: number): DriftComparisonRow {
  const rngNonInt = createSeededRng(BASE_SEED + seedOffset);
  const rngInt = createSeededRng(BASE_SEED + seedOffset);
  const model: NoiseModel = {
    kind: "drifting_interleaved",
    label: `Drifting (+${driftPerRoundPct.toFixed(1)}%/round)`,
    cvPct: 3.0,
    driftPerRoundPct,
  };

  let nonIntRegressions = 0;
  let nonIntSumChange = 0;
  let intRegressions = 0;
  let intSumChange = 0;

  for (let t = 0; t < TRIALS_POWER; t++) {
    const nonInt = generateSamples(model, 0, rngNonInt, false);
    const int = generateSamples(model, 0, rngInt, true);

    const rNonInt = compareBenchmarks(
      [
        {
          name: "bench",
          unit: "ms",
          direction: "lower_is_better",
          baseSamples: nonInt.baseSamples,
          headSamples: nonInt.headSamples,
        },
      ],
      {
        alpha: ALPHA,
        thresholdPct: THRESHOLD_PCT,
        bootstrapIterations: BOOTSTRAP_ITERATIONS,
        seed: BASE_SEED + seedOffset * 10000 + t,
      },
    );
    const rInt = compareBenchmarks(
      [
        {
          name: "bench",
          unit: "ms",
          direction: "lower_is_better",
          baseSamples: int.baseSamples,
          headSamples: int.headSamples,
        },
      ],
      {
        alpha: ALPHA,
        thresholdPct: THRESHOLD_PCT,
        bootstrapIterations: BOOTSTRAP_ITERATIONS,
        seed: BASE_SEED + seedOffset * 10000 + t,
      },
    );

    const bNonInt = rNonInt.benchmarks[0];
    const bInt = rInt.benchmarks[0];
    if (bNonInt !== undefined) {
      if (bNonInt.verdict === "regression") nonIntRegressions++;
      nonIntSumChange += bNonInt.effect.changePct;
    }
    if (bInt !== undefined) {
      if (bInt.verdict === "regression") intRegressions++;
      intSumChange += bInt.effect.changePct;
    }
  }

  return {
    driftPerRoundPct,
    nonInterleavedFpr: nonIntRegressions / TRIALS_POWER,
    nonInterleavedUpper95: clopperPearsonUpper95(nonIntRegressions, TRIALS_POWER),
    nonInterleavedMeanChangePct: nonIntSumChange / TRIALS_POWER,
    interleavedFpr: intRegressions / TRIALS_POWER,
    interleavedUpper95: clopperPearsonUpper95(intRegressions, TRIALS_POWER),
    interleavedMeanChangePct: intSumChange / TRIALS_POWER,
  };
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

function rateWithUpperBound(rate: number, upper95: number): string {
  return `${pct(rate)} (<= ${pct(upper95)})`;
}

function signedPct(val: number): string {
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

function main(): void {
  const startMs = Date.now();

  const models: readonly NoiseModel[] = [
    { kind: "normal", label: "Normal (mean=100, sd=4)", cvPct: 4.0, sd: 4 },
    {
      kind: "lognormal",
      label: "Lognormal (med=100, sigma_ln=0.05)",
      cvPct: Math.sqrt(Math.exp(0.05 * 0.05) - 1) * 100,
      sigmaLn: 0.05,
    },
    {
      kind: "bimodal",
      label: "Bimodal (75% N(100,2), 25% N(112,3))",
      cvPct: (Math.sqrt(32.25) / 103) * 100,
    },
    {
      kind: "drifting_interleaved",
      label: "Drifting (+0.5%/round, interleaved)",
      cvPct: 3.0,
      driftPerRoundPct: 0.5,
    },
  ];

  const aaResults: ScenarioResult[] = models.map((m, idx) =>
    runScenario(m, 0, TRIALS_AA, 100 + idx),
  );

  const slowdowns = [3, 5, 10, 25];
  const powerResults: ScenarioResult[] = [];
  let offset = 200;
  for (const m of models) {
    for (const s of slowdowns) {
      powerResults.push(runScenario(m, s, TRIALS_POWER, offset++));
    }
  }

  const cvLevels = [2, 5, 10, 20];
  const cvSlowdowns = [5, 10, 25];
  const cvSweepResults: ScenarioResult[] = [];
  let cvOffset = 400;
  for (const cv of cvLevels) {
    const model: NoiseModel = {
      kind: "normal",
      label: `Normal (mean=100, sd=${cv})`,
      cvPct: cv,
      sd: cv,
    };
    for (const s of cvSlowdowns) {
      cvSweepResults.push(runScenario(model, s, TRIALS_POWER, cvOffset++));
    }
  }

  const driftRates = [0, 0.2, 0.5, 1.0];
  const driftRows = driftRates.map((d, idx) => runDriftComparison(d, 600 + idx));

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);

  const lines: string[] = [
    "# Statistical Engine Simulation Report",
    "",
    "This report is generated by running `npm run simulate` ([simulate.ts](../packages/stats/src/simulate.ts)). All values below are directly measured from seeded Monte Carlo trials.",
    "",
    "All distributions in this document are synthetic noise models; real-machine noise is measured in the evaluation phase.",
    "",
    "## Method, Assumptions & Caveats",
    "",
    `- **A/A trials per noise model**: ${TRIALS_AA}`,
    `- **Power & drift trials per scenario**: ${TRIALS_POWER}`,
    `- **Samples per commit ($N$)**: ${SAMPLES}`,
    `- **Significance level ($\\alpha$)**: ${ALPHA}`,
    `- **Minimum practical threshold**: ${THRESHOLD_PCT}%`,
    `- **Bootstrap iterations**: ${BOOTSTRAP_ITERATIONS} (95% percentile CI)`,
    `- **PRNG seed base**: \`${BASE_SEED}\` (Mulberry32)`,
    `- **Node runtime**: \`${process.version}\` (${process.platform}/${process.arch})`,
    `- **Simulation wall time**: ${elapsedSec} s`,
    "",
    "### Normal Approximation Caveat",
    "",
    "PerfBisect computes two-sided Mann-Whitney U p-values via the **asymptotic normal approximation** (with average tie-ranking, tie variance correction, and 0.5 continuity correction). The normal approximation is less accurate for small samples ($n < 10$ per group). The low-level `@perfbisect/stats` package enforces a minimum floor of `MIN_SAMPLE_SIZE = 5` for API callers, while repository `perfbisect.yml` configuration (Phase 2) enforces `samples >= 10`.",
    "",
    "### Decision Rule Evaluated",
    "",
    "A comparison is classified as `regression` (for `lower_is_better`) only when all three hold:",
    "",
    "1. Holm-adjusted Mann-Whitney U two-sided $p < \\alpha$",
    "2. Median ratio change $\\ge \\text{threshold\\_pct}$ ($\\text{median}(\\text{head}) / \\text{median}(\\text{base}) - 1 \\ge 0.05$)",
    "3. 95% bootstrap confidence interval excludes $0$ (`ciLower > 0`)",
    "",
    "## 1. A/A Empirical False-Positive Rate (0% Injected Change)",
    "",
    `Measured across ${TRIALS_AA} A/A trials per distribution. Each observed rate is accompanied by its exact two-sided **95% Clopper-Pearson upper bound** in parentheses (for 0/${TRIALS_AA}, the upper bound is ${pct(clopperPearsonUpper95(0, TRIALS_AA))}):`,
    "",
    "| Noise Distribution | CV | Trials | Raw $p < \\alpha$ (95% CP Upper) | PerfBisect Regression FPR (95% CP Upper) | Mean Observed Change |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...aaResults.map(
      (r) =>
        `| ${r.noiseLabel} | ${r.cvPct.toFixed(2)}% | ${r.trials} | ${rateWithUpperBound(r.rawPRate, r.rawPUpper95)} | ${rateWithUpperBound(r.regressionRate, r.regressionUpper95)} | ${signedPct(r.meanMedianChangePct)} |`,
    ),
    "",
    "## 2. Detection Power Across Noise Models",
    "",
    "Note: A 3% slowdown is intentionally below the 5% `threshold_pct` gate, so its detection rate measures how often noisy samples exceed the 5% gate rather than target recall.",
    "",
    "| Noise Distribution | CV | Slowdown | Trials | Raw $p < \\alpha$ Rate | PerfBisect Detection Power | Mean Observed Change |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...powerResults.map(
      (r) =>
        `| ${r.noiseLabel} | ${r.cvPct.toFixed(2)}% | +${r.slowdownPct}% | ${r.trials} | ${pct(r.rawPRate)} | ${pct(r.regressionRate)} | ${signedPct(r.meanMedianChangePct)} |`,
    ),
    "",
    "## 3. Noise-Level Sweep for Power (Normal Noise, $N = 30$)",
    "",
    "Power across increasing coefficient of variation (CV = 2%, 5%, 10%, 20% under `Normal(100, sd)` with `sd = CV`) at +5%, +10%, and +25% true slowdowns:",
    "",
    "| Noise CV | Slowdown | Trials | Raw $p < \\alpha$ Rate | PerfBisect Detection Power | Mean Observed Change |",
    "| ---: | ---: | ---: | ---: | ---: | ---: |",
    ...cvSweepResults.map(
      (r) =>
        `| ${r.cvPct.toFixed(0)}% | +${r.slowdownPct}% | ${r.trials} | ${pct(r.rawPRate)} | ${pct(r.regressionRate)} | ${signedPct(r.meanMedianChangePct)} |`,
    ),
    "",
    "## 4. Illustrative Example: Interleaving vs. Sequential Execution Under Synthetic Linear Drift",
    "",
    "This is an **illustration** under a specific synthetic linear drift model (constant $+d\\%$ per round across $2N = 60$ sequential rounds with `Normal(100, 3)` per-round noise, `CV = 3.00%`, true difference = `0%`), not a general claim about all real-world machine drift patterns:",
    "",
    "- **Non-interleaved**: all 30 `base` rounds run first, followed by all 30 `head` rounds.",
    "- **Interleaved**: `base` and `head` alternate each round (`base, head, base, head, ...`).",
    "",
    "| Drift Rate / Round | Non-Interleaved FPR (95% CP Upper) | Non-Interleaved Mean Change | Interleaved FPR (95% CP Upper) | Interleaved Mean Change |",
    "| ---: | ---: | ---: | ---: | ---: |",
    ...driftRows.map(
      (d) =>
        `| +${d.driftPerRoundPct.toFixed(1)}%/round | ${rateWithUpperBound(d.nonInterleavedFpr, d.nonInterleavedUpper95)} | ${signedPct(d.nonInterleavedMeanChangePct)} | ${rateWithUpperBound(d.interleavedFpr, d.interleavedUpper95)} | ${signedPct(d.interleavedMeanChangePct)} |`,
    ),
    "",
  ];

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const outPath = path.resolve(currentDir, "..", "..", "..", "docs", "stats.md");
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, lines.join("\n"), "utf8");
  console.log(`Wrote measured simulation report to ${outPath} in ${elapsedSec}s`);
}

main();
