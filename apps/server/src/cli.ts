#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadBaseEnvConfig } from "@perfbisect/shared";
import type { ComparisonReport } from "@perfbisect/stats";
import { createDbConnection } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { GitService } from "./git/git-service.js";
import { renderMedianSparkline } from "./github/comments.js";
import { type BisectPipelineResult, runBisectPipeline } from "./pipeline/bisect-pipeline.js";
import { runComparePipeline } from "./pipeline/compare-pipeline.js";
import { DockerRunner } from "./runner/docker-runner.js";
import { FakeRunner } from "./runner/fake-runner.js";
import { LocalRunner } from "./runner/local-runner.js";
import type { Runner } from "./runner/types.js";

export type CliRunnerKind = "docker" | "fake" | "local";

export interface ParsedCompareArgs {
  command: "compare";
  repoPath: string;
  baseSha: string;
  headSha: string;
  runner: CliRunnerKind;
}

export interface ParsedBisectArgs {
  command: "bisect";
  repoPath: string;
  goodSha: string;
  badSha: string;
  runner: CliRunnerKind;
}

export type ParsedCliArgs = ParsedCompareArgs | ParsedBisectArgs;

export class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const [command, ...rest] = argv;
  if (command !== "compare" && command !== "bisect") {
    throw new CliUsageError(
      "Usage:\n  perfbisect compare <repoPath> <baseSha> <headSha> [--runner docker|fake|local]\n  perfbisect bisect <repoPath> <goodSha> <badSha> [--runner docker|fake|local]",
    );
  }

  const positional: string[] = [];
  let runner: CliRunnerKind = "docker";

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === "--runner") {
      const val = rest[i + 1];
      if (val !== "docker" && val !== "fake" && val !== "local") {
        throw new CliUsageError(
          `Invalid --runner value "${String(val)}": expected docker, fake, or local`,
        );
      }
      runner = val;
      i++;
    } else if (arg.startsWith("--runner=")) {
      const val = arg.slice("--runner=".length);
      if (val !== "docker" && val !== "fake" && val !== "local") {
        throw new CliUsageError(`Invalid --runner value "${val}": expected docker, fake, or local`);
      }
      runner = val;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 3) {
    const sig =
      command === "compare"
        ? "perfbisect compare <repoPath> <baseSha> <headSha> [--runner docker|fake|local]"
        : "perfbisect bisect <repoPath> <goodSha> <badSha> [--runner docker|fake|local]";
    throw new CliUsageError(`Usage: ${sig}`);
  }

  const [repoPath, firstSha, secondSha] = positional;
  if (!repoPath || !firstSha || !secondSha) {
    throw new CliUsageError("repoPath and both commit SHAs/refs are required");
  }

  if (command === "compare") {
    return {
      command: "compare",
      repoPath,
      baseSha: firstSha,
      headSha: secondSha,
      runner,
    };
  }

  return {
    command: "bisect",
    repoPath,
    goodSha: firstSha,
    badSha: secondSha,
    runner,
  };
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text : `${" ".repeat(width - text.length)}${text}`;
}

