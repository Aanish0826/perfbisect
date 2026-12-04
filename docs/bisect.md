# Statistical Auto-Bisect

When a pull request comparison (`compare`) detects a performance regression across more than one first-parent commit, PerfBisect automatically enqueues a durable `bisect` job (idempotency key `<repo>:<base_sha>:<head_sha>:bisect`) to isolate the first offending commit.

## 1. Range Resolution & Commit Cap

- First-parent commits between `baseSha` (exclusive merge-base) and `headSha` (inclusive PR head) are listed in chronological order (`git rev-list --first-parent --reverse <base>..<head>`).
- If the range exceeds `MAX_BISECT_COMMITS` (default `64`), PerfBisect searches **only the newest `MAX_BISECT_COMMITS` commits** and states that truncation in the PR comment, Check Run summary, CLI output, and stored `bisect_runs` row.

## 2. Statistical Binary Search & Noise Safeguards

Every commit probe compares the candidate commit against the fixed baseline commit (`goodSha`) using the same sandboxed interleaved A/B executor (`perfbisect.yml` parsed strictly from `goodSha`), two-sided Mann-Whitney U tests, Holm-Bonferroni correction, and seeded percentile 95% bootstrap confidence intervals:

1. **Head Verification**: The head commit (`badSha`) is probed first.
   - In PR auto-bisect (`assumeHeadRegressed = true`), if head does not reproduce a regression, PerfBisect marks the run **`inconclusive`** instead of blaming another commit.
   - In CLI `perfbisect bisect` (`assumeHeadRegressed = false`), if head does not regress, PerfBisect returns **`no_regression`** (exit code `0`).
2. **Borderline & Contradiction Adaptive Resampling (`BISECT_MAX_EXTRA_ROUNDS`, default `15`)**:
   - A probe never relies on a single marginal run when the verdict is **borderline** (the 95% CI straddles `±threshold_pct`, or effect crosses the threshold without clearing `alpha` / zero) or when a probe **contradicts monotonicity** against earlier or later probed commits.
   - Additional interleaved rounds are collected up to `BISECT_MAX_EXTRA_ROUNDS` per commit and re-evaluated before committing to a branch direction.
3. **Probe Budget (`BISECT_MAX_PROBES`, default `ceil(log2(n)) + 3`)**:
   - Fresh (uncached) candidate executions are capped at `BISECT_MAX_PROBES`. If the budget (or optional wall-clock duration cap) is exhausted before isolating a single culprit, bisect halts and reports **`inconclusive`**.
4. **Post-Culprit Monotonicity Check**:
   - When probe budget allows and unprobed commits remain between the isolated culprit and head, one intermediate check verifies monotonicity toward head before finalizing attribution.

## 3. Probe Memoization & Queue Integration

- Probe results and raw sample series are memoized in PostgreSQL table `bisect_probes` keyed by `UNIQUE (repository_id, base_sha, candidate_sha)` (created in [003_auto_bisect.sql](../apps/server/src/db/migrations/003_auto_bisect.sql)).
- Retrying a crashed or leased `bisect` job or re-running against the same commits reuses cached `bisect_probes` entries (`from_cache = true`) without re-running containers or spending fresh probe budget.
- Pending `bisect` jobs (`queued` / `failed`) are automatically cancelled by `cancelPendingForPr` when a newer head SHA webhook arrives on the same pull request.

## 4. Failure Modes & Limits

PerfBisect explicitly reports **`inconclusive`** (never guessing a culprit) in the following cases:

- **Non-monotonic history**: An earlier commit shows `regression` while a strictly later commit shows `no_change` / `improvement` even after extra resampling rounds.
- **Head-only / non-reproducible flake**: Initial PR comparison flagged head, but re-probing head during bisect does not reproduce a regression.
- **Probe budget exhausted**: High noise or external interruptions prevented narrowing the interval within `BISECT_MAX_PROBES`.
- **Capped window already regressed**: The range exceeded `MAX_BISECT_COMMITS` and the oldest commit inside the newest-`N` window already regressed relative to `goodSha`.

## 5. CLI Usage

```powershell
npm run cli -- bisect <repoPath> <goodSha> <badSha> --runner docker
```

- Exit code `0`: no regression reproduced (`no_regression`)
- Exit code `1`: culprit isolated (`culprit_found`)
- Exit code `3`: inconclusive result (`inconclusive`)
- Exit code `2`: usage or runtime error
