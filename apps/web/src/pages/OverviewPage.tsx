import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  type ApiOverviewResponse,
  type ApiPullsResponse,
  fetchOverview,
  fetchPullRequests,
} from "../api.js";
import { EmptyState, ErrorState, LoadingState } from "../components/StatusViews.js";
import { BisectStatusBadge, VerdictBadge } from "../components/VerdictBadge.js";

export function OverviewPage({ adminToken }: { adminToken: string }) {
  const { owner, name } = useParams<{ owner?: string; name?: string }>();
  const [overview, setOverview] = useState<ApiOverviewResponse | null>(null);
  const [pulls, setPulls] = useState<ApiPullsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    setLoading(true);
    setError(null);

    const load = async () => {
      try {
        const ov = await fetchOverview(adminToken);
        if (isCancelled()) return;
        setOverview(ov);

        const targetOwner = owner ?? ov.repositories[0]?.owner;
        const targetName = name ?? ov.repositories[0]?.name;
        if (targetOwner && targetName) {
          const prData = await fetchPullRequests(targetOwner, targetName, adminToken);
          if (!isCancelled()) setPulls(prData);
        } else if (!isCancelled()) {
          setPulls(null);
        }
      } catch (err) {
        if (!isCancelled()) {
          setError(err instanceof Error ? err.message : "Failed to load overview");
        }
      } finally {
        if (!isCancelled()) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [owner, name, adminToken]);

  if (loading) {
    return <LoadingState label="Loading repository overview..." />;
  }
  if (error !== null) {
    return <ErrorState message={error} />;
  }
  if (overview === null || overview.repositories.length === 0) {
    return (
      <EmptyState
        title="No repositories visible"
        description={
          overview?.publicDemoOnly
            ? "No public demo repositories are configured in PUBLIC_DEMO_REPOS. Enter an Admin Bearer token in the header to view private repositories, or seed a public demo repo."
            : "No repositories have recorded benchmark runs yet."
        }
      />
    );
  }

  return (
    <div className="section-stack">
      <div className="page-header">
        <h1>Repository Overview</h1>
        <p className="muted">
          {overview.publicDemoOnly
            ? "Showing read-only public demo repositories only (PUBLIC_DEMO_REPOS)."
            : "Authenticated view across all tracked repositories."}
        </p>
      </div>

      <section aria-labelledby="repos-heading" className="grid grid-cards">
        {overview.repositories.map((repo) => (
          <article key={repo.fullName} className="card">
            <div style={{ display: "flex", justifyContent: "space-between", gap: "0.5rem" }}>
              <h2 style={{ fontSize: "1.1rem", marginBottom: "0.4rem" }}>
                <Link to={`/repos/${repo.owner}/${repo.name}`}>{repo.fullName}</Link>
              </h2>
              <div
                style={{ display: "flex", gap: "0.4rem", alignItems: "center", flexWrap: "wrap" }}
              >
                {repo.hasDemoData === true && <span className="demo-badge">Demo data</span>}
                <VerdictBadge verdict={repo.latestVerdict} />
              </div>
            </div>
            <p className="muted">
              Pull requests: <strong>{repo.prCount}</strong> · Default branch{" "}
              <span className="mono">{repo.defaultBranch}</span>
            </p>
            <div
              style={{ display: "flex", gap: "0.75rem", marginTop: "0.75rem", flexWrap: "wrap" }}
            >
              {repo.latestPrNumber !== null && (
                <Link to={`/repos/${repo.owner}/${repo.name}/pulls/${repo.latestPrNumber}`}>
                  Latest PR #{repo.latestPrNumber}
                </Link>
              )}
              <Link to={`/repos/${repo.owner}/${repo.name}/history`}>History</Link>
            </div>
          </article>
        ))}
      </section>

      {pulls !== null && (
        <section className="section-stack" aria-labelledby="prs-heading">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "0.5rem",
            }}
          >
            <h2 id="prs-heading" style={{ margin: 0 }}>
              Pull Requests — {pulls.repository.fullName}
            </h2>
            <Link to={`/repos/${pulls.repository.owner}/${pulls.repository.name}/history`}>
              View commit history →
            </Link>
          </div>

          {pulls.pulls.length === 0 ? (
            <EmptyState
              title="No pull requests recorded"
              description={`No PR benchmark runs have been persisted for ${pulls.repository.fullName} yet.`}
            />
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>PR</th>
                    <th>Branches</th>
                    <th>Commits</th>
                    <th>Latest Verdict</th>
                    <th>Auto-Bisect</th>
                    <th>Job</th>
                  </tr>
                </thead>
                <tbody>
                  {pulls.pulls.map((pr) => (
                    <tr key={pr.prNumber}>
                      <td>
                        <Link
                          to={`/repos/${pulls.repository.owner}/${pulls.repository.name}/pulls/${pr.prNumber}`}
                        >
                          #{pr.prNumber}
                        </Link>{" "}
                        <span className="muted">({pr.state})</span>
                      </td>
                      <td className="mono">
                        {pr.baseBranch} ← {pr.headBranch}
                      </td>
                      <td className="mono">
                        {pr.shortBaseSha} → {pr.shortHeadSha}
                      </td>
                      <td>
                        <VerdictBadge verdict={pr.latestVerdict} />
                        {pr.hasDemoData === true && (
                          <>
                            {" "}
                            <span className="demo-badge">Demo data</span>
                          </>
                        )}
                      </td>
                      <td>
                        <BisectStatusBadge status={pr.bisectStatus} />{" "}
                        {pr.culpritShortSha ? (
                          <span className="mono">({pr.culpritShortSha})</span>
                        ) : null}
                      </td>
                      <td className="mono">{pr.jobStatus ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
