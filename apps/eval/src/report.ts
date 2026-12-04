import { writeFile } from "node:fs/promises";
import type { EnvironmentFingerprint } from "@perfbisect/shared";
import { aggregateEvalResults } from "./experiments.js";
import type { EvalRunStore } from "./store.js";
import type {
  AaSummary,
  BisectLengthSummary,
  EvalReportSummary,
  EvalRunMetadata,
  PowerEffectSummary,
} from "./types.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtPct(rate: number, digits = 1): string {
  return `${(rate * 100).toFixed(digits)}%`;
}

function fmtNum(val: number, digits = 2): string {
  return val.toFixed(digits);
}

function formatFingerprint(fp: EnvironmentFingerprint): string {
  const limits = fp.containerLimits
    ? `${fp.containerLimits.cpus} CPU, ${fp.containerLimits.memoryMb} MB RAM, ${fp.containerLimits.pidsLimit} PIDs`
    : "host limits";
  const image = fp.image ? `, image ${fp.image}` : "";
  return `${fp.runnerType} (${fp.os}/${fp.arch}, ${fp.cpuCores} cores, ${fp.cpuModel}${image}, ${limits})`;
}

function modeBannerLabel(meta: EvalRunMetadata): string {
  return meta.mode === "docker"
    ? "REAL DOCKER EVALUATION"
    : "SIMULATED EVALUATION (NOT REAL DOCKER DATA)";
}

function buildProvenanceRowMarkdown(meta: EvalRunMetadata, trials: number): string {
  return [
    `| Metadata | Value |`,
    `| --- | --- |`,
    `| Evaluation Mode | **${modeBannerLabel(meta)}** |`,
    `| Trials | ${trials} |`,
    `| Seed | ${meta.seed} |`,
    `| Date (UTC) | ${meta.updatedAt} |`,
    `| Git Commit | \`${meta.gitCommit.slice(0, 12)}\` |`,
    `| Node Version | ${meta.nodeVersion} |`,
    `| Docker Image | \`${meta.dockerImage}\` |`,
    `| Docker Image Digest | \`${meta.dockerImageDigest}\` |`,
    `| Fingerprint | ${formatFingerprint(meta.fingerprint)} |`,
  ].join("\n");
}

