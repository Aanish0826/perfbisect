import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { EnvironmentFingerprint } from "@perfbisect/shared";
import type {
  AaTrialRecord,
  BisectTrialRecord,
  CalibrationRecord,
  EvalCheckpoint,
  EvalExperimentName,
  EvalRunMetadata,
  NoiseSampleRecord,
  PowerTrialRecord,
} from "./types.js";

export type AnyJsonlRecord =
  CalibrationRecord | AaTrialRecord | PowerTrialRecord | NoiseSampleRecord | BisectTrialRecord;

export const JSONL_FILE_NAMES: Readonly<Record<"calibration" | EvalExperimentName, string>> = {
  calibration: "calibration.jsonl",
  noise: "noise.jsonl",
  aa: "aa.jsonl",
  power: "power.jsonl",
  bisect: "bisect.jsonl",
};

/** Computes sample mean, stddev, and coefficient of variation (%). */
export function computeSampleStats(samples: readonly number[]): {
  mean: number;
  stddev: number;
  cvPct: number;
  median: number;
  iqr: number;
} {
  if (samples.length === 0) {
    return { mean: 0, stddev: 0, cvPct: 0, median: 0, iqr: 0 };
  }
  const mean = samples.reduce((sum, x) => sum + x, 0) / samples.length;
  const variance =
    samples.length > 1
      ? samples.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (samples.length - 1)
      : 0;
  const stddev = Math.sqrt(variance);
  const cvPct = mean > 0 ? (stddev / mean) * 100 : 0;

  const sorted = [...samples].sort((a, b) => a - b);
  const quantile = (q: number): number => {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const loVal = sorted[lo] ?? 0;
    const hiVal = sorted[hi] ?? 0;
    return lo === hi ? loVal : loVal * (1 - (pos - lo)) + hiVal * (pos - lo);
  };

  return {
    mean,
    stddev,
    cvPct,
    median: quantile(0.5),
    iqr: quantile(0.75) - quantile(0.25),
  };
}

