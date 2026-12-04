import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { type ApiHistoryResponse, fetchRepoHistory } from "../api.js";
import { HistoryChart } from "../components/HistoryChart.js";
import {
  CiEffectText,
  EmptyState,
  ErrorState,
  LoadingState,
  formatPValue,
} from "../components/StatusViews.js";
import { VerdictBadge } from "../components/VerdictBadge.js";

export function HistoryPage({ adminToken }: { adminToken: string }) {
  const { owner, name } = useParams<{ owner: string; name: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const benchmarkParam = searchParams.get("benchmark") ?? undefined;

  const [history, setHistory] = useState<ApiHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!owner || !name) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    void fetchRepoHistory(owner, name, benchmarkParam, adminToken)
      .then((res) => {
        if (!cancelled) setHistory(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load commit history");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [owner, name, benchmarkParam, adminToken]);

  if (loading) {
    return <LoadingState label="Loading benchmark commit history..." />;
  }
  if (error !== null) {
    return <ErrorState message={error} />;
  }
  if (history === null || history.points.length === 0) {
    return (
      <EmptyState
        title="No benchmark history yet"
        description="Run comparisons on commits for this repository to populate its historical trend."
      />
    );
  }

  return (
    <div className="section-stack">
      <div className="page-header">
        <p className="muted">
          <Link to={`/repos/${history.repository.owner}/${history.repository.name}`}>
            {history.repository.fullName}
          </Link>{" "}
          / History
        </p>
        <h1>Benchmark History — {history.repository.fullName}</h1>
      </div>

      {history.hasDemoData === true && (
        <div className="notice-banner" role="note">
          <strong>Demo data:</strong> Commit medians include synthetic{" "}
          <span className="mono">FakeRunner</span> runs, not isolated Docker container benchmarks.
        </div>
      )}

      {history.availableBenchmarks.length > 0 && (
        <div
          className="card"
          style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}
        >
          <label htmlFor="benchmark-select">
            <strong>Benchmark:</strong>
          </label>
          <select
            id="benchmark-select"
            className="token-input"
            value={history.benchmark ?? ""}
            onChange={(e) => {
              setSearchParams({ benchmark: e.target.value });
            }}
          >
            {history.availableBenchmarks.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="card">
        <HistoryChart points={history.points} benchmark={history.benchmark ?? "benchmark"} />
      </div>

      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Commit</th>
              <th>Message</th>
              <th>Author</th>
              <th className="num">Median</th>
              <th className="num">Change &amp; 95% CI</th>
              <th className="num">Adj. p</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {history.points.map((pt) => (
              <tr key={pt.sha}>
                <td className="mono">{pt.shortSha}</td>
                <td>{pt.message ?? "—"}</td>
                <td>{pt.authorName ?? "—"}</td>
                <td className="num">
                  {pt.median.toFixed(3)} {pt.unit}
                </td>
                <td className="num">
                  {pt.changePct !== null && pt.ciLowerPct !== null && pt.ciUpperPct !== null ? (
                    <CiEffectText
                      changePct={pt.changePct}
                      ciLowerPct={pt.ciLowerPct}
                      ciUpperPct={pt.ciUpperPct}
                    />
                  ) : (
                    "—"
                  )}
                </td>
                <td className="num mono">
                  {pt.adjustedPValue !== null ? formatPValue(pt.adjustedPValue) : "—"}
                </td>
                <td>
                  <VerdictBadge verdict={pt.verdict} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
