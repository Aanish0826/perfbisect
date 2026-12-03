#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { generateEvaluationReport } from "./report.js";
import { runEvaluationSuite } from "./experiments.js";
import { EvalRunStore } from "./store.js";
import type { EvalExperimentName, EvalMode } from "./types.js";

export type ParsedEvalCli =
  | {
      command: "run";
      evalRoot: string;
      runId: string;
      mode: EvalMode;
      experiments: EvalExperimentName[];
      seed?: number;
      aaTrials?: number;
      powerTrials?: number;
      bisectTrials?: number;
      noiseTrials?: number;
      effects?: number[];
      bisectLengths?: number[];
      samples?: number;
      warmup?: number;
      alpha?: number;
      thresholdPct?: number;
      sourceRealRunId?: string;
      fallbackNoiseCvPct?: number;
    }
  | {
      command: "report";
      evalRoot: string;
      runId: string;
    };

export class EvalCliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EvalCliUsageError";
  }
}

function parseIntArg(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isInteger(n) || n < 0) {
    throw new EvalCliUsageError(`Invalid integer for ${flag}: "${String(raw)}"`);
  }
  return n;
}

function parseNumberArg(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isFinite(n)) {
    throw new EvalCliUsageError(`Invalid number for ${flag}: "${String(raw)}"`);
  }
  return n;
}

function parseExperiments(raw: string | undefined): EvalExperimentName[] {
  if (raw === undefined || raw === "all") {
    return ["noise", "aa", "power", "bisect"];
  }
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const valid: EvalExperimentName[] = [];
  for (const part of parts) {
    if (part !== "noise" && part !== "aa" && part !== "power" && part !== "bisect") {
      throw new EvalCliUsageError(
        `Invalid experiment "${part}": expected noise, aa, power, bisect, or all`,
      );
    }
    valid.push(part);
  }
  if (valid.length === 0) {
    throw new EvalCliUsageError("At least one experiment must be specified");
  }
  return valid;
}

function parseNumberList(flag: string, raw: string | undefined): number[] {
  if (raw === undefined || raw.trim().length === 0) {
    throw new EvalCliUsageError(`${flag} requires a comma-separated list of numbers`);
  }
  return raw.split(",").map((part) => parseNumberArg(flag, part.trim()));
}

