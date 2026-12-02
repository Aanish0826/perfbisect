CREATE TABLE IF NOT EXISTS repositories (
  id BIGSERIAL PRIMARY KEY,
  github_repo_id BIGINT UNIQUE,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL UNIQUE,
  installation_id BIGINT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  is_public_demo BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  base_branch TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  is_fork BOOLEAN NOT NULL DEFAULT false,
  comment_id BIGINT,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_id, pr_number)
);

CREATE TABLE IF NOT EXISTS commits (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  author_name TEXT,
  author_email TEXT,
  message TEXT,
  committed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_id, sha)
);

CREATE TABLE IF NOT EXISTS environment_fingerprints (
  id BIGSERIAL PRIMARY KEY,
  fingerprint_hash TEXT NOT NULL UNIQUE,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  cpu_model TEXT NOT NULL,
  cpu_cores INTEGER NOT NULL,
  runner_type TEXT NOT NULL,
  image TEXT,
  container_limits JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  commit_id BIGINT NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
  fingerprint_id BIGINT NOT NULL REFERENCES environment_fingerprints(id),
  runner_type TEXT NOT NULL,
  config_snapshot JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS benchmark_samples (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
  benchmark_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('lower_is_better', 'higher_is_better')),
  samples DOUBLE PRECISION[] NOT NULL,
  median DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, benchmark_name)
);

CREATE TABLE IF NOT EXISTS comparisons (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_id BIGINT REFERENCES pull_requests(id) ON DELETE SET NULL,
  base_run_id BIGINT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
  head_run_id BIGINT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  benchmark_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('lower_is_better', 'higher_is_better')),
  base_median DOUBLE PRECISION NOT NULL,
  head_median DOUBLE PRECISION NOT NULL,
  u_statistic DOUBLE PRECISION NOT NULL,
  p_value DOUBLE PRECISION NOT NULL,
  adjusted_p_value DOUBLE PRECISION NOT NULL,
  effect_estimate DOUBLE PRECISION NOT NULL,
  change_pct DOUBLE PRECISION NOT NULL,
  ci_lower DOUBLE PRECISION NOT NULL,
  ci_upper DOUBLE PRECISION NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('regression', 'improvement', 'no_change')),
  alpha DOUBLE PRECISION NOT NULL,
  threshold_pct DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS jobs (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  job_type TEXT NOT NULL CHECK (job_type IN ('compare', 'bisect')),
  repository_id BIGINT REFERENCES repositories(id) ON DELETE CASCADE,
  installation_id BIGINT,
  pr_number INTEGER,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  benchmark_scope TEXT NOT NULL DEFAULT 'all',
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'dead', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  last_error TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_jobs_claimable
  ON jobs (available_at ASC, id ASC)
  WHERE status IN ('queued', 'failed');

CREATE INDEX IF NOT EXISTS idx_jobs_running_lease
  ON jobs (lease_expires_at)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_jobs_install_running
  ON jobs (installation_id)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_jobs_pr
  ON jobs (repository_id, pr_number)
  WHERE pr_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_benchmark_runs_repo_commit
  ON benchmark_runs (repository_id, commit_id);

CREATE INDEX IF NOT EXISTS idx_comparisons_repo_created
  ON comparisons (repository_id, created_at DESC);