/** Generates standalone SVG chart for A/A False-Positive Rate with 95% Clopper-Pearson interval bars. */
export function renderFprSvgChart(aa: AaSummary, meta: EvalRunMetadata): string {
  const width = 640;
  const height = 280;
  const padL = 75;
  const padR = 40;
  const padT = 54;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxY = Math.max(
    0.15,
    aa.rawPFpr.upper * 1.15,
    aa.decisionFpr.upper * 1.15,
    meta.config.alpha * 3,
  );

  const yPos = (rate: number): number => padT + plotH - (rate / maxY) * plotH;
  const bars = [
    { label: `At alpha=${meta.config.alpha}`, ci: aa.rawPFpr, color: "#64748b" },
    { label: "Per-run decision rule", ci: aa.decisionFpr, color: "#0ea5e9" },
  ];

  const barElements = bars
    .map((bar, idx) => {
      const cx = padL + ((idx + 0.5) * plotW) / bars.length;
      const barW = 72;
      const yTop = yPos(bar.ci.rate);
      const yZero = yPos(0);
      const barH = Math.max(2, yZero - yTop);
      const yCiLo = yPos(bar.ci.lower);
      const yCiHi = yPos(bar.ci.upper);
      return [
        `<rect x="${(cx - barW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW}" height="${barH.toFixed(1)}" fill="${bar.color}" rx="4"/>`,
        `<line x1="${cx.toFixed(1)}" y1="${yCiHi.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yCiLo.toFixed(1)}" stroke="#0f172a" stroke-width="2"/>`,
        `<line x1="${(cx - 8).toFixed(1)}" y1="${yCiHi.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yCiHi.toFixed(1)}" stroke="#0f172a" stroke-width="2"/>`,
        `<line x1="${(cx - 8).toFixed(1)}" y1="${yCiLo.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yCiLo.toFixed(1)}" stroke="#0f172a" stroke-width="2"/>`,
        `<text x="${cx.toFixed(1)}" y="${(yCiHi - 8).toFixed(1)}" text-anchor="middle" font-size="11" fill="#0f172a">${fmtPct(bar.ci.rate, 1)} [${fmtPct(bar.ci.lower, 1)}, ${fmtPct(bar.ci.upper, 1)}]</text>`,
        `<text x="${cx.toFixed(1)}" y="${height - 20}" text-anchor="middle" font-size="12" fill="#334155">${escapeXml(bar.label)}</text>`,
      ].join("\n  ");
    })
    .join("\n  ");

  const alphaY = yPos(meta.config.alpha);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <text x="${padL}" y="24" font-size="14" font-weight="700" fill="#0f172a">${escapeXml(modeBannerLabel(meta))}: A/A False-Positive Rate (N=${aa.trials})</text>
  <text x="${padL}" y="40" font-size="11" fill="#475569">Exact 95% Clopper-Pearson intervals | seed=${meta.seed}</text>
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${alphaY.toFixed(1)}" x2="${width - padR}" y2="${alphaY.toFixed(1)}" stroke="#ef4444" stroke-dasharray="4 4"/>
  <text x="${width - padR}" y="${(alphaY - 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#ef4444">alpha=${meta.config.alpha}</text>
  ${barElements}
</svg>
`;
}

/** Generates standalone SVG chart for Recall vs Measured Effect Size with 95% Clopper-Pearson bars. */
export function renderRecallSvgChart(
  power: readonly PowerEffectSummary[],
  meta: EvalRunMetadata,
): string {
  const width = 680;
  const height = 320;
  const padL = 70;
  const padR = 35;
  const padT = 56;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxEffect = Math.max(35, ...power.map((p) => p.measuredEffectPct * 1.1));
  const xPos = (eff: number): number => padL + (Math.max(0, eff) / maxEffect) * plotW;
  const yPos = (rate: number): number => padT + plotH - rate * plotH;

  const points = power
    .map((p) => `${xPos(p.measuredEffectPct).toFixed(1)},${yPos(p.recall.rate).toFixed(1)}`)
    .join(" ");
  const mdeY = yPos(0.9);

  const markers = power
    .map((p) => {
      const cx = xPos(p.measuredEffectPct);
      const cy = yPos(p.recall.rate);
      const yLo = yPos(p.recall.lower);
      const yHi = yPos(p.recall.upper);
      return [
        `<line x1="${cx.toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="#0f172a" stroke-width="1.8"/>`,
        `<line x1="${(cx - 5).toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${(cx + 5).toFixed(1)}" y2="${yHi.toFixed(1)}" stroke="#0f172a" stroke-width="1.8"/>`,
        `<line x1="${(cx - 5).toFixed(1)}" y1="${yLo.toFixed(1)}" x2="${(cx + 5).toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="#0f172a" stroke-width="1.8"/>`,
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="#2563eb"/>`,
        `<text x="${cx.toFixed(1)}" y="${height - 20}" text-anchor="middle" font-size="11" fill="#334155">+${fmtNum(p.measuredEffectPct, 1)}%</text>`,
      ].join("\n  ");
    })
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <text x="${padL}" y="24" font-size="14" font-weight="700" fill="#0f172a">${escapeXml(modeBannerLabel(meta))}: Detection Recall vs Measured Effect Size</text>
  <text x="${padL}" y="40" font-size="11" fill="#475569">95% Clopper-Pearson intervals | threshold=${meta.config.thresholdPct}%, alpha=${meta.config.alpha}, seed=${meta.seed}</text>
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${mdeY.toFixed(1)}" x2="${width - padR}" y2="${mdeY.toFixed(1)}" stroke="#16a34a" stroke-dasharray="4 4"/>
  <text x="${width - padR}" y="${(mdeY - 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#16a34a">90% recall target</text>
  <polyline fill="none" stroke="#2563eb" stroke-width="2" points="${points}"/>
  ${markers}
</svg>
`;
}

