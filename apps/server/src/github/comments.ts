import type { EnvironmentFingerprint } from "@perfbisect/shared";
import type { ComparisonReport } from "@perfbisect/stats";
import { formatResultsMarkdownTable } from "./checks.js";
import type { GitHubClient } from "./types.js";

export const PERFBISECT_COMMENT_MARKER = "<!-- perfbisect:v1 -->";

function formatFingerprintSummary(fp: EnvironmentFingerprint): string {
  const limits = fp.containerLimits
    ? `${fp.containerLimits.cpus} CPU / ${fp.containerLimits.memoryMb} MB RAM / ${fp.containerLimits.pidsLimit} PIDs`
    : "host limits";
  const imagePart = fp.image ? `, image \`${fp.image}\`` : "";
  return `\`${fp.runnerType}\` (${fp.os}/${fp.arch}, ${fp.cpuCores} cores, \`${fp.cpuModel}\`${imagePart}, ${limits})`;
}

export function buildComparisonCommentBody(params: {
  report: ComparisonReport;
  baseSha: string;
  headSha: string;
  fingerprint: EnvironmentFingerprint;
  samplesPerCommit: number;
  warmupDiscarded: number;
  dashboardUrl?: string;
}): string {
  const { report, baseSha, headSha, fingerprint, samplesPerCommit, warmupDiscarded, dashboardUrl } =
    params;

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