/** Reads valid JSONL records from disk, safely ignoring any truncated trailing line on crash resume. */
export async function readJsonlRecords<T extends { trialKey: string }>(
  filePath: string,
): Promise<T[]> {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const records: T[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? "";
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as T;
      if (typeof parsed === "object" && "trialKey" in parsed) {
        records.push(parsed);
      }
    } catch (error) {
      // If the very last line was interrupted mid-flush during crash, skip it on resume.
      if (i === lines.length - 1 || (i === lines.length - 2 && lines[lines.length - 1] === "")) {
        continue;
      }
      throw new Error(
        `Corrupted JSONL record in "${filePath}" at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return records;
}

/** Manages incremental, resumable JSONL storage and checkpoints inside `eval-results/<run-id>/`. */
export class EvalRunStore {
  public readonly runDir: string;

  public constructor(evalRoot: string, runId: string) {
    this.runDir = path.resolve(evalRoot, runId);
  }

  public filePath(name: string): string {
    return path.join(this.runDir, name);
  }

  public async loadMetadata(): Promise<EvalRunMetadata | null> {
    const metaPath = this.filePath("metadata.json");
    if (!existsSync(metaPath)) {
      return null;
    }
    const raw = await readFile(metaPath, "utf8");
    return JSON.parse(raw) as EvalRunMetadata;
  }

  /**
   * Initializes or resumes a run directory, refusing to mix `docker` and `simulated`
   * results inside the same run ID.
   */
  public async initOrResume(metadata: EvalRunMetadata): Promise<EvalRunMetadata> {
    await mkdir(this.runDir, { recursive: true });
    const existing = await this.loadMetadata();
    if (existing !== null) {
      if (existing.mode !== metadata.mode) {
        throw new Error(
          `Cannot resume run "${existing.runId}" with mode "${metadata.mode}": existing run uses mode "${existing.mode}". Simulated and real Docker runs must never share a run directory.`,
        );
      }
      const updated: EvalRunMetadata = {
        ...existing,
        updatedAt: new Date().toISOString(),
      };
      await writeFile(
        this.filePath("metadata.json"),
        `${JSON.stringify(updated, null, 2)}\n`,
        "utf8",
      );
      return updated;
    }

    await writeFile(
      this.filePath("metadata.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
      "utf8",
    );
    return metadata;
  }

  public async readKind<T extends AnyJsonlRecord>(kind: T["kind"]): Promise<T[]> {
    const file = this.filePath(JSONL_FILE_NAMES[kind]);
    return await readJsonlRecords<T>(file);
  }

  public async appendRecord(record: AnyJsonlRecord): Promise<void> {
    await mkdir(this.runDir, { recursive: true });
    const file = this.filePath(JSONL_FILE_NAMES[record.kind]);
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
    await this.writeCheckpoint();
  }

  public async writeCheckpoint(): Promise<EvalCheckpoint> {
    const meta = await this.loadMetadata();
    if (meta === null) {
      throw new Error(`Missing metadata.json in "${this.runDir}"`);
    }
    const [calibration, noise, aa, power, bisect] = await Promise.all([
      this.readKind<CalibrationRecord>("calibration"),
      this.readKind<NoiseSampleRecord>("noise"),
      this.readKind<AaTrialRecord>("aa"),
      this.readKind<PowerTrialRecord>("power"),
      this.readKind<BisectTrialRecord>("bisect"),
    ]);

    const checkpoint: EvalCheckpoint = {
      runId: meta.runId,
      mode: meta.mode,
      updatedAt: new Date().toISOString(),
      completedCounts: {
        calibration: new Set(calibration.map((r) => r.trialKey)).size,
        noise: new Set(noise.map((r) => r.trialKey)).size,
        aa: new Set(aa.map((r) => r.trialKey)).size,
        power: new Set(power.map((r) => r.trialKey)).size,
        bisect: new Set(bisect.map((r) => r.trialKey)).size,
      },
    };
    await writeFile(
      this.filePath("checkpoint.json"),
      `${JSON.stringify(checkpoint, null, 2)}\n`,
      "utf8",
    );
    return checkpoint;
  }

  public async loadCheckpoint(): Promise<EvalCheckpoint | null> {
    const p = this.filePath("checkpoint.json");
    if (!existsSync(p)) return null;
    const raw = await readFile(p, "utf8");
    return JSON.parse(raw) as EvalCheckpoint;
  }
}

export interface RealBaselineSamplePool {
  sourceRunId: string;
  sourceFingerprint: EnvironmentFingerprint;
  samples: number[];
  medianMs: number;
  cvPct: number;
}

/** Loads measured real Docker baseline samples from a previous docker run for bootstrap simulation. */
export async function loadRealBaselineSamples(
  evalRoot: string,
  sourceRunId: string,
): Promise<RealBaselineSamplePool> {
  const store = new EvalRunStore(evalRoot, sourceRunId);
  const meta = await store.loadMetadata();
  if (meta === null) {
    throw new Error(`Source real run "${sourceRunId}" does not exist under "${evalRoot}"`);
  }
  if (meta.mode !== "docker") {
    throw new Error(
      `Source run "${sourceRunId}" has mode "${meta.mode}"; --samples-from must point to a real docker run`,
    );
  }

  const [noise, aa, cal, power] = await Promise.all([
    store.readKind<NoiseSampleRecord>("noise"),
    store.readKind<AaTrialRecord>("aa"),
    store.readKind<CalibrationRecord>("calibration"),
    store.readKind<PowerTrialRecord>("power"),
  ]);

  const pooled: number[] = [];
  for (const r of noise) pooled.push(...r.samples);
  for (const r of aa) {
    pooled.push(...r.baseSamples, ...r.headSamples);
  }
  for (const r of cal) pooled.push(...r.baseSamples);
  for (const r of power) pooled.push(...r.baseSamples);

  if (pooled.length < 10) {
    throw new Error(
      `Source docker run "${sourceRunId}" contains only ${pooled.length} baseline sample(s) (minimum 10 required)`,
    );
  }

  const stats = computeSampleStats(pooled);
  return {
    sourceRunId,
    sourceFingerprint: meta.fingerprint,
    samples: pooled,
    medianMs: stats.median,
    cvPct: stats.cvPct,
  };
}
