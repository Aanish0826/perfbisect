import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ContainerLimits } from "@perfbisect/shared";
import { clopperPearsonInterval } from "@perfbisect/stats";
import type { ApiEvaluationResponse, ApiEvaluationRunDiagnostic } from "./types.js";

export const DEFAULT_PUBLISHED_EVAL_REL_DIR = path.join("eval-results", "published");

const EXPECTED_JSONL_FILES = [
  "calibration.jsonl",
  "noise.jsonl",
  "aa.jsonl",
  "power.jsonl",
  "bisect.jsonl",
] as const;

interface PublishedMetadataJson {
  runId: string;
  mode: "docker" | "simulated";
  seed: number;
  createdAt: string;
  updatedAt: string;
  gitCommit: string;
  nodeVersion: string;
  dockerImage: string;
  dockerImageDigest: string;
  fingerprint: {
    os: string;
    arch: string;
    cpuModel: string;
    cpuCores: number;
    runnerType: string;
    image?: string | null;
    containerLimits?: ContainerLimits | null;
  };
  config: {
    alpha: number;
    thresholdPct: number;
    samples: number;
    warmup: number;
    simulatedNoiseSource: string;
  };
}

interface RawCalRow {
  trialKey: string;
  nominalEffectPct: number;
  measuredEffectPct: number;
  baseSamples: number[];
  cvBasePct: number;
}

interface RawNoiseRow {
  trialKey: string;
  samples: number[];
  cvPct: number;
}

interface RawAaRow {
  trialKey: string;
  rawPRejected: boolean;
  decisionRejected: boolean;
  baseSamples: number[];
  headSamples: number[];
  cvBasePct: number;
  cvHeadPct: number;
}

interface RawPowerRow {
  trialKey: string;
  nominalEffectPct: number;
  measuredEffectPct: number;
  detected: boolean;
  changePct: number;
  baseSamples: number[];
  cvBasePct: number;
}

