CREATE TABLE IF NOT EXISTS bisect_probes (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  base_sha TEXT NOT NULL,
  candidate_sha TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('regression', 'improvement', 'no_change')),
  extra_rounds_collected INTEGER NOT NULL DEFAULT 0,
  samples_per_commit INTEGER NOT NULL,
  primary_benchmark TEXT NOT NULL,
  primary_unit TEXT NOT NULL,
  base_median DOUBLE PRECISION NOT NULL,
  head_median DOUBLE PRECISION NOT NULL,
  change_pct DOUBLE PRECISION NOT NULL,
  ci_lower_pct DOUBLE PRECISION NOT NULL,
  ci_upper_pct DOUBLE PRECISION NOT NULL,
  adjusted_p_value DOUBLE PRECISION NOT NULL,
  report JSONB NOT NULL,
  series JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_id, base_sha, candidate_sha)
);

CREATE INDEX IF NOT EXISTS bisect_probes_lookup_idx
  ON bisect_probes (repository_id, base_sha, candidate_sha);

CREATE TABLE IF NOT EXISTS bisect_runs (
  id BIGSERIAL PRIMARY KEY,
  repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_id BIGINT REFERENCES pull_requests(id) ON DELETE SET NULL,
  job_id BIGINT REFERENCES jobs(id) ON DELETE SET NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('culprit_found', 'inconclusive', 'no_regression')),
  inconclusive_reason TEXT,
  total_commits_in_range INTEGER NOT NULL,
  bisected_commits_count INTEGER NOT NULL,
  truncated_to_newest BOOLEAN NOT NULL DEFAULT FALSE,
  probes_used INTEGER NOT NULL,
  probe_budget INTEGER NOT NULL,
  culprit_sha TEXT,
  culprit_author_name TEXT,
  culprit_author_email TEXT,
  culprit_message TEXT,
  culprit_committed_at TIMESTAMPTZ,
  culprit_benchmark_name TEXT,
  culprit_unit TEXT,
  culprit_base_median DOUBLE PRECISION,
  culprit_head_median DOUBLE PRECISION,
  culprit_change_pct DOUBLE PRECISION,
  culprit_ci_lower_pct DOUBLE PRECISION,
  culprit_ci_upper_pct DOUBLE PRECISION,
  culprit_adjusted_p_value DOUBLE PRECISION,
  confidence_note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bisect_runs_repo_commits_idx
  ON bisect_runs (repository_id, base_sha, head_sha, created_at DESC);

CREATE TABLE IF NOT EXISTS bisect_run_probes (
  id BIGSERIAL PRIMARY KEY,
  bisect_run_id BIGINT NOT NULL REFERENCES bisect_runs(id) ON DELETE CASCADE,
  probe_order INTEGER NOT NULL,
  commit_index INTEGER NOT NULL,
  candidate_sha TEXT NOT NULL,
  commit_author_name TEXT,
  commit_message TEXT,
  benchmark_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  base_median DOUBLE PRECISION NOT NULL,
  candidate_median DOUBLE PRECISION NOT NULL,
  change_pct DOUBLE PRECISION NOT NULL,
  ci_lower_pct DOUBLE PRECISION NOT NULL,
  ci_upper_pct DOUBLE PRECISION NOT NULL,
  adjusted_p_value DOUBLE PRECISION NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('regression', 'improvement', 'no_change')),
  borderline BOOLEAN NOT NULL DEFAULT FALSE,
  extra_rounds INTEGER NOT NULL DEFAULT 0,
  from_cache BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bisect_run_id, probe_order)
);
