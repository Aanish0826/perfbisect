import type { ComparisonReport } from "@perfbisect/stats";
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

export function buildForkApprovalCheckOutput(headSha: string): CheckRunOutput {
  return {
    title: "Waiting for maintainer approval (perfbisect:run)",
    summary: `Commit \`${headSha.slice(0, 7)}\` is from a fork PR. A maintainer with write access must apply the \`perfbisect:run\` label before benchmarks will execute.`,
  };
}
