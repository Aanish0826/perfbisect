import type { EnvironmentFingerprint } from "@perfbisect/shared";
import type { ComparisonReport } from "@perfbisect/stats";
import type { BisectPipelineResult } from "../pipeline/bisect-pipeline.js";
import { formatBisectProbesMarkdownTable, formatResultsMarkdownTable } from "./checks.js";
import type { GitHubClient } from "./types.js";

export const PERFBISECT_COMMENT_MARKER = "<!-- perfbisect:v1 -->";

function formatFingerprintSummary(fp: EnvironmentFingerprint): string {
  const limits = fp.containerLimits
    ? `${fp.containerLimits.cpus} CPU / ${fp.containerLimits.memoryMb} MB RAM / ${fp.containerLimits.pidsLimit} PIDs`
    : "host limits";
  const imagePart = fp.image ? `, image \`${fp.image}\`` : "";
  return `\`${fp.runnerType}\` (${fp.os}/${fp.arch}, ${fp.cpuCores} cores, \`${fp.cpuModel}\`${imagePart}, ${limits})`;
}

const SPARKLINE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

/** Renders a Unicode block sparkline for an ordered sequence of numeric medians (no external service). */
export function renderMedianSparkline(medians: readonly number[]): string {
  if (medians.length === 0) return "";
  const min = Math.min(...medians);
  const max = Math.max(...medians);
  const span = max - min;
  return medians
    .map((val) => {
      if (span <= 0) return SPARKLINE_BLOCKS[3];
      const idx = Math.min(
        SPARKLINE_BLOCKS.length - 1,
        Math.max(0, Math.round(((val - min) / span) * (SPARKLINE_BLOCKS.length - 1))),
      );
      return SPARKLINE_BLOCKS[idx] ?? SPARKLINE_BLOCKS[0];
    })
    .join("");
}

function formatCommitLink(sha: string, commitUrlBase?: string): string {
  const shortSha = sha.slice(0, 7);
  if (commitUrlBase) {
    return `[\`${shortSha}\`](${commitUrlBase.replace(/\/$/, "")}/commit/${sha})`;
  }
  return `\`${shortSha}\``;
}

export function buildBisectMarkdownSection(params: {
  bisect: BisectPipelineResult;
  commitUrlBase?: string;
}): string {
  const { bisect, commitUrlBase } = params;
  const lines: string[] = [];

  if (bisect.status === "culprit_found" && bisect.culprit !== undefined) {
    const c = bisect.culprit;
    const sign = c.changePct >= 0 ? "+" : "";
    const ciLoSign = c.ciLowerPct >= 0 ? "+" : "";
    const ciHiSign = c.ciUpperPct >= 0 ? "+" : "";
    const authorText = c.authorEmail
      ? `${c.authorName ?? "unknown"} <${c.authorEmail}>`
      : (c.authorName ?? "unknown");

    lines.push(
      "#### Likely Culprit",
      "",
      `- **Commit**: ${formatCommitLink(c.sha, commitUrlBase)} — ${c.message ?? "(no message)"}`,
      `- **Author**: ${authorText}`,
      `- **Effect size**: \`${c.benchmarkName}\` ${c.baseMedian.toFixed(3)} → ${c.headMedian.toFixed(3)} ${c.unit} (${sign}${c.changePct.toFixed(2)}%, 95% CI [${ciLoSign}${c.ciLowerPct.toFixed(2)}%, ${ciHiSign}${c.ciUpperPct.toFixed(2)}%])`,
      `- **Probes**: ${bisect.probesUsed} fresh probe(s) of ${bisect.probeBudget} budget (${bisect.cachedProbeHits} cached hit(s)) across ${bisect.bisectedCommits.length} commit(s)`,
    );
  } else if (bisect.status === "no_regression") {
    lines.push(
      "#### Auto-Bisect: No Regression Reproduced",
      "",
      `Re-probing \`${bisect.headSha.slice(0, 7)}\` against \`${bisect.baseSha.slice(0, 7)}\` did not confirm a regression (${bisect.probesUsed} fresh probe(s)).`,
    );
  } else {
    lines.push(
      "#### Auto-Bisect: Inconclusive",
      "",
      `No single culprit commit could be named with statistical confidence: ${bisect.inconclusiveReason ?? "inconclusive result"}.`,
      `- **Probes**: ${bisect.probesUsed} fresh probe(s) of ${bisect.probeBudget} budget (${bisect.cachedProbeHits} cached hit(s))`,
    );
  }

  if (bisect.truncatedToNewest) {
    lines.push(
      `- **Commit window**: Range contained ${bisect.totalCommitsInRange} commits; bisected only the newest ${bisect.bisectedCommits.length}.`,
    );
  }

  if (bisect.orderedProbesByCommitIndex.length > 0) {
    const sparkline = renderMedianSparkline(
      bisect.orderedProbesByCommitIndex.map((p) => p.candidateMedian),
    );
    lines.push("", `Median trend across probed commits (oldest → newest): \`${sparkline}\``, "");
    lines.push(formatBisectProbesMarkdownTable(bisect));
  }

  lines.push("", `> **Confidence note**: ${bisect.confidenceNote}`);
  return lines.join("\n");
}

