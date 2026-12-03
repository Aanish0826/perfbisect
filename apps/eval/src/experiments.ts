import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  DEFAULT_DOCKER_LIMITS,
  DockerRunner,
  GitService,
  collectEnvironmentFingerprint,
  executeInterleavedComparison,
  runBisectPipeline,
} from "@perfbisect/server";
import type { EnvironmentFingerprint } from "@perfbisect/shared";
import { clopperPearsonInterval, compareBenchmarks, createSeededRng } from "@perfbisect/stats";
import {
  BootstrapSimulatedRunner,
  type SimulatedNoiseSource,
  samplePairedArrays,
} from "./sim-runner.js";
import { EvalRunStore, computeSampleStats, loadRealBaselineSamples } from "./store.js";
import type {
  AaSummary,
  AaTrialRecord,
  BisectLengthSummary,
  BisectTrialOutcome,
  BisectTrialRecord,
  CalibrationRecord,
  EvalExperimentName,
  EvalMode,
  EvalReportSummary,
  EvalRunMetadata,
  NoiseSampleRecord,
  NoiseSummary,
  PowerEffectSummary,
  PowerTrialRecord,
} from "./types.js";
import { createEvalBisectRepo, createEvalCompareRepo } from "./workload-repo.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_EVAL_EFFECTS = [2, 5, 10, 20, 30] as const;
export const DEFAULT_BISECT_LENGTHS = [4, 8, 16, 32] as const;
export const DEFAULT_DOCKER_IMAGE = "node:20-bookworm-slim";

export interface RunEvalOptions {
  evalRoot: string;
  repoRoot: string;
  runId: string;
  mode: EvalMode;
  experiments: readonly EvalExperimentName[];
  seed?: number;
  aaTrials?: number;
  powerTrials?: number;
  bisectTrials?: number;
  noiseTrials?: number;
  effects?: readonly number[];
  bisectLengths?: readonly number[];
  bisectEffectPct?: number;
  samples?: number;
  warmup?: number;
  alpha?: number;
  thresholdPct?: number;
  maxBisectCommits?: number;
  bisectMaxExtraRounds?: number;
  dockerImage?: string;
  sourceRealRunId?: string;
  fallbackNoiseCvPct?: number;
  onProgress?: (line: string) => void;
}

async function resolveGitHead(repoRoot: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"]);
    return stdout.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

async function resolveDockerImageDigest(image: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("docker", [
      "image",
      "inspect",
      image,
      "--format",
      "{{index .RepoDigests 0}}",
    ]);
    const digest = stdout.trim();
    return digest.length > 0 ? digest : "unknown";
  } catch {
    return "unknown";
  }
}

async function resolveNoiseSourceForSimulated(options: {
  evalRoot: string;
  sourceRealRunId?: string;
  fallbackCvPct: number;
}): Promise<{
  noiseSource: SimulatedNoiseSource;
  noiseLabel: string;
  sourceFingerprint?: EnvironmentFingerprint;
}> {
  if (options.sourceRealRunId !== undefined) {
    const pool = await loadRealBaselineSamples(options.evalRoot, options.sourceRealRunId);
    return {
      noiseSource: { realBaselineSamples: pool.samples },
      noiseLabel: `bootstrap-resampled from real docker run "${pool.sourceRunId}" (${pool.samples.length} measured samples, pooled CV=${pool.cvPct.toFixed(2)}%)`,
      sourceFingerprint: pool.sourceFingerprint,
    };
  }
  return {
    noiseSource: { fallbackMedianMs: 20, fallbackCvPct: options.fallbackCvPct },
    noiseLabel: `parametric Gaussian fallback (CV=${options.fallbackCvPct.toFixed(2)}%, uncalibrated — pass --samples-from <docker-run-id> to resample measured Docker samples)`,
  };
}

