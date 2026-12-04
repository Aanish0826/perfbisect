import type { ComparisonReport } from "@perfbisect/stats";
import type { BisectPipelineResult } from "../pipeline/bisect-pipeline.js";
import type { CheckRunConclusion, CheckRunOutput } from "./types.js";

export const PERFBISECT_CHECK_NAME = "PerfBisect";

function formatSignedPct(val: number): string {
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

function formatPValue(p: number): string {
  return p < 0.0001 ? p.toExponential(2) : p.toFixed(4);
}

export function formatResultsMarkdownTable(report: ComparisonReport): string {
  const header =
    "| Benchmark | Base Median | Head Median | Change | 95% Bootstrap CI | Adj. p | Verdict |\n" +
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |";
  const rows = report.benchmarks.map(
    (b) =>
      `| \`${b.name}\` | ${b.effect.baseMedian.toFixed(3)} ${b.unit} | ${b.effect.headMedian.toFixed(3)} ${b.unit} | ${formatSignedPct(b.effect.changePct)} | [${formatSignedPct(b.effect.ciLowerPct)}, ${formatSignedPct(b.effect.ciUpperPct)}] | ${formatPValue(b.adjustedPValue)} | \`${b.verdict}\` |`,
  );
  return [header, ...rows].join("\n");
}

export function resolveCheckConclusion(
  report: ComparisonReport,
  failOnRegression: boolean,
): CheckRunConclusion {
  if (report.overallVerdict === "regression") {
    return failOnRegression ? "failure" : "neutral";
  }
  return "success";
}

export function buildComparisonCheckOutput(params: {
  report: ComparisonReport;
  baseSha: string;
  headSha: string;
  failOnRegression: boolean;
}): CheckRunOutput {
  const { report, baseSha, headSha, failOnRegression } = params;
  const regressions = report.benchmarks.filter((b) => b.verdict === "regression").length;
  const improvements = report.benchmarks.filter((b) => b.verdict === "improvement").length;

  let title = "No significant performance change";
  if (report.overallVerdict === "regression") {
    title = `Performance regression detected (${regressions} benchmark${regressions === 1 ? "" : "s"})`;
  } else if (report.overallVerdict === "improvement") {
    title = `Performance improvement detected (${improvements} benchmark${improvements === 1 ? "" : "s"})`;
  }

  const summaryLines = [
    `Compared \`${baseSha.slice(0, 7)}\` (merge-base) -> \`${headSha.slice(0, 7)}\` (alpha=${report.alpha}, threshold=${report.thresholdPct}%, \`fail_on_regression=${failOnRegression}\`).`,
    "",
    formatResultsMarkdownTable(report),
  ];

  return {
    title,
    summary: summaryLines.join("\n"),
  };
}

export function buildFailureCheckOutput(params: {
  baseSha: string;
  headSha: string;
  errorMessage: string;
}): CheckRunOutput {
  return {
    title: "Benchmark execution failed (no verdict)",
    summary: [
      `PerfBisect failed to complete benchmarks for \`${params.baseSha.slice(0, 7)}\` -> \`${params.headSha.slice(0, 7)}\`.`,
      "",
      "No regression verdict could be determined (reported as `neutral`, never as passing).",
      "",
      "```",
      params.errorMessage.slice(0, 2000),
      "```",
    ].join("\n"),
  };
}

export function buildFetchFailureNeutralCheckOutput(params: {
  baseSha: string;
  headSha: string;
  errorMessage: string;
  retriesExhausted: boolean;
}): CheckRunOutput {
  return {
    title: "Repository fetch failed (no verdict)",
    summary: [
      `PerfBisect could not fetch the repository for \`${params.baseSha.slice(0, 7)}\` -> \`${params.headSha.slice(0, 7)}\`${params.retriesExhausted ? " after exhausting automatic retries" : ""}.`,
      "",
      'No benchmark verdict was recorded (reported as `neutral`, never a passing "no regression" check).',
      "",
      "To retrigger the run, **close and reopen the pull request** or **push a new commit**.",
      "",
      "```",
      params.errorMessage.slice(0, 2000),
      "```",
    ].join("\n"),
  };
}

export function buildForkApprovalCheckOutput(headSha: string): CheckRunOutput {
  return {
    title: "Waiting for maintainer approval (perfbisect:run)",
    summary: `Commit \`${headSha.slice(0, 7)}\` is from a fork PR. A maintainer with write access must apply the \`perfbisect:run\` label before benchmarks will execute.`,
  };
}

export function formatBisectProbesMarkdownTable(bisect: BisectPipelineResult): string {
  const header =
    "| Commit | Message | Benchmark | Base Median | Candidate Median | Change | 95% CI | Adj. p | Verdict |\n" +
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |";
  const rows = bisect.orderedProbesByCommitIndex.map((p) => {
    const safeMsg = (p.message ?? "").replace(/\|/g, "\\|").slice(0, 48);
    const cacheTag = p.fromCache ? " (cached)" : p.extraRounds > 0 ? ` (+${p.extraRounds}r)` : "";
    return `| \`${p.candidateSha.slice(0, 7)}\`${cacheTag} | ${safeMsg} | \`${p.benchmarkName}\` | ${p.baseMedian.toFixed(3)} ${p.unit} | ${p.candidateMedian.toFixed(3)} ${p.unit} | ${formatSignedPct(p.changePct)} | [${formatSignedPct(p.ciLowerPct)}, ${formatSignedPct(p.ciUpperPct)}] | ${formatPValue(p.adjustedPValue)} | \`${p.verdict}\` |`;
  });
  return [header, ...rows].join("\n");
}

export function buildBisectCheckOutput(params: {
  bisect: BisectPipelineResult;
  report?: ComparisonReport;
  failOnRegression?: boolean;
}): CheckRunOutput {
  const { bisect, report, failOnRegression = false } = params;

  const bisectSummaryLines: string[] = [];
  let title = "Auto-bisect completed";

  if (bisect.status === "culprit_found" && bisect.culprit !== undefined) {
    const c = bisect.culprit;
    title = `Performance regression culprit: ${c.sha.slice(0, 7)}`;
    bisectSummaryLines.push(
      `### Likely Culprit: \`${c.sha.slice(0, 7)}\``,
      `- **Message**: ${c.message ?? "(no message)"}`,
      `- **Author**: ${c.authorName ?? "unknown"}`,
      `- **Effect**: ${formatSignedPct(c.changePct)} ([${formatSignedPct(c.ciLowerPct)}, ${formatSignedPct(c.ciUpperPct)}]), adj. p = ${formatPValue(c.adjustedPValue)} on \`${c.benchmarkName}\``,
      `- **Probes**: ${bisect.probesUsed}/${bisect.probeBudget} fresh (${bisect.cachedProbeHits} cached)`,
    );
  } else if (bisect.status === "no_regression") {
    title = "Auto-bisect: no regression reproduced";
    bisectSummaryLines.push(
      `No regression was reproduced on \`${bisect.headSha.slice(0, 7)}\` vs \`${bisect.baseSha.slice(0, 7)}\`.`,
    );
  } else {
    title = "Auto-bisect inconclusive (no single culprit identified)";
    bisectSummaryLines.push(
      `### Bisect Inconclusive`,
      bisect.inconclusiveReason ??
        "No single culprit commit could be isolated within the probe budget.",
    );
  }

  if (bisect.orderedProbesByCommitIndex.length > 0) {
    bisectSummaryLines.push("", formatBisectProbesMarkdownTable(bisect));
  }
  bisectSummaryLines.push("", `> ${bisect.confidenceNote}`);

  if (report !== undefined) {
    const compareOut = buildComparisonCheckOutput({
      report,
      baseSha: bisect.baseSha,
      headSha: bisect.headSha,
      failOnRegression,
    });
    return {
      title: bisect.status === "culprit_found" ? title : `${compareOut.title} — ${title}`,
      summary: [compareOut.summary, "", ...bisectSummaryLines].join("\n"),
    };
  }

  return {
    title,
    summary: bisectSummaryLines.join("\n"),
  };
}