function formatSignedPct(val: number): string {
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

function formatPValue(p: number): string {
  return p < 0.0001 ? p.toExponential(2) : p.toFixed(4);
}

/** Formats a comparison report into a human-readable ASCII table. */
export function formatComparisonTable(
  report: ComparisonReport,
  meta: { baseSha: string; headSha: string },
): string {
  const headers = [
    "Benchmark",
    "Base Median",
    "Head Median",
    "Change %",
    "95% CI",
    "Adj. p",
    "Verdict",
  ];

  const rows = report.benchmarks.map((b) => [
    b.name,
    `${b.effect.baseMedian.toFixed(3)} ${b.unit}`,
    `${b.effect.headMedian.toFixed(3)} ${b.unit}`,
    formatSignedPct(b.effect.changePct),
    `[${formatSignedPct(b.effect.ciLowerPct)}, ${formatSignedPct(b.effect.ciUpperPct)}]`,
    formatPValue(b.adjustedPValue),
    b.verdict,
  ]);

  const widths = headers.map((h, colIdx) =>
    Math.max(h.length, ...rows.map((r) => (r[colIdx] ?? "").length)),
  );

  const formatRow = (cols: readonly string[]): string =>
    cols
      .map((cell, idx) => {
        const w = widths[idx] ?? cell.length;
        return idx === 0 || idx === cols.length - 1 ? padRight(cell, w) : padLeft(cell, w);
      })
      .join(" | ");

  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const lines = [
    `PerfBisect Compare: ${meta.baseSha.slice(0, 7)} -> ${meta.headSha.slice(0, 7)} (alpha=${report.alpha}, threshold=${report.thresholdPct}%)`,
    "",
    formatRow(headers),
    sep,
    ...rows.map((r) => formatRow(r)),
    "",
    `Overall Verdict: ${report.overallVerdict.toUpperCase()}`,
  ];
  return lines.join("\n");
}

/** Formats a bisect result into a human-readable ASCII probe table + verdict summary. */
export function formatBisectTable(result: BisectPipelineResult): string {
  const headers = [
    "Idx",
    "Commit",
    "Benchmark",
    "Base Median",
    "Cand Median",
    "Change %",
    "95% CI",
    "Adj. p",
    "Verdict",
    "Note",
  ];

  const rows = result.orderedProbesByCommitIndex.map((p) => {
    const notes: string[] = [];
    if (p.fromCache) notes.push("cached");
    if (p.extraRounds > 0) notes.push(`+${p.extraRounds}r`);
    if (p.borderline) notes.push("borderline");
    return [
      String(p.commitIndex),
      p.candidateSha.slice(0, 7),
      p.benchmarkName,
      `${p.baseMedian.toFixed(3)} ${p.unit}`,
      `${p.candidateMedian.toFixed(3)} ${p.unit}`,
      formatSignedPct(p.changePct),
      `[${formatSignedPct(p.ciLowerPct)}, ${formatSignedPct(p.ciUpperPct)}]`,
      formatPValue(p.adjustedPValue),
      p.verdict,
      notes.join(",") || "-",
    ];
  });

  const widths = headers.map((h, colIdx) =>
    Math.max(h.length, ...rows.map((r) => (r[colIdx] ?? "").length)),
  );

  const formatRow = (cols: readonly string[]): string =>
    cols
      .map((cell, idx) => {
        const w = widths[idx] ?? cell.length;
        return idx === 0 || idx === 1 || idx === 2 || idx === 8 || idx === 9
          ? padRight(cell, w)
          : padLeft(cell, w);
      })
      .join(" | ");

  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const lines = [
    `PerfBisect Bisect: ${result.baseSha.slice(0, 7)} .. ${result.headSha.slice(0, 7)} (${result.bisectedCommits.length}/${result.totalCommitsInRange} commits, probes=${result.probesUsed}/${result.probeBudget}, cached=${result.cachedProbeHits})`,
  ];

  if (result.truncatedToNewest) {
    lines.push(
      `Note: Range capped to newest ${result.bisectedCommits.length} of ${result.totalCommitsInRange} commits.`,
    );
  }

  if (rows.length > 0) {
    const sparkline = renderMedianSparkline(
      result.orderedProbesByCommitIndex.map((p) => p.candidateMedian),
    );
    lines.push("", formatRow(headers), sep, ...rows.map((r) => formatRow(r)));
    lines.push("", `Median trend: ${sparkline}`);
  }

  lines.push("");
  if (result.status === "culprit_found" && result.culprit !== undefined) {
    const c = result.culprit;
    lines.push(
      `Likely Culprit: ${c.sha} (${c.sha.slice(0, 7)}) — ${c.message ?? "(no message)"} [${c.authorName ?? "unknown"}]`,
      `Effect: ${c.benchmarkName} ${formatSignedPct(c.changePct)} ([${formatSignedPct(c.ciLowerPct)}, ${formatSignedPct(c.ciUpperPct)}]), adj. p=${formatPValue(c.adjustedPValue)}`,
    );
  } else if (result.status === "no_regression") {
    lines.push("Result: NO REGRESSION detected at head commit.");
  } else {
    lines.push(
      `Result: INCONCLUSIVE (${result.inconclusiveReason ?? "no single culprit identified"})`,
    );
  }
  lines.push(`Confidence: ${result.confidenceNote}`);
  return lines.join("\n");
}

export function createRunnerByKind(kind: CliRunnerKind): Runner {
  if (kind === "docker") {
    return new DockerRunner();
  }
  if (kind === "local") {
    return new LocalRunner();
  }
  return new FakeRunner();
}

export interface RunCliDependencies {
  runnerFactory?: (kind: CliRunnerKind) => Runner;
  env?: Readonly<Record<string, string | undefined>>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/**
 * Executes the CLI command and returns a process exit code:
 * - `0` on `no_change`, `improvement`, or bisect `no_regression`
 * - `1` on `regression` or bisect `culprit_found`
 * - `2` on usage or runtime failure
 * - `3` on bisect `inconclusive`
 */
export async function runCli(
  argv: readonly string[],
  deps: RunCliDependencies = {},
): Promise<number> {
  const stdout =
    deps.stdout ??
    ((line: string) => {
      console.log(line);
    });
  const stderr =
    deps.stderr ??
    ((line: string) => {
      console.error(line);
    });

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }

  const envConfig = loadBaseEnvConfig(deps.env ?? process.env);
  const runnerFactory = deps.runnerFactory ?? createRunnerByKind;
  const gitService = new GitService({ worktreeRoot: path.resolve(envConfig.WORKTREE_ROOT) });

  let dbConn: ReturnType<typeof createDbConnection> | undefined;
  try {
    const runner = runnerFactory(parsed.runner);

    if (envConfig.DATABASE_URL !== undefined) {
      dbConn = createDbConnection(envConfig.DATABASE_URL);
      await runMigrations(dbConn.pool);
    }

    if (parsed.command === "compare") {
      const result = await runComparePipeline({
        repoPath: path.resolve(parsed.repoPath),
        baseSha: parsed.baseSha,
        headSha: parsed.headSha,
        gitService,
        runner,
        ...(dbConn !== undefined ? { db: dbConn.db } : {}),
      });

      stdout(
        formatComparisonTable(result.report, {
          baseSha: result.baseSha,
          headSha: result.headSha,
        }),
      );

      if (result.persisted !== undefined) {
        stdout(
          `Stored in Postgres (base_run=${result.persisted.baseRunId}, head_run=${result.persisted.headRunId})`,
        );
      }

      return result.report.overallVerdict === "regression" ? 1 : 0;
    }

    const resolvedPath = path.resolve(parsed.repoPath);
    const bisectResult = await runBisectPipeline({
      repoPath: resolvedPath,
      repoFullName: `local/${path.basename(resolvedPath)}`,
      goodSha: parsed.goodSha,
      badSha: parsed.badSha,
      gitService,
      runner,
      maxCommits: envConfig.MAX_BISECT_COMMITS,
      maxExtraRounds: envConfig.BISECT_MAX_EXTRA_ROUNDS,
      ...(envConfig.BISECT_MAX_PROBES !== undefined
        ? { maxProbes: envConfig.BISECT_MAX_PROBES }
        : {}),
      ...(dbConn !== undefined ? { db: dbConn.db } : {}),
    });

    stdout(formatBisectTable(bisectResult));

    if (bisectResult.bisectRunId !== undefined) {
      stdout(`Stored in Postgres (bisect_run=${bisectResult.bisectRunId})`);
    }

    if (bisectResult.status === "culprit_found") return 1;
    if (bisectResult.status === "no_regression") return 0;
    return 3;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
  } finally {
    if (dbConn !== undefined) {
      await dbConn.close();
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