/** Runs configured evaluation experiments incrementally with JSONL checkpointing. */
export async function runEvaluationSuite(options: RunEvalOptions): Promise<EvalReportSummary> {
  const seed = options.seed ?? 20261203;
  const alpha = options.alpha ?? 0.01;
  const thresholdPct = options.thresholdPct ?? 5;
  const samples = options.samples ?? 20;
  const warmup = options.warmup ?? 3;
  const maxBisectCommits = options.maxBisectCommits ?? 64;
  const bisectMaxExtraRounds = options.bisectMaxExtraRounds ?? 15;
  const dockerImage = options.dockerImage ?? DEFAULT_DOCKER_IMAGE;
  const effects = options.effects ?? DEFAULT_EVAL_EFFECTS;
  const bisectLengths = options.bisectLengths ?? DEFAULT_BISECT_LENGTHS;
  const bisectEffectPct = options.bisectEffectPct ?? 30;
  const fallbackCvPct = options.fallbackNoiseCvPct ?? 2.5;

  const aaTrials = options.aaTrials ?? (options.mode === "docker" ? 10 : 200);
  const powerTrials = options.powerTrials ?? (options.mode === "docker" ? 10 : 200);
  const bisectTrials = options.bisectTrials ?? (options.mode === "docker" ? 4 : 40);
  const noiseTrials = options.noiseTrials ?? (options.mode === "docker" ? 5 : 20);

  const log = options.onProgress ?? (() => undefined);
  const store = new EvalRunStore(options.evalRoot, options.runId);
  const gitCommit = await resolveGitHead(options.repoRoot);

  let noiseSource: SimulatedNoiseSource = {};
  let simulatedNoiseSourceLabel = "real Docker container execution";
  let fingerprint = collectEnvironmentFingerprint(
    options.mode === "docker"
      ? {
          runnerType: "docker",
          image: dockerImage,
          containerLimits: DEFAULT_DOCKER_LIMITS,
        }
      : { runnerType: "fake" },
  );
  let dockerImageDigest = "not-applicable-simulated";

  if (options.mode === "docker") {
    dockerImageDigest = await resolveDockerImageDigest(dockerImage);
  } else {
    const sim = await resolveNoiseSourceForSimulated({
      evalRoot: options.evalRoot,
      ...(options.sourceRealRunId !== undefined
        ? { sourceRealRunId: options.sourceRealRunId }
        : {}),
      fallbackCvPct,
    });
    noiseSource = sim.noiseSource;
    simulatedNoiseSourceLabel = sim.noiseLabel;
    if (sim.sourceFingerprint !== undefined) {
      fingerprint = sim.sourceFingerprint;
    }
  }

  const nowIso = new Date().toISOString();
  const metadata = await store.initOrResume({
    runId: options.runId,
    mode: options.mode,
    seed,
    createdAt: nowIso,
    updatedAt: nowIso,
    gitCommit,
    nodeVersion: process.version,
    dockerImage,
    dockerImageDigest,
    fingerprint,
    config: {
      alpha,
      thresholdPct,
      samples,
      warmup,
      maxBisectCommits,
      bisectMaxExtraRounds,
      ...(options.sourceRealRunId !== undefined
        ? { sourceRealRunId: options.sourceRealRunId }
        : {}),
      simulatedNoiseSource: simulatedNoiseSourceLabel,
      ...(options.sourceRealRunId === undefined && options.mode === "simulated"
        ? { simulatedBaselineCvPct: fallbackCvPct }
        : {}),
    },
  });

  const gitService = new GitService();
  const selected = new Set(options.experiments);

  // 1. Noise characterization (standalone baseline runs if requested)
  if (selected.has("noise")) {
    const existing = await store.readKind<NoiseSampleRecord>("noise");
    const seenKeys = new Set(existing.map((r) => r.trialKey));

    for (let t = 0; t < noiseTrials; t++) {
      const trialKey = `noise:${t}`;
      if (seenKeys.has(trialKey)) continue;

      const trialSeed = (seed ^ Math.imul(t + 1, 0x85ebca6b)) >>> 0;
      const t0 = Date.now();
      let measuredSamples: number[];

      if (options.mode === "docker") {
        const repo = await createEvalCompareRepo({
          effectPct: 0,
          samples,
          warmup,
          alpha,
          thresholdPct,
          image: dockerImage,
        });
        try {
          const exec = await executeInterleavedComparison({
            repoDir: repo.repoDir,
            baseSha: repo.baseSha,
            headSha: repo.headSha,
            gitService,
            runner: new DockerRunner(),
          });
          measuredSamples = exec.benchmarks[0]?.baseSamples ?? [];
        } finally {
          await repo.cleanup();
        }
      } else {
        measuredSamples = samplePairedArrays({
          samples,
          effectPct: 0,
          seed: trialSeed,
          noise: noiseSource,
        }).baseSamples;
      }

      const st = computeSampleStats(measuredSamples);
      await store.appendRecord({
        kind: "noise",
        trialKey,
        trialIndex: t,
        seed: trialSeed,
        samples: measuredSamples,
        median: st.median,
        mean: st.mean,
        stddev: st.stddev,
        cvPct: st.cvPct,
        iqr: st.iqr,
        durationMs: Date.now() - t0,
        timestamp: new Date().toISOString(),
      });
      log(`[noise] completed ${t + 1}/${noiseTrials} (CV=${st.cvPct.toFixed(2)}%)`);
    }
  }

  // 2. A/A false-positive rate
  if (selected.has("aa")) {
    const existing = await store.readKind<AaTrialRecord>("aa");
    const seenKeys = new Set(existing.map((r) => r.trialKey));

    for (let t = 0; t < aaTrials; t++) {
      const trialKey = `aa:${t}`;
      if (seenKeys.has(trialKey)) continue;

      const trialSeed = (seed ^ Math.imul(t + 101, 0xc2b2ae35)) >>> 0;
      const t0 = Date.now();
      let baseSamples: number[];
      let headSamples: number[];

      if (options.mode === "docker") {
        const repo = await createEvalCompareRepo({
          effectPct: 0,
          samples,
          warmup,
          alpha,
          thresholdPct,
          image: dockerImage,
        });
        try {
          const exec = await executeInterleavedComparison({
            repoDir: repo.repoDir,
            baseSha: repo.baseSha,
            headSha: repo.headSha,
            gitService,
            runner: new DockerRunner(),
          });
          baseSamples = exec.benchmarks[0]?.baseSamples ?? [];
          headSamples = exec.benchmarks[0]?.headSamples ?? [];
        } finally {
          await repo.cleanup();
        }
      } else {
        const paired = samplePairedArrays({
          samples,
          effectPct: 0,
          seed: trialSeed,
          noise: noiseSource,
        });
        baseSamples = paired.baseSamples;
        headSamples = paired.headSamples;
      }

      const report = compareBenchmarks(
        [
          {
            name: "sort_seeded_array",
            unit: "ms",
            direction: "lower_is_better",
            baseSamples,
            headSamples,
          },
        ],
        { alpha, thresholdPct, seed: trialSeed },
      );

      const bench = report.benchmarks[0];
      const baseSt = computeSampleStats(baseSamples);
      const headSt = computeSampleStats(headSamples);
      const rawPValue = bench?.mannWhitney.pValue ?? 1;
      const adjustedPValue = bench?.adjustedPValue ?? 1;

      await store.appendRecord({
        kind: "aa",
        trialKey,
        trialIndex: t,
        seed: trialSeed,
        rawPValue,
        adjustedPValue,
        rawPRejected: rawPValue < alpha,
        decisionRejected: report.overallVerdict === "regression",
        verdict: report.overallVerdict,
        changePct: bench?.effect.changePct ?? 0,
        baseMedian: baseSt.median,
        headMedian: headSt.median,
        cvBasePct: baseSt.cvPct,
        cvHeadPct: headSt.cvPct,
        baseSamples,
        headSamples,
        durationMs: Date.now() - t0,
        timestamp: new Date().toISOString(),
      });
      log(`[aa] completed ${t + 1}/${aaTrials} (verdict=${report.overallVerdict})`);
    }
  }

  // 3. Calibration + Detection power by effect size
  if (selected.has("power")) {
    const existingCal = await store.readKind<CalibrationRecord>("calibration");
    const calMap = new Map(existingCal.map((c) => [c.nominalEffectPct, c]));

    const existingPower = await store.readKind<PowerTrialRecord>("power");
    const seenPower = new Set(existingPower.map((r) => r.trialKey));

    for (const effectPct of effects) {
      let cal = calMap.get(effectPct);
      if (cal === undefined) {
        const calSeed = (seed ^ Math.imul(effectPct + 7, 0x27d4eb2f)) >>> 0;
        const t0 = Date.now();
        let baseSamples: number[];
        let headSamples: number[];

        if (options.mode === "docker") {
          const calSamples = Math.max(samples, 25);
          const repo = await createEvalCompareRepo({
            effectPct,
            samples: calSamples,
            warmup,
            alpha,
            thresholdPct,
            image: dockerImage,
          });
          try {
            const exec = await executeInterleavedComparison({
              repoDir: repo.repoDir,
              baseSha: repo.baseSha,
              headSha: repo.headSha,
              gitService,
              runner: new DockerRunner(),
            });
            baseSamples = exec.benchmarks[0]?.baseSamples ?? [];
            headSamples = exec.benchmarks[0]?.headSamples ?? [];
          } finally {
            await repo.cleanup();
          }
        } else {
          const paired = samplePairedArrays({
            samples: Math.max(samples, 100),
            effectPct,
            seed: calSeed,
            noise: noiseSource,
          });
          baseSamples = paired.baseSamples;
          headSamples = paired.headSamples;
        }

        const report = compareBenchmarks(
          [
            {
              name: "sort_seeded_array",
              unit: "ms",
              direction: "lower_is_better",
              baseSamples,
              headSamples,
            },
          ],
          { alpha, thresholdPct, seed: calSeed },
        );
        const bench = report.benchmarks[0];
        const baseSt = computeSampleStats(baseSamples);
        const headSt = computeSampleStats(headSamples);

        cal = {
          kind: "calibration",
          trialKey: `cal:${effectPct}`,
          nominalEffectPct: effectPct,
          measuredEffectPct: bench?.effect.changePct ?? effectPct,
          baseMedian: baseSt.median,
          headMedian: headSt.median,
          ciLowerPct: bench?.effect.ciLowerPct ?? 0,
          ciUpperPct: bench?.effect.ciUpperPct ?? 0,
          samples: baseSamples.length,
          baseSamples,
          headSamples,
          cvBasePct: baseSt.cvPct,
          cvHeadPct: headSt.cvPct,
          durationMs: Date.now() - t0,
          timestamp: new Date().toISOString(),
        };
        await store.appendRecord(cal);
        calMap.set(effectPct, cal);
        log(
          `[calibration] nominal +${effectPct}% -> measured ${cal.measuredEffectPct.toFixed(2)}%`,
        );
      }

      for (let t = 0; t < powerTrials; t++) {
        const trialKey = `power:${effectPct}:${t}`;
        if (seenPower.has(trialKey)) continue;

        const trialSeed =
          (seed ^ Math.imul(effectPct + 31, 0x165667b1) ^ Math.imul(t + 1, 0x9e3779b9)) >>> 0;
        const t0 = Date.now();
        let baseSamples: number[];
        let headSamples: number[];

        if (options.mode === "docker") {
          const repo = await createEvalCompareRepo({
            effectPct,
            samples,
            warmup,
            alpha,
            thresholdPct,
            image: dockerImage,
          });
          try {
            const exec = await executeInterleavedComparison({
              repoDir: repo.repoDir,
              baseSha: repo.baseSha,
              headSha: repo.headSha,
              gitService,
              runner: new DockerRunner(),
            });
            baseSamples = exec.benchmarks[0]?.baseSamples ?? [];
            headSamples = exec.benchmarks[0]?.headSamples ?? [];
          } finally {
            await repo.cleanup();
          }
        } else {
          const paired = samplePairedArrays({
            samples,
            effectPct,
            seed: trialSeed,
            noise: noiseSource,
          });
          baseSamples = paired.baseSamples;
          headSamples = paired.headSamples;
        }

        const report = compareBenchmarks(
          [
            {
              name: "sort_seeded_array",
              unit: "ms",
              direction: "lower_is_better",
              baseSamples,
              headSamples,
            },
          ],
          { alpha, thresholdPct, seed: trialSeed },
        );
        const bench = report.benchmarks[0];
        const baseSt = computeSampleStats(baseSamples);
        const headSt = computeSampleStats(headSamples);

        await store.appendRecord({
          kind: "power",
          trialKey,
          nominalEffectPct: effectPct,
          measuredEffectPct: cal.measuredEffectPct,
          trialIndex: t,
          seed: trialSeed,
          detected: report.overallVerdict === "regression",
          rawPValue: bench?.mannWhitney.pValue ?? 1,
          adjustedPValue: bench?.adjustedPValue ?? 1,
          verdict: report.overallVerdict,
          changePct: bench?.effect.changePct ?? 0,
          baseMedian: baseSt.median,
          headMedian: headSt.median,
          cvBasePct: baseSt.cvPct,
          cvHeadPct: headSt.cvPct,
          baseSamples,
          headSamples,
          durationMs: Date.now() - t0,
          timestamp: new Date().toISOString(),
        });
        log(`[power +${effectPct}%] completed ${t + 1}/${powerTrials} (${report.overallVerdict})`);
      }
    }
  }

  // 4. Bisect accuracy across lengths [4, 8, 16, 32]
  if (selected.has("bisect")) {
    const existingBisect = await store.readKind<BisectTrialRecord>("bisect");
    const seenBisect = new Set(existingBisect.map((r) => r.trialKey));

    for (const length of bisectLengths) {
      const ceilLog2N = Math.ceil(Math.log2(Math.max(1, length)));

      // In simulated mode, reuse one git repo per length across trials for speed.
      const sharedSimRepo =
        options.mode === "simulated"
          ? await createEvalBisectRepo({
              length,
              culpritIndex: 0,
              effectPct: bisectEffectPct,
              samples,
              warmup,
              alpha,
              thresholdPct,
              image: dockerImage,
            })
          : undefined;

      try {
        for (let t = 0; t < bisectTrials; t++) {
          const trialKey = `bisect:${length}:${t}`;
          if (seenBisect.has(trialKey)) continue;

          const trialSeed =
            (seed ^ Math.imul(length + 13, 0x85ebca6b) ^ Math.imul(t + 1, 0xc2b2ae35)) >>> 0;
          const rng = createSeededRng(trialSeed);
          const culpritIndex = Math.floor(rng() * length);
          const t0 = Date.now();

          if (options.mode === "docker") {
            const repo = await createEvalBisectRepo({
              length,
              culpritIndex,
              effectPct: bisectEffectPct,
              samples,
              warmup,
              alpha,
              thresholdPct,
              image: dockerImage,
            });
            try {
              const res = await runBisectPipeline({
                repoPath: repo.repoDir,
                goodSha: repo.baseSha,
                badSha: repo.headSha,
                gitService,
                runner: new DockerRunner(),
                maxCommits: maxBisectCommits,
                maxExtraRounds: bisectMaxExtraRounds,
                assumeHeadRegressed: true,
              });
              const expectedSha = repo.commits[culpritIndex] ?? repo.headSha;
              const actualSha = res.culprit?.sha ?? null;
              const actualIdx = res.culprit?.commitIndex ?? null;
              const outcome: BisectTrialOutcome =
                res.status !== "culprit_found" || actualIdx === null
                  ? "inconclusive"
                  : actualIdx === culpritIndex
                    ? "exact"
                    : Math.abs(actualIdx - culpritIndex) === 1
                      ? "off_by_one"
                      : "wrong";

              await store.appendRecord({
                kind: "bisect",
                trialKey,
                length,
                trialIndex: t,
                seed: trialSeed,
                culpritIndex,
                expectedCulpritSha: expectedSha,
                actualCulpritSha: actualSha,
                actualCulpritIndex: actualIdx,
                status: res.status,
                outcome,
                probesUsed: res.probesUsed,
                probeBudget: res.probeBudget,
                ceilLog2N,
                ...(res.inconclusiveReason !== undefined
                  ? { inconclusiveReason: res.inconclusiveReason }
                  : {}),
                durationMs: Date.now() - t0,
                timestamp: new Date().toISOString(),
              });
            } finally {
              await repo.cleanup();
            }
          } else if (sharedSimRepo !== undefined) {
            const scale = 1 + bisectEffectPct / 100;
            const multipliers = Object.fromEntries<number>([
              [sharedSimRepo.baseSha, 1.0],
              ...sharedSimRepo.commits.map((sha, idx): readonly [string, number] => [
                sha,
                idx >= culpritIndex ? scale : 1.0,
              ]),
            ]);
            const runner = new BootstrapSimulatedRunner({
              noise: noiseSource,
              multipliersByCommit: multipliers,
              seed: trialSeed,
            });
            const res = await runBisectPipeline({
              repoPath: sharedSimRepo.repoDir,
              goodSha: sharedSimRepo.baseSha,
              badSha: sharedSimRepo.headSha,
              gitService,
              runner,
              maxCommits: maxBisectCommits,
              maxExtraRounds: bisectMaxExtraRounds,
              assumeHeadRegressed: true,
            });
            const expectedSha = sharedSimRepo.commits[culpritIndex] ?? sharedSimRepo.headSha;
            const actualSha = res.culprit?.sha ?? null;
            const actualIdx = res.culprit?.commitIndex ?? null;
            const outcome: BisectTrialOutcome =
              res.status !== "culprit_found" || actualIdx === null
                ? "inconclusive"
                : actualIdx === culpritIndex
                  ? "exact"
                  : Math.abs(actualIdx - culpritIndex) === 1
                    ? "off_by_one"
                    : "wrong";

            await store.appendRecord({
              kind: "bisect",
              trialKey,
              length,
              trialIndex: t,
              seed: trialSeed,
              culpritIndex,
              expectedCulpritSha: expectedSha,
              actualCulpritSha: actualSha,
              actualCulpritIndex: actualIdx,
              status: res.status,
              outcome,
              probesUsed: res.probesUsed,
              probeBudget: res.probeBudget,
              ceilLog2N,
              ...(res.inconclusiveReason !== undefined
                ? { inconclusiveReason: res.inconclusiveReason }
                : {}),
              durationMs: Date.now() - t0,
              timestamp: new Date().toISOString(),
            });
          }

          log(`[bisect n=${length}] completed ${t + 1}/${bisectTrials}`);
        }
      } finally {
        if (sharedSimRepo !== undefined) {
          await sharedSimRepo.cleanup();
        }
      }
    }
  }

  return await aggregateEvalResults(store, metadata);
}

