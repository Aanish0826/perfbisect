import type { ContainerLimits } from "@perfbisect/shared";
import type { BenchmarkDirection, ClopperPearsonInterval, Verdict } from "@perfbisect/stats";

export interface ApiRepositoryOverview {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPublicDemo: boolean;
  prCount: number;
  latestVerdict: Verdict | null;
  latestPrNumber: number | null;
  hasDemoData?: boolean;
  updatedAt: string;
}

export interface ApiPullRequestSummary {
  prNumber: number;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  shortBaseSha: string;
  shortHeadSha: string;
  isFork: boolean;
  state: string;
  latestVerdict: Verdict | null;
  benchmarkCount: number;
  bisectStatus: "culprit_found" | "inconclusive" | "no_regression" | null;
  culpritShortSha: string | null;
  jobStatus: string | null;
  hasDemoData?: boolean;
  updatedAt: string;
}

export interface ApiComparisonRow {
  benchmarkName: string;
  unit: string;
  direction: BenchmarkDirection;
  baseMedian: number;
  headMedian: number;
  changePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  pValue: number;
  adjustedPValue: number;
  verdict: Verdict;
  alpha: number;
  thresholdPct: number;
  createdAt: string;
}

export interface ApiBenchmarkSamples {
  benchmarkName: string;
  unit: string;
  direction: BenchmarkDirection;
  baseSamples: number[];
  headSamples: number[];
  baseMedian: number;
  headMedian: number;
}

export interface ApiEnvironmentFingerprint {
  os: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  runnerType: string;
  image: string | null;
  containerLimits: ContainerLimits | null;
}

export interface ApiBisectProbe {
  probeOrder: number;
  commitIndex: number;
  candidateSha: string;
  shortSha: string;
  authorName: string | null;
  message: string | null;
  benchmarkName: string;
  unit: string;
  baseMedian: number;
  candidateMedian: number;
  changePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  adjustedPValue: number;
  verdict: Verdict;
  borderline: boolean;
  extraRounds: number;
  fromCache: boolean;
}

export interface ApiBisectRun {
  status: "culprit_found" | "inconclusive" | "no_regression";
  inconclusiveReason: string | null;
  totalCommitsInRange: number;
  bisectedCommitsCount: number;
  truncatedToNewest: boolean;
  probesUsed: number;
  probeBudget: number;
  culpritSha: string | null;
  shortCulpritSha: string | null;
  culpritAuthorName: string | null;
  culpritMessage: string | null;
  culpritBenchmarkName: string | null;
  culpritUnit: string | null;
  culpritBaseMedian: number | null;
  culpritHeadMedian: number | null;
  culpritChangePct: number | null;
  culpritCiLowerPct: number | null;
  culpritCiUpperPct: number | null;
  culpritAdjustedPValue: number | null;
  confidenceNote: string;
  createdAt: string;
  probes: ApiBisectProbe[];
}

export interface ApiJobSummary {
  id: string;
  jobType: "compare" | "bisect";
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface ApiPullRequestDetail {
  repository: {
    owner: string;
    name: string;
    fullName: string;
    defaultBranch: string;
    isPublicDemo: boolean;
  };
  pullRequest: {
    prNumber: number;
    baseBranch: string;
    headBranch: string;
    baseSha: string;
    headSha: string;
    shortBaseSha: string;
    shortHeadSha: string;
    isFork: boolean;
    state: string;
    updatedAt: string;
  };
  comparisons: ApiComparisonRow[];
  samples: ApiBenchmarkSamples[];
  fingerprint: ApiEnvironmentFingerprint | null;
  bisect: ApiBisectRun | null;
  jobs: ApiJobSummary[];
  hasDemoData?: boolean;
}

export interface ApiHistoryPoint {
  sha: string;
  shortSha: string;
  message: string | null;
  authorName: string | null;
  committedAt: string | null;
  benchmarkName: string;
  unit: string;
  direction: BenchmarkDirection;
  median: number;
  baseMedian: number | null;
  changePct: number | null;
  ciLowerPct: number | null;
  ciUpperPct: number | null;
  adjustedPValue: number | null;
  verdict: Verdict | null;
}

export interface ApiHistoryResponse {
  repository: {
    owner: string;
    name: string;
    fullName: string;
  };
  benchmark: string | null;
  availableBenchmarks: string[];
  hasDemoData?: boolean;
  points: ApiHistoryPoint[];
}

export interface ApiEvaluationRunDiagnostic {
  runId: string;
  missingFiles: string[];
  invalidFiles: string[];
}

export interface ApiEvaluationResponse {
  available: boolean;
  runId: string | null;
  publishedRuns: string[];
  searchedDir?: string;
  emptyReason?: string | null;
  runDiagnostics?: ApiEvaluationRunDiagnostic[];
  summary: {
    mode: "docker" | "simulated";
    seed: number;
    date: string;
    gitCommit: string;
    nodeVersion: string;
    dockerImage: string;
    dockerImageDigest: string;
    fingerprint: ApiEnvironmentFingerprint;
    config: {
      alpha: number;
      thresholdPct: number;
      samples: number;
      warmup: number;
      simulatedNoiseSource: string;
    };
    noise: {
      totalSampleArrays: number;
      totalSamplePoints: number;
      pooledCvPct: number;
      medianSampleCvPct: number;
      minSampleCvPct: number;
      maxSampleCvPct: number;
      medianBaselineMs: number;
    } | null;
    aa: {
      trials: number;
      rawPRejections: number;
      rawPFpr: ClopperPearsonInterval;
      decisionRejections: number;
      decisionFpr: ClopperPearsonInterval;
    } | null;
    power: Array<{
      nominalEffectPct: number;
      measuredEffectPct: number;
      trials: number;
      detections: number;
      recall: ClopperPearsonInterval;
      meanMeasuredChangePct: number;
    }>;
    minimumDetectableEffectPct: number | null;
    bisect: Array<{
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
    }>;
  } | null;
}
