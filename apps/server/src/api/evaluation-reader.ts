import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ContainerLimits } from "@perfbisect/shared";
import { clopperPearsonInterval } from "@perfbisect/stats";
import type { ApiEvaluationResponse } from "./types.js";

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

async function readJsonlSafe<T extends { trialKey: string }>(filePath: string): Promise<T[]> {
  if (!existsSync(filePath)) return [];
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const rows: T[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as T;
      if (typeof parsed === "object" && "trialKey" in parsed) {
        rows.push(parsed);
      }
    } catch {
      // Ignore partial trailing line
    }
  }
  return rows;
}

/**
 * Reads the latest published evaluation run directly from `eval-results/published/<run-id>/`
 * JSONL records and `metadata.json` (never parsing Markdown).
 */
export async function readLatestPublishedEvaluation(
  publishedDir: string,
): Promise<ApiEvaluationResponse> {
  if (!existsSync(publishedDir)) {
    return { available: false, runId: null, publishedRuns: [], summary: null };
  }

  const entries = await readdir(publishedDir, { withFileTypes: true });
  const runDirs: Array<{ runId: string; meta: PublishedMetadataJson }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(publishedDir, entry.name, "metadata.json");
    if (!existsSync(metaPath)) continue;
    try {
      const metaRaw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(metaRaw) as PublishedMetadataJson;
      runDirs.push({ runId: entry.name, meta });
    } catch {
      // Skip malformed directory
    }
  }

  if (runDirs.length === 0) {
    return { available: false, runId: null, publishedRuns: [], summary: null };
  }

  runDirs.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
  const publishedRuns = runDirs.map((d) => d.runId);
  const chosen = runDirs[0];
  if (chosen === undefined) {
    return { available: false, runId: null, publishedRuns: [], summary: null };
  }

  const runPath = path.join(publishedDir, chosen.runId);
  const [calRows, noiseRows, aaRows, powerRows, bisectRows] = await Promise.all([
    readJsonlSafe<RawCalRow>(path.join(runPath, "calibration.jsonl")),
    readJsonlSafe<RawNoiseRow>(path.join(runPath, "noise.jsonl")),
    readJsonlSafe<RawAaRow>(path.join(runPath, "aa.jsonl")),
    readJsonlSafe<RawPowerRow>(path.join(runPath, "power.jsonl")),
    readJsonlSafe<RawBisectRow>(path.join(runPath, "bisect.jsonl")),
  ]);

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