interface RawBisectRow {
  trialKey: string;
  length: number;
  ceilLog2N: number;
  outcome: "exact" | "off_by_one" | "wrong" | "inconclusive";
  probesUsed: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Resolves the monorepo root by walking upward from this module (independent of `process.cwd()`).
 */
export function findRepoRoot(startDir?: string): string {
  const initialDir = path.resolve(startDir ?? path.dirname(fileURLToPath(import.meta.url)));
  let current = initialDir;

  for (let depth = 0; depth < 10; depth++) {
    const pkgPath = path.join(current, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (isPlainObject(parsed) && Array.isArray(parsed["workspaces"])) {
          return current;
        }
      } catch {
        // Ignore unreadable package.json while searching upward
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return path.resolve(initialDir, "..", "..", "..", "..");
}

/**
 * Resolves the published evaluation root directory independently of `process.cwd()`.
 * Relative overrides (from `EVAL_PUBLISHED_DIR` or default `eval-results/published`)
 * resolve from the repository root.
 */
export function resolvePublishedEvalDir(configuredDir?: string, repoRoot?: string): string {
  const root = repoRoot ?? findRepoRoot();
  const trimmed = configuredDir?.trim();
  const target =
    trimmed !== undefined && trimmed.length > 0 ? trimmed : DEFAULT_PUBLISHED_EVAL_REL_DIR;
  return path.isAbsolute(target) ? path.normalize(target) : path.resolve(root, target);
}

function validateMetadata(parsed: unknown): {
  meta: PublishedMetadataJson | null;
  errors: string[];
} {
  if (!isPlainObject(parsed)) {
    return { meta: null, errors: ["root must be a JSON object"] };
  }

  const errors: string[] = [];
  if (!isNonEmptyString(parsed["runId"])) errors.push("missing/invalid runId");
  if (parsed["mode"] !== "docker" && parsed["mode"] !== "simulated") {
    errors.push("missing/invalid mode");
  }
  if (!isFiniteNumber(parsed["seed"])) errors.push("missing/invalid seed");
  if (!isNonEmptyString(parsed["updatedAt"])) errors.push("missing/invalid updatedAt");
  if (typeof parsed["gitCommit"] !== "string") errors.push("missing/invalid gitCommit");
  if (typeof parsed["nodeVersion"] !== "string") errors.push("missing/invalid nodeVersion");
  if (typeof parsed["dockerImage"] !== "string") errors.push("missing/invalid dockerImage");
  if (typeof parsed["dockerImageDigest"] !== "string") {
    errors.push("missing/invalid dockerImageDigest");
  }

  const fp = parsed["fingerprint"];
  if (
    !isPlainObject(fp) ||
    typeof fp["os"] !== "string" ||
    typeof fp["arch"] !== "string" ||
    typeof fp["cpuModel"] !== "string" ||
    !isFiniteNumber(fp["cpuCores"]) ||
    typeof fp["runnerType"] !== "string"
  ) {
    errors.push("missing/invalid fingerprint");
  }

  const cfg = parsed["config"];
  if (
    !isPlainObject(cfg) ||
    !isFiniteNumber(cfg["alpha"]) ||
    !isFiniteNumber(cfg["thresholdPct"]) ||
    !isFiniteNumber(cfg["samples"]) ||
    !isFiniteNumber(cfg["warmup"]) ||
    typeof cfg["simulatedNoiseSource"] !== "string"
  ) {
    errors.push("missing/invalid config");
  }

  if (errors.length > 0) {
    return { meta: null, errors };
  }

  return {
    meta: parsed as unknown as PublishedMetadataJson,
    errors: [],
  };
}

function computeStats(samples: readonly number[]): {
  cvPct: number;
  median: number;
} {
  if (samples.length === 0) return { cvPct: 0, median: 0 };
  const mean = samples.reduce((s, x) => s + x, 0) / samples.length;
  const variance =
    samples.length > 1
      ? samples.reduce((s, x) => s + (x - mean) ** 2, 0) / (samples.length - 1)
      : 0;
  const cvPct = mean > 0 ? (Math.sqrt(variance) / mean) * 100 : 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  const lower = sorted[mid - 1] ?? upper;
  const median = sorted.length % 2 === 1 ? upper : (lower + upper) / 2;
  return { cvPct, median };
}

function asFiniteNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const nums: number[] = [];
  for (const item of value) {
    if (!isFiniteNumber(item)) return null;
    nums.push(item);
  }
  return nums;
}

function parseCalRow(obj: Record<string, unknown>): RawCalRow | null {
  const baseSamples = asFiniteNumberArray(obj["baseSamples"]);
  if (
    !isNonEmptyString(obj["trialKey"]) ||
    !isFiniteNumber(obj["nominalEffectPct"]) ||
    !isFiniteNumber(obj["measuredEffectPct"]) ||
    baseSamples === null ||
    !isFiniteNumber(obj["cvBasePct"])
  ) {
    return null;
  }
  return {
    trialKey: obj["trialKey"],
    nominalEffectPct: obj["nominalEffectPct"],
    measuredEffectPct: obj["measuredEffectPct"],
    baseSamples,
    cvBasePct: obj["cvBasePct"],
  };
}

function parseNoiseRow(obj: Record<string, unknown>): RawNoiseRow | null {
  const samples = asFiniteNumberArray(obj["samples"]);
  if (!isNonEmptyString(obj["trialKey"]) || samples === null || !isFiniteNumber(obj["cvPct"])) {
    return null;
  }
  return {
    trialKey: obj["trialKey"],
    samples,
    cvPct: obj["cvPct"],
  };
}

function parseAaRow(obj: Record<string, unknown>): RawAaRow | null {
  const baseSamples = asFiniteNumberArray(obj["baseSamples"]);
  const headSamples = asFiniteNumberArray(obj["headSamples"]);
  if (
    !isNonEmptyString(obj["trialKey"]) ||
    typeof obj["rawPRejected"] !== "boolean" ||
    typeof obj["decisionRejected"] !== "boolean" ||
    baseSamples === null ||
    headSamples === null ||
    !isFiniteNumber(obj["cvBasePct"]) ||
    !isFiniteNumber(obj["cvHeadPct"])
  ) {
    return null;
  }
  return {
    trialKey: obj["trialKey"],
    rawPRejected: obj["rawPRejected"],
    decisionRejected: obj["decisionRejected"],
    baseSamples,
    headSamples,
    cvBasePct: obj["cvBasePct"],
    cvHeadPct: obj["cvHeadPct"],
  };
}

function parsePowerRow(obj: Record<string, unknown>): RawPowerRow | null {
  const baseSamples = asFiniteNumberArray(obj["baseSamples"]);
  if (
    !isNonEmptyString(obj["trialKey"]) ||
    !isFiniteNumber(obj["nominalEffectPct"]) ||
    !isFiniteNumber(obj["measuredEffectPct"]) ||
    typeof obj["detected"] !== "boolean" ||
    !isFiniteNumber(obj["changePct"]) ||
    baseSamples === null ||
    !isFiniteNumber(obj["cvBasePct"])
  ) {
    return null;
  }
  return {
    trialKey: obj["trialKey"],
    nominalEffectPct: obj["nominalEffectPct"],
    measuredEffectPct: obj["measuredEffectPct"],
    detected: obj["detected"],
    changePct: obj["changePct"],
    baseSamples,
    cvBasePct: obj["cvBasePct"],
  };
}

function parseBisectRow(obj: Record<string, unknown>): RawBisectRow | null {
  const outcome = obj["outcome"];
  if (
    !isNonEmptyString(obj["trialKey"]) ||
    !isFiniteNumber(obj["length"]) ||
    !isFiniteNumber(obj["ceilLog2N"]) ||
    (outcome !== "exact" &&
      outcome !== "off_by_one" &&
      outcome !== "wrong" &&
      outcome !== "inconclusive") ||
    !isFiniteNumber(obj["probesUsed"])
  ) {
    return null;
  }
  return {
    trialKey: obj["trialKey"],
    length: obj["length"],
    ceilLog2N: obj["ceilLog2N"],
    outcome,
    probesUsed: obj["probesUsed"],
  };
}

async function readJsonlWithDiagnostics<T>(
  filePath: string,
  parseRow: (obj: Record<string, unknown>) => T | null,
): Promise<{ exists: boolean; rows: T[]; invalidLines: number }> {
  if (!existsSync(filePath)) {
    return { exists: false, rows: [], invalidLines: 0 };
  }
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const rows: T[] = [];
  let invalidLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? "";
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        const row = parseRow(parsed);
        if (row !== null) {
          rows.push(row);
        } else {
          invalidLines++;
        }
      } else {
        invalidLines++;
      }
    } catch {
      // Allow an incomplete trailing line only when earlier valid records exist (crash-resume safe)
      const isLastLine =
        i === lines.length - 1 ||
        (i === lines.length - 2 && (lines[lines.length - 1] ?? "") === "");
      if (!(isLastLine && rows.length > 0)) {
        invalidLines++;
      }
    }
  }
  return { exists: true, rows, invalidLines };
}

