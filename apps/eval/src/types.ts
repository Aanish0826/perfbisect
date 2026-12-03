import type { BisectStatus } from "@perfbisect/server";
import type { EnvironmentFingerprint } from "@perfbisect/shared";
import type { ClopperPearsonInterval, Verdict } from "@perfbisect/stats";

export type EvalMode = "docker" | "simulated";

export type EvalExperimentName = "noise" | "aa" | "power" | "bisect";

export interface EvalRunConfig {
  alpha: number;
  thresholdPct: number;
  samples: number;
  warmup: number;
  maxBisectCommits: number;
  bisectMaxExtraRounds: number;
  sourceRealRunId?: string;
  simulatedNoiseSource: string;
  simulatedBaselineCvPct?: number;
}

export interface EvalRunMetadata {
  runId: string;
  mode: EvalMode;
  seed: number;
  createdAt: string;
  updatedAt: string;
  gitCommit: string;
  nodeVersion: string;
  dockerImage: string;
  dockerImageDigest: string;
  fingerprint: EnvironmentFingerprint;
  config: EvalRunConfig;
}

export interface CalibrationRecord {
  kind: "calibration";
  trialKey: string;
  nominalEffectPct: number;
  measuredEffectPct: number;
  baseMedian: number;
  headMedian: number;
  ciLowerPct: number;
  ciUpperPct: number;
  samples: number;
  baseSamples: number[];
  headSamples: number[];
  cvBasePct: number;
  cvHeadPct: number;
  durationMs: number;
  timestamp: string;
}

export interface AaTrialRecord {
  kind: "aa";
  trialKey: string;
  trialIndex: number;
  seed: number;
  rawPValue: number;
  adjustedPValue: number;
  rawPRejected: boolean;
  decisionRejected: boolean;
  verdict: Verdict;
  changePct: number;
  baseMedian: number;
  headMedian: number;
  cvBasePct: number;
  cvHeadPct: number;
  baseSamples: number[];
  headSamples: number[];
  durationMs: number;
  timestamp: string;
}

export interface PowerTrialRecord {
  kind: "power";
  trialKey: string;
  nominalEffectPct: number;
  measuredEffectPct: number;
  trialIndex: number;
  seed: number;
  detected: boolean;
  rawPValue: number;
  adjustedPValue: number;
  verdict: Verdict;
  changePct: number;
  baseMedian: number;
  headMedian: number;
  cvBasePct: number;
  cvHeadPct: number;
  baseSamples: number[];
  headSamples: number[];
  durationMs: number;
  timestamp: string;
}

export interface NoiseSampleRecord {
  kind: "noise";
  trialKey: string;
  trialIndex: number;
  seed: number;
  samples: number[];
  median: number;
  mean: number;
  stddev: number;
  cvPct: number;
  iqr: number;
  durationMs: number;
  timestamp: string;
}

export type BisectTrialOutcome = "exact" | "off_by_one" | "wrong" | "inconclusive";

export interface BisectTrialRecord {
  kind: "bisect";
  trialKey: string;
  length: number;
  trialIndex: number;
  seed: number;
  culpritIndex: number;
  expectedCulpritSha: string;
  actualCulpritSha: string | null;
  actualCulpritIndex: number | null;
  status: BisectStatus;
  outcome: BisectTrialOutcome;
  probesUsed: number;
  probeBudget: number;
  ceilLog2N: number;
  inconclusiveReason?: string;
  durationMs: number;
  timestamp: string;
}

export interface EvalCheckpoint {
  runId: string;
  mode: EvalMode;
  updatedAt: string;
  completedCounts: Record<"calibration" | EvalExperimentName, number>;
}

export interface AaSummary {
  trials: number;
  rawPRejections: number;
  rawPFpr: ClopperPearsonInterval;
  decisionRejections: number;
  decisionFpr: ClopperPearsonInterval;
  meanDurationMs: number;
}

export interface PowerEffectSummary {
  nominalEffectPct: number;
  measuredEffectPct: number;
  calibrationBaseMedian: number;
  calibrationHeadMedian: number;
  trials: number;
  detections: number;
  recall: ClopperPearsonInterval;
  meanMeasuredChangePct: number;
  meanDurationMs: number;
}

export interface NoiseSummary {
  totalSampleArrays: number;
  totalSamplePoints: number;
  pooledCvPct: number;
  medianSampleCvPct: number;
  minSampleCvPct: number;
  maxSampleCvPct: number;
  medianBaselineMs: number;
}

export interface BisectLengthSummary {
  length: number;
  ceilLog2N: number;
  trials: number;
  exactCount: number;
  offByOneCount: number;
  wrongCount: number;
  inconclusiveCount: number;
  exactRate: ClopperPearsonInterval;
  offByOneRate: ClopperPearsonInterval;
  inconclusiveRate: ClopperPearsonInterval;
  avgProbesUsed: number;
  maxProbesUsed: number;
  meanDurationMs: number;
}

export interface EvalReportSummary {
  metadata: EvalRunMetadata;
  aa: AaSummary | null;
  power: PowerEffectSummary[];
  minimumDetectableEffectPct: number | null;
  noise: NoiseSummary | null;
  bisect: BisectLengthSummary[];
}
