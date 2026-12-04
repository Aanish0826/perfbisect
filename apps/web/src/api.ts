export type Verdict = "regression" | "improvement" | "no_change";
export type BenchmarkDirection = "lower_is_better" | "higher_is_better";

export interface ClopperPearsonInterval {
  successes: number;
  trials: number;
  confidence: number;
  rate: number;
  lower: number;
  upper: number;
}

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

export interface ApiOverviewResponse {
  repositories: ApiRepositoryOverview[];
  authenticated: boolean;
  publicDemoOnly: boolean;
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

export interface ApiPullsResponse {
  repository: { owner: string; name: string; fullName: string };
  pulls: ApiPullRequestSummary[];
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
  containerLimits: { memoryMb: number; cpus: number; pidsLimit: number } | null;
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
  repository: { owner: string; name: string; fullName: string };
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

export class ApiHttpError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
  }
}

async function apiGet<T>(url: string, adminToken?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (adminToken && adminToken.trim().length > 0) {
    headers["Authorization"] = `Bearer ${adminToken.trim()}`;
  }
  const res = await fetch(url, { headers });
  if (!res.ok) {
    let message = `Request failed with HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // Ignore parse error
    }
    throw new ApiHttpError(res.status, message);
  }
  return (await res.json()) as T;
}

export async function fetchOverview(adminToken?: string): Promise<ApiOverviewResponse> {
  return await apiGet<ApiOverviewResponse>("/api/overview", adminToken);
}

export async function fetchPullRequests(
  owner: string,
  name: string,
  adminToken?: string,
): Promise<ApiPullsResponse> {
  return await apiGet<ApiPullsResponse>(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
    adminToken,
  );
}

export async function fetchPullRequestDetail(
  owner: string,
  name: string,
  prNumber: number,
  adminToken?: string,
): Promise<ApiPullRequestDetail> {
  return await apiGet<ApiPullRequestDetail>(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}`,
    adminToken,
  );
}

export async function fetchRepoHistory(
  owner: string,
  name: string,
  benchmark?: string,
  adminToken?: string,
): Promise<ApiHistoryResponse> {
  const query = benchmark ? `?benchmark=${encodeURIComponent(benchmark)}` : "";
  return await apiGet<ApiHistoryResponse>(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/history${query}`,
    adminToken,
  );
}

export async function fetchEvaluation(adminToken?: string): Promise<ApiEvaluationResponse> {
  return await apiGet<ApiEvaluationResponse>("/api/evaluation", adminToken);
}