export function parseEvalCliArgs(argv: readonly string[], cwd = process.cwd()): ParsedEvalCli {
  const [command, ...rest] = argv;
  const defaultEvalRoot = path.resolve(cwd, "eval-results");

  if (command !== "run" && command !== "report") {
    throw new EvalCliUsageError(
      "Usage:\n  perfbisect-eval run [--mode docker|simulated] [--run-id <id>] [--experiments all|noise,aa,power,bisect] [--aa-trials <n>] [--power-trials <n>] [--bisect-trials <n>] [--samples-from <docker-run-id>]\n  perfbisect-eval report <run-id> [--eval-root <dir>]",
    );
  }

  let evalRoot = defaultEvalRoot;
  let runId: string | undefined;
  const positional: string[] = [];

  if (command === "report") {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--run-id") {
        runId = rest[++i];
      } else if (arg === "--eval-root") {
        const val = rest[++i];
        if (!val) throw new EvalCliUsageError("--eval-root requires a path");
        evalRoot = path.resolve(cwd, val);
      } else if (arg.startsWith("-")) {
        throw new EvalCliUsageError(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }
    const targetRunId = runId ?? positional[0];
    if (!targetRunId) {
      throw new EvalCliUsageError("Usage: perfbisect-eval report <run-id> [--eval-root <dir>]");
    }
    return { command: "report", evalRoot, runId: targetRunId };
  }

  let mode: EvalMode = "simulated";
  let experiments: EvalExperimentName[] = ["noise", "aa", "power", "bisect"];
  let seed: number | undefined;
  let aaTrials: number | undefined;
  let powerTrials: number | undefined;
  let bisectTrials: number | undefined;
  let noiseTrials: number | undefined;
  let effects: number[] | undefined;
  let bisectLengths: number[] | undefined;
  let samples: number | undefined;
  let warmup: number | undefined;
  let alpha: number | undefined;
  let thresholdPct: number | undefined;
  let sourceRealRunId: string | undefined;
  let fallbackNoiseCvPct: number | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === "--mode") {
      const m = rest[++i];
      if (m !== "docker" && m !== "simulated") {
        throw new EvalCliUsageError(`Invalid --mode "${String(m)}": expected docker or simulated`);
      }
      mode = m;
    } else if (arg === "--run-id") {
      runId = rest[++i];
    } else if (arg === "--eval-root") {
      const val = rest[++i];
      if (!val) throw new EvalCliUsageError("--eval-root requires a path");
      evalRoot = path.resolve(cwd, val);
    } else if (arg === "--experiments") {
      experiments = parseExperiments(rest[++i]);
    } else if (arg === "--seed") {
      seed = parseIntArg("--seed", rest[++i]);
    } else if (arg === "--aa-trials") {
      aaTrials = parseIntArg("--aa-trials", rest[++i]);
    } else if (arg === "--power-trials") {
      powerTrials = parseIntArg("--power-trials", rest[++i]);
    } else if (arg === "--bisect-trials") {
      bisectTrials = parseIntArg("--bisect-trials", rest[++i]);
    } else if (arg === "--noise-trials") {
      noiseTrials = parseIntArg("--noise-trials", rest[++i]);
    } else if (arg === "--effects") {
      effects = parseNumberList("--effects", rest[++i]);
    } else if (arg === "--bisect-lengths") {
      bisectLengths = parseNumberList("--bisect-lengths", rest[++i]);
    } else if (arg === "--samples") {
      samples = parseIntArg("--samples", rest[++i]);
    } else if (arg === "--warmup") {
      warmup = parseIntArg("--warmup", rest[++i]);
    } else if (arg === "--alpha") {
      alpha = parseNumberArg("--alpha", rest[++i]);
    } else if (arg === "--threshold-pct") {
      thresholdPct = parseNumberArg("--threshold-pct", rest[++i]);
    } else if (arg === "--samples-from") {
      sourceRealRunId = rest[++i];
    } else if (arg === "--noise-cv") {
      fallbackNoiseCvPct = parseNumberArg("--noise-cv", rest[++i]);
    } else {
      throw new EvalCliUsageError(`Unknown option: ${arg}`);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const resolvedRunId = runId ?? `${mode}-${stamp}`;

  return {
    command: "run",
    evalRoot,
    runId: resolvedRunId,
    mode,
    experiments,
    ...(seed !== undefined ? { seed } : {}),
    ...(aaTrials !== undefined ? { aaTrials } : {}),
    ...(powerTrials !== undefined ? { powerTrials } : {}),
    ...(bisectTrials !== undefined ? { bisectTrials } : {}),
    ...(noiseTrials !== undefined ? { noiseTrials } : {}),
    ...(effects !== undefined ? { effects } : {}),
    ...(bisectLengths !== undefined ? { bisectLengths } : {}),
    ...(samples !== undefined ? { samples } : {}),
    ...(warmup !== undefined ? { warmup } : {}),
    ...(alpha !== undefined ? { alpha } : {}),
    ...(thresholdPct !== undefined ? { thresholdPct } : {}),
    ...(sourceRealRunId !== undefined ? { sourceRealRunId } : {}),
    ...(fallbackNoiseCvPct !== undefined ? { fallbackNoiseCvPct } : {}),
  };
}

export async function runEvalCli(
  argv: readonly string[],
  deps: {
    cwd?: string;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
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
  const cwd = deps.cwd ?? process.cwd();

  let parsed: ParsedEvalCli;
  try {
    parsed = parseEvalCliArgs(argv, cwd);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }

  try {
    if (parsed.command === "run") {
      await runEvaluationSuite({
        evalRoot: parsed.evalRoot,
        repoRoot: cwd,
        runId: parsed.runId,
        mode: parsed.mode,
        experiments: parsed.experiments,
        ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
        ...(parsed.aaTrials !== undefined ? { aaTrials: parsed.aaTrials } : {}),
        ...(parsed.powerTrials !== undefined ? { powerTrials: parsed.powerTrials } : {}),
        ...(parsed.bisectTrials !== undefined ? { bisectTrials: parsed.bisectTrials } : {}),
        ...(parsed.noiseTrials !== undefined ? { noiseTrials: parsed.noiseTrials } : {}),
        ...(parsed.effects !== undefined ? { effects: parsed.effects } : {}),
        ...(parsed.bisectLengths !== undefined ? { bisectLengths: parsed.bisectLengths } : {}),
        ...(parsed.samples !== undefined ? { samples: parsed.samples } : {}),
        ...(parsed.warmup !== undefined ? { warmup: parsed.warmup } : {}),
        ...(parsed.alpha !== undefined ? { alpha: parsed.alpha } : {}),
        ...(parsed.thresholdPct !== undefined ? { thresholdPct: parsed.thresholdPct } : {}),
        ...(parsed.sourceRealRunId !== undefined
          ? { sourceRealRunId: parsed.sourceRealRunId }
          : {}),
        ...(parsed.fallbackNoiseCvPct !== undefined
          ? { fallbackNoiseCvPct: parsed.fallbackNoiseCvPct }
          : {}),
        onProgress: (line) => {
          stdout(line);
        },
      });
    }

    const store = new EvalRunStore(parsed.evalRoot, parsed.runId);
    const { writtenFiles } = await generateEvaluationReport(store);
    stdout(`Generated evaluation artifacts in ${store.runDir}:`);
    for (const file of writtenFiles) {
      stdout(`  - ${file}`);
    }
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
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
  void runEvalCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
