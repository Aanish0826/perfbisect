#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadBaseEnvConfig } from "@perfbisect/shared";
import type { ComparisonReport } from "@perfbisect/stats";
import { createDbConnection } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { GitService } from "./git/git-service.js";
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

export class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function parseCliArgs(argv: readonly string[]): ParsedCompareArgs {
  const [command, ...rest] = argv;
  if (command !== "compare") {
    throw new CliUsageError(
      "Usage: perfbisect compare <repoPath> <baseSha> <headSha> [--runner docker|fake|local]",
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
    throw new CliUsageError(
      "Usage: perfbisect compare <repoPath> <baseSha> <headSha> [--runner docker|fake|local]",
    );
  }

  const [repoPath, baseSha, headSha] = positional;
  if (!repoPath || !baseSha || !headSha) {
    throw new CliUsageError("repoPath, baseSha, and headSha are required");
  }

  return {
    command: "compare",
    repoPath,
    baseSha,
    headSha,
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
 * - `0` on `no_change` or `improvement`
 * - `1` on `regression`
 * - `2` on usage or runtime failure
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

  let parsed: ParsedCompareArgs;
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