/** Generates standalone SVG chart comparing bisect probe counts vs ceil(log2(n)). */
export function renderBisectSvgChart(
  bisect: readonly BisectLengthSummary[],
  meta: EvalRunMetadata,
): string {
  const width = 640;
  const height = 300;
  const padL = 70;
  const padR = 40;
  const padT = 56;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxProbes =
    Math.max(6, ...bisect.map((b) => Math.max(b.maxProbesUsed, b.ceilLog2N + 3))) * 1.15;
  const yPos = (val: number): number => padT + plotH - (val / maxProbes) * plotH;

  const groups = bisect
    .map((b, idx) => {
      const cx = padL + ((idx + 0.5) * plotW) / bisect.length;
      const barW = 24;
      const yAvg = yPos(b.avgProbesUsed);
      const yMax = yPos(b.maxProbesUsed);
      const yBound = yPos(b.ceilLog2N);
      const yZero = yPos(0);
      return [
        `<rect x="${(cx - barW - 3).toFixed(1)}" y="${yAvg.toFixed(1)}" width="${barW}" height="${Math.max(2, yZero - yAvg).toFixed(1)}" fill="#0ea5e9" rx="3"/>`,
        `<rect x="${(cx + 3).toFixed(1)}" y="${yMax.toFixed(1)}" width="${barW}" height="${Math.max(2, yZero - yMax).toFixed(1)}" fill="#6366f1" rx="3"/>`,
        `<line x1="${(cx - barW - 8).toFixed(1)}" y1="${yBound.toFixed(1)}" x2="${(cx + barW + 8).toFixed(1)}" y2="${yBound.toFixed(1)}" stroke="#f97316" stroke-width="2"/>`,
        `<text x="${cx.toFixed(1)}" y="${height - 20}" text-anchor="middle" font-size="11" fill="#334155">n=${b.length} (exact ${fmtPct(b.exactRate.rate, 0)})</text>`,
      ].join("\n  ");
    })
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <text x="${padL}" y="24" font-size="14" font-weight="700" fill="#0f172a">${escapeXml(modeBannerLabel(meta))}: Bisect Probe Counts vs ceil(log2(n))</text>
  <text x="${padL}" y="40" font-size="11" fill="#475569">Blue: avg probes | Indigo: max probes | Orange line: ceil(log2(n)) | seed=${meta.seed}</text>
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  ${groups}
</svg>
`;
}

/** Formats `REPORT.md` strictly from aggregated JSONL metrics and provenance metadata. */
export function buildEvaluationReportMarkdown(summary: EvalReportSummary): string {
  const { metadata: meta } = summary;
  const totalTrialsCount =
    (summary.aa?.trials ?? 0) +
    summary.power.reduce((s, p) => s + p.trials, 0) +
    summary.bisect.reduce((s, b) => s + b.trials, 0);

  const lines: string[] = [
    `# PerfBisect Evaluation Report — ${modeBannerLabel(meta)}`,
    "",
    meta.mode === "simulated"
      ? `> **SIMULATED RUN NOTICE**: All metrics below are **SIMULATED** (${meta.config.simulatedNoiseSource}). Do NOT present simulated numbers alongside or as real Docker numbers.`
      : `> **REAL DOCKER RUN**: Executed end-to-end inside isolated Docker containers on commit \`${meta.gitCommit.slice(0, 12)}\`.`,
    "",
    "## Run Provenance",
    "",
    buildProvenanceRowMarkdown(meta, totalTrialsCount),
    "",
  ];

  // Noise characterization (always included in every report when samples exist)
  lines.push("## 1. Noise Characterization", "");
  if (summary.noise !== null) {
    lines.push(
      buildProvenanceRowMarkdown(meta, summary.noise.totalSampleArrays),
      "",
      "| Metric | Measured Value |",
      "| --- | ---: |",
      `| Sample Arrays Collected | ${summary.noise.totalSampleArrays} |`,
      `| Total Baseline Measurements | ${summary.noise.totalSamplePoints} |`,
      `| Baseline Median Duration | ${fmtNum(summary.noise.medianBaselineMs, 3)} ms |`,
      `| Pooled Coefficient of Variation (CV) | ${fmtNum(summary.noise.pooledCvPct, 2)}% |`,
      `| Median Per-Array CV | ${fmtNum(summary.noise.medianSampleCvPct, 2)}% |`,
      `| Min / Max Per-Array CV | ${fmtNum(summary.noise.minSampleCvPct, 2)}% / ${fmtNum(summary.noise.maxSampleCvPct, 2)}% |`,
      "",
    );
  } else {
    lines.push("Not yet measured in this run.", "");
  }

  // A/A False-Positive Rate
  lines.push("## 2. A/A False-Positive Rate", "");
  if (summary.aa !== null) {
    const aa = summary.aa;
    lines.push(
      buildProvenanceRowMarkdown(meta, aa.trials),
      "",
      "| Criterion | Rejections / Trials | FPR | Exact 95% Clopper-Pearson CI | Mean Duration |",
      "| --- | ---: | ---: | ---: | ---: |",
      `| Configured alpha (${meta.config.alpha}) | ${aa.rawPRejections} / ${aa.trials} | ${fmtPct(aa.rawPFpr.rate, 2)} | [${fmtPct(aa.rawPFpr.lower, 2)}, ${fmtPct(aa.rawPFpr.upper, 2)}] | ${fmtNum(aa.meanDurationMs, 0)} ms |`,
      `| Per-run decision rule (alpha=${meta.config.alpha}, threshold=${meta.config.thresholdPct}%, CI!=0) | ${aa.decisionRejections} / ${aa.trials} | ${fmtPct(aa.decisionFpr.rate, 2)} | [${fmtPct(aa.decisionFpr.lower, 2)}, ${fmtPct(aa.decisionFpr.upper, 2)}] | ${fmtNum(aa.meanDurationMs, 0)} ms |`,
      "",
      "![A/A False-Positive Rate](./chart-fpr.svg)",
      "",
    );
    if (aa.trials < 30) {
      lines.push(
        `> **Small sample notice**: Only ${aa.trials} A/A trial(s) ran, so the Clopper-Pearson interval is wide (exact interval reported above).`,
        "",
      );
    }
  } else {
    lines.push("Not yet measured in this run.", "");
  }

  // Detection power
  lines.push("## 3. Detection Power by Measured Effect Size", "");
  if (summary.power.length > 0) {
    const totalPowerTrials = summary.power.reduce((s, p) => s + p.trials, 0);
    lines.push(
      buildProvenanceRowMarkdown(meta, totalPowerTrials),
      "",
      "| Nominal Slowdown | Calibrated Measured Effect | Trials | Detected | Recall | Exact 95% Clopper-Pearson CI | Mean Trial Time |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...summary.power.map(
        (p) =>
          `| +${fmtNum(p.nominalEffectPct, 1)}% | +${fmtNum(p.measuredEffectPct, 2)}% | ${p.trials} | ${p.detections} | ${fmtPct(p.recall.rate, 1)} | [${fmtPct(p.recall.lower, 1)}, ${fmtPct(p.recall.upper, 1)}] | ${fmtNum(p.meanDurationMs, 0)} ms |`,
      ),
      "",
      summary.minimumDetectableEffectPct !== null
        ? `**Observed Minimum Detectable Effect (>= 90% recall)**: **+${fmtNum(summary.minimumDetectableEffectPct, 2)}%** (measured via calibration step).`
        : "**Observed Minimum Detectable Effect (>= 90% recall)**: Not reached among the tested effect sizes.",
      "",
      "![Detection Recall vs Measured Effect Size](./chart-recall.svg)",
      "",
    );
    if (summary.power.some((p) => p.trials < 30)) {
      lines.push(
        "> **Small sample notice**: One or more effect-size buckets have fewer than 30 trials, resulting in wider Clopper-Pearson intervals.",
        "",
      );
    }
  } else {
    lines.push("Not yet measured in this run.", "");
  }

  // Bisect accuracy
  lines.push("## 4. Auto-Bisect Attribution Accuracy & Probe Budget", "");
  if (summary.bisect.length > 0) {
    const totalBisectTrials = summary.bisect.reduce((s, b) => s + b.trials, 0);
    lines.push(
      buildProvenanceRowMarkdown(meta, totalBisectTrials),
      "",
      "| History Length | ceil(log2(n)) | Trials | Exact Culprit | Exact 95% CI | Off-by-1 | Inconclusive | Avg Probes | Max Probes |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...summary.bisect.map(
        (b) =>
          `| ${b.length} | ${b.ceilLog2N} | ${b.trials} | ${b.exactCount} / ${b.trials} (${fmtPct(b.exactRate.rate, 1)}) | [${fmtPct(b.exactRate.lower, 1)}, ${fmtPct(b.exactRate.upper, 1)}] | ${b.offByOneCount} (${fmtPct(b.offByOneRate.rate, 1)}) | ${b.inconclusiveCount} (${fmtPct(b.inconclusiveRate.rate, 1)}) | ${fmtNum(b.avgProbesUsed, 2)} | ${b.maxProbesUsed} |`,
      ),
      "",
      "![Bisect Probe Counts](./chart-bisect.svg)",
      "",
    );
  } else {
    lines.push("Not yet measured in this run.", "");
  }

  // Honest limitations
  lines.push(
    "## 5. Limitations & Measurement Caveats",
    "",
    `- **Single-machine hardware**: All runs were collected on a single host (${formatFingerprint(meta.fingerprint)}); shared cloud CI VMs and other hardware configurations were not measured here.`,
    meta.mode === "docker"
      ? "- **Container & scheduler noise**: Docker Desktop / container runtime scheduling and host background load affect per-round CPU timing."
      : `- **Simulated sampling caveats**: This report used ${meta.config.simulatedNoiseSource}; real container startup/teardown and OS scheduler jitter are approximated rather than executed.`,
    "- **Benchmark workload scope**: Measurements come from the deterministic CPU-bound `sort_seeded_array` workload (`examples/demo-bench`); I/O-bound, GC-heavy, and multi-threaded workloads were not measured here.",
    summary.minimumDetectableEffectPct !== null
      ? `- **Observed minimum detectable effect**: Under these settings (samples=${meta.config.samples}, threshold=${meta.config.thresholdPct}%, alpha=${meta.config.alpha}), >= 90% recall was first observed at +${fmtNum(summary.minimumDetectableEffectPct, 2)}% measured slowdown.`
      : `- **Minimum detectable effect**: >= 90% recall was not reached in the measured trials under samples=${meta.config.samples}, threshold=${meta.config.thresholdPct}%, alpha=${meta.config.alpha}.`,
    "",
  );

  return lines.join("\n");
}

/** Generates `REPORT.md` and static SVG charts inside the run directory and returns written paths. */
export async function generateEvaluationReport(store: EvalRunStore): Promise<{
  summary: EvalReportSummary;
  writtenFiles: string[];
}> {
  const summary = await aggregateEvalResults(store);
  const writtenFiles: string[] = [];

  if (summary.aa !== null) {
    const p = store.filePath("chart-fpr.svg");
    await writeFile(p, renderFprSvgChart(summary.aa, summary.metadata), "utf8");
    writtenFiles.push(p);
  }

  if (summary.power.length > 0) {
    const p = store.filePath("chart-recall.svg");
    await writeFile(p, renderRecallSvgChart(summary.power, summary.metadata), "utf8");
    writtenFiles.push(p);
  }

  if (summary.bisect.length > 0) {
    const p = store.filePath("chart-bisect.svg");
    await writeFile(p, renderBisectSvgChart(summary.bisect, summary.metadata), "utf8");
    writtenFiles.push(p);
  }

  const reportPath = store.filePath("REPORT.md");
  await writeFile(reportPath, buildEvaluationReportMarkdown(summary), "utf8");
  writtenFiles.push(reportPath);

  return { summary, writtenFiles };
}
