import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { type ApiPullRequestDetail, fetchPullRequestDetail } from "../api.js";
import { BisectTimeline } from "../components/BisectTimeline.js";
import { SampleDotPlot } from "../components/SampleDotPlot.js";
import {
  CiEffectText,
  EmptyState,
  ErrorState,
  LoadingState,
  formatPValue,
} from "../components/StatusViews.js";
import { VerdictBadge } from "../components/VerdictBadge.js";

export function PrDetailPage({ adminToken }: { adminToken: string }) {
  const { owner, name, number } = useParams<{ owner: string; name: string; number: string }>();
  const [detail, setDetail] = useState<ApiPullRequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!owner || !name || !number) return;
    const prNum = Number(number);
    if (!Number.isInteger(prNum) || prNum <= 0) {
      setError("Invalid pull request number");
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    void fetchPullRequestDetail(owner, name, prNum, adminToken)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load PR detail");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [owner, name, number, adminToken]);

  if (loading) {
    return <LoadingState label="Loading pull request benchmark details..." />;
  }
  if (error !== null) {
    return <ErrorState message={error} />;
  }
  if (detail === null) {
    return (
      <EmptyState
        title="Pull request not found"
        description="No benchmark data exists for this pull request."
      />
    );
  }

  const { repository, pullRequest, comparisons, samples, fingerprint, bisect, jobs } = detail;

  return (
    <div className="section-stack">
      <div className="page-header">
        <p className="muted">
          <Link to={`/repos/${repository.owner}/${repository.name}`}>{repository.fullName}</Link> /
          PR #{pullRequest.prNumber} ·{" "}
          <Link to={`/repos/${repository.owner}/${repository.name}/history`}>History</Link>
        </p>
        <h1>
          PR #{pullRequest.prNumber}:{" "}
          <span className="mono">
            {pullRequest.shortBaseSha} → {pullRequest.shortHeadSha}
          </span>
        </h1>
        <p className="muted">
          {pullRequest.baseBranch} ← {pullRequest.headBranch} ({pullRequest.state}
          {pullRequest.isFork ? ", fork PR" : ""})
        </p>
      </div>

      {(detail.hasDemoData === true || fingerprint?.runnerType === "fake") && (
        <div className="notice-banner" role="note">
          <strong>Demo data:</strong> These results were recorded with the synthetic{" "}
          <span className="mono">FakeRunner</span>, not isolated Docker container benchmarks.
        </div>
      )}

      <section aria-labelledby="comparisons-heading" className="section-stack">
        <h2 id="comparisons-heading" style={{ margin: 0 }}>
          Statistical Comparison
        </h2>
        {comparisons.length === 0 ? (
          <EmptyState
            title="No comparisons recorded yet"
            description="No benchmark comparison verdicts have finished for this pull request."
          />
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Benchmark</th>
                  <th className="num">Base Median</th>
                  <th className="num">Head Median</th>
                  <th className="num">Change &amp; 95% CI</th>
                  <th className="num">Adj. p</th>
                  <th>Verdict</th>
                </tr>
              </thead>
              <tbody>
                {comparisons.map((c) => (
                  <tr key={c.benchmarkName}>
                    <td className="mono">{c.benchmarkName}</td>
                    <td className="num">
                      {c.baseMedian.toFixed(3)} {c.unit}
                    </td>
                    <td className="num">
                      {c.headMedian.toFixed(3)} {c.unit}
                    </td>
                    <td className="num">
                      <CiEffectText
                        changePct={c.changePct}
                        ciLowerPct={c.ciLowerPct}
                        ciUpperPct={c.ciUpperPct}
                      />
                    </td>
                    <td className="num mono">{formatPValue(c.adjustedPValue)}</td>
                    <td>
                      <VerdictBadge verdict={c.verdict} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {samples.length > 0 && (
        <section aria-labelledby="samples-heading" className="section-stack">
          <h2 id="samples-heading" style={{ margin: 0 }}>
            Raw Sample Distributions (Base vs Head)
          </h2>
          <div className="grid grid-cards">
            {samples.map((s) => (
              <div key={s.benchmarkName} className="card">
                <SampleDotPlot sampleSet={s} />
              </div>
            ))}
          </div>
        </section>
      )}

      {fingerprint !== null && (
        <section className="card" aria-labelledby="env-heading">
          <h2 id="env-heading">Execution Environment</h2>
          <dl className="kv-list">
            <div className="kv-item">
              <dt>Runner</dt>
              <dd className="mono">{fingerprint.runnerType}</dd>
            </div>
            <div className="kv-item">
              <dt>Platform</dt>
              <dd className="mono">
                {fingerprint.os}/{fingerprint.arch} ({fingerprint.cpuCores} cores)
              </dd>
            </div>
            <div className="kv-item">
              <dt>CPU</dt>
              <dd>{fingerprint.cpuModel}</dd>
            </div>
            {fingerprint.image !== null && (
              <div className="kv-item">
                <dt>Container Image</dt>
                <dd className="mono">{fingerprint.image}</dd>
              </div>
            )}
            {fingerprint.containerLimits !== null && (
              <div className="kv-item">
                <dt>Container Limits</dt>
                <dd className="mono">
                  {fingerprint.containerLimits.cpus} CPU / {fingerprint.containerLimits.memoryMb} MB
                  RAM / {fingerprint.containerLimits.pidsLimit} PIDs
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {bisect !== null && <BisectTimeline bisect={bisect} />}

      {jobs.length > 0 && (
        <section className="section-stack" aria-labelledby="jobs-heading">
          <h2 id="jobs-heading" style={{ margin: 0 }}>
            Job Queue History
          </h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Job ID</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Updated</th>
                  <th>Error</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="mono">{job.id}</td>
                    <td className="mono">{job.jobType}</td>
                    <td className="mono">{job.status}</td>
                    <td>
                      {job.attempts}/{job.maxAttempts}
                    </td>
                    <td className="mono">{job.updatedAt}</td>
                    <td className="mono">{job.lastError ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
