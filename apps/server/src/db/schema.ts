import type { ContainerLimits, PerfBisectConfig } from "@perfbisect/shared";
import type { BenchmarkDirection, Verdict } from "@perfbisect/stats";
import type { ColumnType, Generated, Selectable } from "kysely";

export type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export type JobStatus = "queued" | "running" | "completed" | "failed" | "dead" | "cancelled";
export type JobType = "compare" | "bisect";

export interface JobPayload {
  repoPath: string;
  repoFullName: string;
  baseSha: string;
  headSha: string;
  pullNumber?: number;
  runnerType?: "docker" | "local" | "fake";
  repoUrl?: string;
  owner?: string;
  repoName?: string;
  installationId?: string;
  checkRunId?: number;
  pullRequestId?: string;
  githubRepoId?: string;
}

export interface RepositoriesTable {
  id: Generated<string>;
  github_repo_id: string | null;
  owner: string;
  name: string;
  full_name: string;
  installation_id: string | null;
  default_branch: Generated<string>;
  is_public_demo: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PullRequestsTable {
  id: Generated<string>;
  repository_id: string;
  pr_number: number;
  base_branch: string;
  head_branch: string;
  base_sha: string;
  head_sha: string;
  is_fork: Generated<boolean>;
  comment_id: string | null;
  last_check_run_id: string | null;
  state: Generated<string>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CommitsTable {
  id: Generated<string>;
  repository_id: string;
  sha: string;
  author_name: string | null;
  author_email: string | null;
  message: string | null;
  committed_at: Date | string | null;
  created_at: Timestamp;
}

export interface EnvironmentFingerprintsTable {
  id: Generated<string>;
  fingerprint_hash: string;
  os: string;
  arch: string;
  cpu_model: string;
  cpu_cores: number;
  runner_type: string;
  image: string | null;
  container_limits: ContainerLimits | null;
  created_at: Timestamp;
}

export interface BenchmarkRunsTable {
  id: Generated<string>;
  repository_id: string;
  commit_id: string;
  fingerprint_id: string;
  runner_type: string;
  config_snapshot: PerfBisectConfig;
  status: Generated<string>;
  created_at: Timestamp;
}

export interface BenchmarkSamplesTable {
  id: Generated<string>;
  run_id: string;
  benchmark_name: string;
  unit: string;
  direction: BenchmarkDirection;
  samples: number[];
  median: number;
  created_at: Timestamp;
}

export interface ComparisonsTable {
  id: Generated<string>;
  repository_id: string;
  pull_request_id: string | null;
  base_run_id: string;
  head_run_id: string;
  base_sha: string;
  head_sha: string;
  benchmark_name: string;
  unit: string;
  direction: BenchmarkDirection;
  base_median: number;
  head_median: number;
  u_statistic: number;
  p_value: number;
  adjusted_p_value: number;
  effect_estimate: number;
  change_pct: number;
  ci_lower: number;
  ci_upper: number;
  verdict: Verdict;
  alpha: number;
  threshold_pct: number;
  created_at: Timestamp;
}

export interface JobsTable {
  id: Generated<string>;
  idempotency_key: string;
  job_type: JobType;
  repository_id: string | null;
  installation_id: string | null;
  pr_number: number | null;
  check_run_id: string | null;
  base_sha: string;
  head_sha: string;
  benchmark_scope: Generated<string>;
  payload: JobPayload;
  status: Generated<JobStatus>;
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  available_at: Timestamp;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  heartbeat_at: Date | string | null;
  last_error: string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WebhookDeliveriesTable {
  delivery_id: string;
  event_name: string;
  received_at: Timestamp;
}

export interface SchemaMigrationsTable {
  version: string;
  applied_at: Timestamp;
}

export interface Database {
  repositories: RepositoriesTable;
  pull_requests: PullRequestsTable;
  commits: CommitsTable;
  environment_fingerprints: EnvironmentFingerprintsTable;
  benchmark_runs: BenchmarkRunsTable;
  benchmark_samples: BenchmarkSamplesTable;
  comparisons: ComparisonsTable;
  jobs: JobsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  schema_migrations: SchemaMigrationsTable;
}

export type JobRow = Selectable<JobsTable>;
export type ComparisonRow = Selectable<ComparisonsTable>;
export type BenchmarkRunRow = Selectable<BenchmarkRunsTable>;