function formatRunDiagnosticsSummary(diagnostics: readonly ApiEvaluationRunDiagnostic[]): string {
  return diagnostics
    .map((d) => {
      const parts: string[] = [];
      if (d.missingFiles.length > 0) {
        parts.push(`missing: ${d.missingFiles.join(", ")}`);
      }
      if (d.invalidFiles.length > 0) {
        parts.push(`invalid: ${d.invalidFiles.join(", ")}`);
      }
      return `${d.runId} (${parts.join("; ")})`;
    })
    .join(" | ");
}

/**
 * Reads the latest published evaluation run directly from `eval-results/published/<run-id>/`
 * JSONL records and `metadata.json` (never parsing Markdown).
 */
export async function readLatestPublishedEvaluation(
  publishedDir?: string,
): Promise<ApiEvaluationResponse> {
  const searchedDir = resolvePublishedEvalDir(publishedDir);

  if (!existsSync(searchedDir)) {
    return {
      available: false,
      runId: null,
      publishedRuns: [],
      searchedDir,
      emptyReason: `Searched "${searchedDir}", but the directory does not exist.`,
      runDiagnostics: [],
      summary: null,
    };
  }

  try {
    const dirInfo = await stat(searchedDir);
    if (!dirInfo.isDirectory()) {
      return {
        available: false,
        runId: null,
        publishedRuns: [],
        searchedDir,
        emptyReason: `Searched "${searchedDir}", which is not a directory.`,
        runDiagnostics: [],
        summary: null,
      };
    }
  } catch {
    return {
      available: false,
      runId: null,
      publishedRuns: [],
      searchedDir,
      emptyReason: `Searched "${searchedDir}", but could not read directory metadata.`,
      runDiagnostics: [],
      summary: null,
    };
  }

  const entries = (await readdir(searchedDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  interface LoadedCandidateRun {
    runId: string;
    meta: PublishedMetadataJson;
    calRows: RawCalRow[];
    noiseRows: RawNoiseRow[];
    aaRows: RawAaRow[];
    powerRows: RawPowerRow[];
    bisectRows: RawBisectRow[];
  }

  const runDirs: LoadedCandidateRun[] = [];
  const runDiagnostics: ApiEvaluationRunDiagnostic[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runPath = path.join(searchedDir, entry.name);
    const metaPath = path.join(runPath, "metadata.json");
    const missingFiles: string[] = [];
    const invalidFiles: string[] = [];

    let validMeta: PublishedMetadataJson | null = null;
    if (!existsSync(metaPath) || !statSync(metaPath).isFile()) {
      missingFiles.push("metadata.json");
    } else {
      try {
        const metaRaw = await readFile(metaPath, "utf8");
        const parsed: unknown = JSON.parse(metaRaw);
        const validation = validateMetadata(parsed);
        if (validation.meta === null) {
          invalidFiles.push(`metadata.json (${validation.errors.join(", ")})`);
        } else {
          validMeta = validation.meta;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid JSON";
        invalidFiles.push(`metadata.json (${msg})`);
      }
    }

    const [calRes, noiseRes, aaRes, powerRes, bisectRes] = await Promise.all([
      readJsonlWithDiagnostics(path.join(runPath, "calibration.jsonl"), parseCalRow),
      readJsonlWithDiagnostics(path.join(runPath, "noise.jsonl"), parseNoiseRow),
      readJsonlWithDiagnostics(path.join(runPath, "aa.jsonl"), parseAaRow),
      readJsonlWithDiagnostics(path.join(runPath, "power.jsonl"), parsePowerRow),
      readJsonlWithDiagnostics(path.join(runPath, "bisect.jsonl"), parseBisectRow),
    ]);

    const jsonlResults = [
      { name: "calibration.jsonl", res: calRes },
      { name: "noise.jsonl", res: noiseRes },
      { name: "aa.jsonl", res: aaRes },
      { name: "power.jsonl", res: powerRes },
      { name: "bisect.jsonl", res: bisectRes },
    ] as const;

    const totalValidRows = jsonlResults.reduce((acc, item) => acc + item.res.rows.length, 0);
    for (const item of jsonlResults) {
      if (item.res.exists && item.res.invalidLines > 0 && item.res.rows.length === 0) {
        invalidFiles.push(`${item.name} (${item.res.invalidLines} invalid record(s))`);
      }
    }

    if (validMeta === null) {
      runDiagnostics.push({ runId: entry.name, missingFiles, invalidFiles });
      continue;
    }

    if (totalValidRows === 0) {
      for (const name of EXPECTED_JSONL_FILES) {
        const matched = jsonlResults.find((item) => item.name === name);
        if (matched !== undefined && !matched.res.exists) {
          missingFiles.push(name);
        } else if (
          matched !== undefined &&
          matched.res.exists &&
          matched.res.rows.length === 0 &&
          matched.res.invalidLines === 0
        ) {
          invalidFiles.push(`${name} (empty)`);
        }
      }
      runDiagnostics.push({ runId: entry.name, missingFiles, invalidFiles });
      continue;
    }

    runDirs.push({
      runId: entry.name,
      meta: validMeta,
      calRows: calRes.rows,
      noiseRows: noiseRes.rows,
      aaRows: aaRes.rows,
      powerRows: powerRes.rows,
      bisectRows: bisectRes.rows,
    });
  }

  if (runDirs.length === 0) {
    const emptyReason =
      runDiagnostics.length === 0
        ? `Searched "${searchedDir}". No evaluation run subdirectories were found (expected "<run-id>/metadata.json" alongside JSONL result files).`
        : `Searched "${searchedDir}". Found ${runDiagnostics.length} candidate director${runDiagnostics.length === 1 ? "y" : "ies"}, none loadable: ${formatRunDiagnosticsSummary(runDiagnostics)}.`;
    return {
      available: false,
      runId: null,
      publishedRuns: [],
      searchedDir,
      emptyReason,
      runDiagnostics,
      summary: null,
    };
  }

  runDirs.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
  const publishedRuns = runDirs.map((d) => d.runId);
  const chosen = runDirs[0];
  if (chosen === undefined) {
    return {
      available: false,
      runId: null,
      publishedRuns: [],
      searchedDir,
      emptyReason: `Searched "${searchedDir}". No valid evaluation runs found.`,
      runDiagnostics,
      summary: null,
    };
  }

  const { calRows, noiseRows, aaRows, powerRows, bisectRows } = chosen;

  const aaSummary =
    aaRows.length > 0
      ? (() => {
          const rawPRejections = aaRows.filter((r) => r.rawPRejected).length;
          const decisionRejections = aaRows.filter((r) => r.decisionRejected).length;
          return {
            trials: aaRows.length,
            rawPRejections,
            rawPFpr: clopperPearsonInterval(rawPRejections, aaRows.length, 0.95),
            decisionRejections,
            decisionFpr: clopperPearsonInterval(decisionRejections, aaRows.length, 0.95),
          };
        })()
      : null;

  const calByEffect = new Map(calRows.map((c) => [c.nominalEffectPct, c]));
  const powerByEffect = new Map<number, RawPowerRow[]>();
  for (const row of powerRows) {
    const list = powerByEffect.get(row.nominalEffectPct);
    if (list === undefined) {
      powerByEffect.set(row.nominalEffectPct, [row]);
    } else {
      list.push(row);
    }
  }

  const powerSummary = Array.from(powerByEffect.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([nominalEffectPct, rows]) => {
      const detections = rows.filter((r) => r.detected).length;
      const cal = calByEffect.get(nominalEffectPct);
      const meanMeasuredChangePct = rows.reduce((s, r) => s + r.changePct, 0) / rows.length;
      return {
        nominalEffectPct,
        measuredEffectPct: cal?.measuredEffectPct ?? meanMeasuredChangePct,
        trials: rows.length,
        detections,
        recall: clopperPearsonInterval(detections, rows.length, 0.95),
        meanMeasuredChangePct,
      };
    });

  const mdeRow = powerSummary.find((p) => p.recall.rate >= 0.9);
  const minimumDetectableEffectPct = mdeRow?.measuredEffectPct ?? null;

  const baselineArrays: number[][] = [];
  const sampleCvs: number[] = [];
  for (const r of noiseRows) {
    baselineArrays.push(r.samples);
    sampleCvs.push(r.cvPct);
  }
  for (const r of aaRows) {
    baselineArrays.push(r.baseSamples, r.headSamples);
    sampleCvs.push(r.cvBasePct, r.cvHeadPct);
  }
  for (const r of calRows) {
    baselineArrays.push(r.baseSamples);
    sampleCvs.push(r.cvBasePct);
  }
  for (const r of powerRows) {
    baselineArrays.push(r.baseSamples);
    sampleCvs.push(r.cvBasePct);
  }

  const noiseSummary =
    baselineArrays.length > 0
      ? (() => {
          const flat = baselineArrays.flat();
          const pooled = computeStats(flat);
          const cvs = computeStats(sampleCvs);
          return {
            totalSampleArrays: baselineArrays.length,
            totalSamplePoints: flat.length,
            pooledCvPct: pooled.cvPct,
            medianSampleCvPct: cvs.median,
            minSampleCvPct: Math.min(...sampleCvs),
            maxSampleCvPct: Math.max(...sampleCvs),
            medianBaselineMs: pooled.median,
          };
        })()
      : null;

  const bisectByLen = new Map<number, RawBisectRow[]>();
  for (const row of bisectRows) {
    const list = bisectByLen.get(row.length);
    if (list === undefined) {
      bisectByLen.set(row.length, [row]);
    } else {
      list.push(row);
    }
  }

  const bisectSummary = Array.from(bisectByLen.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([length, rows]) => {
      const exactCount = rows.filter((r) => r.outcome === "exact").length;
      const offByOneCount = rows.filter((r) => r.outcome === "off_by_one").length;
      const wrongCount = rows.filter((r) => r.outcome === "wrong").length;
      const inconclusiveCount = rows.filter((r) => r.outcome === "inconclusive").length;
      const avgProbesUsed = rows.reduce((s, r) => s + r.probesUsed, 0) / rows.length;
      const maxProbesUsed = Math.max(...rows.map((r) => r.probesUsed));
      return {
        length,
        ceilLog2N: rows[0]?.ceilLog2N ?? Math.ceil(Math.log2(Math.max(1, length))),
        trials: rows.length,
        exactCount,
        offByOneCount,
        wrongCount,
        inconclusiveCount,
        exactRate: clopperPearsonInterval(exactCount, rows.length, 0.95),
        offByOneRate: clopperPearsonInterval(offByOneCount, rows.length, 0.95),
        inconclusiveRate: clopperPearsonInterval(inconclusiveCount, rows.length, 0.95),
        avgProbesUsed,
        maxProbesUsed,
      };
    });

  return {
    available: true,
    runId: chosen.runId,
    publishedRuns,
    searchedDir,
    emptyReason: null,
    runDiagnostics,
    summary: {
      mode: chosen.meta.mode,
      seed: chosen.meta.seed,
      date: chosen.meta.updatedAt,
      gitCommit: chosen.meta.gitCommit,
      nodeVersion: chosen.meta.nodeVersion,
      dockerImage: chosen.meta.dockerImage,
      dockerImageDigest: chosen.meta.dockerImageDigest,
      fingerprint: {
        os: chosen.meta.fingerprint.os,
        arch: chosen.meta.fingerprint.arch,
        cpuModel: chosen.meta.fingerprint.cpuModel,
        cpuCores: chosen.meta.fingerprint.cpuCores,
        runnerType: chosen.meta.fingerprint.runnerType,
        image: chosen.meta.fingerprint.image ?? null,
        containerLimits: chosen.meta.fingerprint.containerLimits ?? null,
      },
      config: chosen.meta.config,
      noise: noiseSummary,
      aa: aaSummary,
      power: powerSummary,
      minimumDetectableEffectPct,
      bisect: bisectSummary,
    },
  };
}