/** Aggregates persisted JSONL records into exact summary metrics with Clopper-Pearson intervals. */
export async function aggregateEvalResults(
  store: EvalRunStore,
  overrideMeta?: EvalRunMetadata,
): Promise<EvalReportSummary> {
  const metadata = overrideMeta ?? (await store.loadMetadata());
  if (metadata === null) {
    throw new Error(`No metadata.json found in "${store.runDir}"`);
  }

  const [calRows, noiseRows, aaRows, powerRows, bisectRows] = await Promise.all([
    store.readKind<CalibrationRecord>("calibration"),
    store.readKind<NoiseSampleRecord>("noise"),
    store.readKind<AaTrialRecord>("aa"),
    store.readKind<PowerTrialRecord>("power"),
    store.readKind<BisectTrialRecord>("bisect"),
  ]);

  let aa: AaSummary | null = null;
  if (aaRows.length > 0) {
    const rawPRejections = aaRows.filter((r) => r.rawPRejected).length;
    const decisionRejections = aaRows.filter((r) => r.decisionRejected).length;
    const meanDurationMs = aaRows.reduce((s, r) => s + r.durationMs, 0) / aaRows.length;
    aa = {
      trials: aaRows.length,
      rawPRejections,
      rawPFpr: clopperPearsonInterval(rawPRejections, aaRows.length, 0.95),
      decisionRejections,
      decisionFpr: clopperPearsonInterval(decisionRejections, aaRows.length, 0.95),
      meanDurationMs,
    };
  }

  const calByEffect = new Map(calRows.map((c) => [c.nominalEffectPct, c]));
  const powerByEffect = new Map<number, PowerTrialRecord[]>();
  for (const row of powerRows) {
    const list = powerByEffect.get(row.nominalEffectPct);
    if (list === undefined) {
      powerByEffect.set(row.nominalEffectPct, [row]);
    } else {
      list.push(row);
    }
  }

  const power: PowerEffectSummary[] = Array.from(powerByEffect.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([nominalEffectPct, rows]) => {
      const detections = rows.filter((r) => r.detected).length;
      const cal = calByEffect.get(nominalEffectPct);
      const meanMeasuredChangePct = rows.reduce((s, r) => s + r.changePct, 0) / rows.length;
      const meanDurationMs = rows.reduce((s, r) => s + r.durationMs, 0) / rows.length;
      return {
        nominalEffectPct,
        measuredEffectPct: cal?.measuredEffectPct ?? meanMeasuredChangePct,
        calibrationBaseMedian: cal?.baseMedian ?? rows[0]?.baseMedian ?? 0,
        calibrationHeadMedian: cal?.headMedian ?? rows[0]?.headMedian ?? 0,
        trials: rows.length,
        detections,
        recall: clopperPearsonInterval(detections, rows.length, 0.95),
        meanMeasuredChangePct,
        meanDurationMs,
      };
    });

  const reliableRow = power.find((p) => p.recall.rate >= 0.9);
  const minimumDetectableEffectPct = reliableRow?.measuredEffectPct ?? null;

  // Pool all baseline sample arrays across noise, aa, cal, and power for noise characterization.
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

  let noise: NoiseSummary | null = null;
  if (baselineArrays.length > 0) {
    const flatSamples = baselineArrays.flat();
    const pooled = computeSampleStats(flatSamples);
    const cvStats = computeSampleStats(sampleCvs);
    noise = {
      totalSampleArrays: baselineArrays.length,
      totalSamplePoints: flatSamples.length,
      pooledCvPct: pooled.cvPct,
      medianSampleCvPct: cvStats.median,
      minSampleCvPct: Math.min(...sampleCvs),
      maxSampleCvPct: Math.max(...sampleCvs),
      medianBaselineMs: pooled.median,
    };
  }

  const bisectByLen = new Map<number, BisectTrialRecord[]>();
  for (const row of bisectRows) {
    const list = bisectByLen.get(row.length);
    if (list === undefined) {
      bisectByLen.set(row.length, [row]);
    } else {
      list.push(row);
    }
  }

  const bisect: BisectLengthSummary[] = Array.from(bisectByLen.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([length, rows]) => {
      const exactCount = rows.filter((r) => r.outcome === "exact").length;
      const offByOneCount = rows.filter((r) => r.outcome === "off_by_one").length;
      const wrongCount = rows.filter((r) => r.outcome === "wrong").length;
      const inconclusiveCount = rows.filter((r) => r.outcome === "inconclusive").length;
      const avgProbesUsed = rows.reduce((s, r) => s + r.probesUsed, 0) / rows.length;
      const maxProbesUsed = Math.max(...rows.map((r) => r.probesUsed));
      const meanDurationMs = rows.reduce((s, r) => s + r.durationMs, 0) / rows.length;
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
        meanDurationMs,
      };
    });

  return {
    metadata,
    aa,
    power,
    minimumDetectableEffectPct,
    noise,
    bisect,
  };
}