export function buildComparisonCommentBody(params: {
  report: ComparisonReport;
  baseSha: string;
  headSha: string;
  fingerprint: EnvironmentFingerprint;
  samplesPerCommit: number;
  warmupDiscarded: number;
  dashboardUrl?: string;
  bisect?: BisectPipelineResult;
  commitUrlBase?: string;
}): string {
  const {
    report,
    baseSha,
    headSha,
    fingerprint,
    samplesPerCommit,
    warmupDiscarded,
    dashboardUrl,
    bisect,
    commitUrlBase,
  } = params;

  const badge =
    report.overallVerdict === "regression"
      ? "Regression detected"
      : report.overallVerdict === "improvement"
        ? "Improvement detected"
        : "No significant change";

  const lines = [
    PERFBISECT_COMMENT_MARKER,
    `### PerfBisect Report: **${badge}**`,
    "",
    `- **Baseline (merge-base)**: \`${baseSha.slice(0, 7)}\``,
    `- **PR Head**: \`${headSha.slice(0, 7)}\``,
    `- **Sampling**: ${samplesPerCommit} interleaved pairs (${warmupDiscarded} warmup pairs discarded), $\\alpha = ${report.alpha}$ (Holm-corrected), threshold $= ${report.thresholdPct}\\%$`,
    `- **Environment**: ${formatFingerprintSummary(fingerprint)}`,
    ...(dashboardUrl ? [`- **Dashboard**: ${dashboardUrl}`] : []),
    "",
    formatResultsMarkdownTable(report),
    "",
    "> **Noise note**: Results are tested with two-sided Mann-Whitney U (Holm-corrected across benchmarks) and seeded percentile bootstrap 95% confidence intervals over interleaved A/B rounds. Shared-host CPU/I/O contention can still introduce variance, so small effects near the threshold should be interpreted cautiously.",
  ];

  if (bisect !== undefined) {
    lines.push(
      "",
      buildBisectMarkdownSection({
        bisect,
        ...(commitUrlBase !== undefined ? { commitUrlBase } : {}),
      }),
    );
  }

  return lines.join("\n");
}

export function buildBisectOnlyCommentBody(params: {
  bisect: BisectPipelineResult;
  dashboardUrl?: string;
  commitUrlBase?: string;
}): string {
  const lines = [
    PERFBISECT_COMMENT_MARKER,
    "### PerfBisect Report: **Auto-Bisect Summary**",
    "",
    `- **Baseline (merge-base)**: \`${params.bisect.baseSha.slice(0, 7)}\``,
    `- **PR Head**: \`${params.bisect.headSha.slice(0, 7)}\``,
    ...(params.dashboardUrl ? [`- **Dashboard**: ${params.dashboardUrl}`] : []),
    "",
    buildBisectMarkdownSection({
      bisect: params.bisect,
      ...(params.commitUrlBase !== undefined ? { commitUrlBase: params.commitUrlBase } : {}),
    }),
  ];
  return lines.join("\n");
}

export function buildForkGatingCommentBody(headSha: string): string {
  return [
    PERFBISECT_COMMENT_MARKER,
    "### PerfBisect: Waiting for Maintainer Approval",
    "",
    `Pull request head \`${headSha.slice(0, 7)}\` originates from a fork, so benchmarks do not run automatically.`,
    "",
    "A repository maintainer with write access can trigger benchmarks by adding the **`perfbisect:run`** label.",
  ].join("\n");
}

export function buildFailureCommentBody(params: {
  baseSha: string;
  headSha: string;
  errorMessage: string;
}): string {
  return [
    PERFBISECT_COMMENT_MARKER,
    "### PerfBisect Report: **Execution Failed (No Verdict)**",
    "",
    `Benchmark execution for \`${params.baseSha.slice(0, 7)}\` -> \`${params.headSha.slice(0, 7)}\` did not complete, so no regression/pass verdict could be computed.`,
    "",
    "```",
    params.errorMessage.slice(0, 2000),
    "```",
  ].join("\n");
}

/**
 * Upserts a single PerfBisect PR comment identified by `<!-- perfbisect:v1 -->`.
 * Updates the existing comment if present; otherwise creates a new comment.
 */
export async function upsertPullRequestComment(
  client: GitHubClient,
  params: {
    owner: string;
    repo: string;
    prNumber: number;
    installationId: string;
    body: string;
  },
): Promise<{ commentId: number; updated: boolean }> {
  const existingComments = await client.listPullRequestComments({
    owner: params.owner,
    repo: params.repo,
    prNumber: params.prNumber,
    installationId: params.installationId,
  });

  const existing = existingComments.find((c) => c.body.includes(PERFBISECT_COMMENT_MARKER));
  if (existing !== undefined) {
    await client.updatePullRequestComment({
      owner: params.owner,
      repo: params.repo,
      commentId: existing.id,
      installationId: params.installationId,
      body: params.body,
    });
    return { commentId: existing.id, updated: true };
  }

  const created = await client.createPullRequestComment({
    owner: params.owner,
    repo: params.repo,
    prNumber: params.prNumber,
    installationId: params.installationId,
    body: params.body,
  });
  return { commentId: created.id, updated: false };
}
