import type { ApiBisectRun } from "../api.js";
import { CiEffectText, formatPValue } from "./StatusViews.js";
import { BisectStatusBadge, VerdictBadge } from "./VerdictBadge.js";

/** Displays auto-bisect attribution (culprit card or inconclusive reason), probe median SVG, and probe timeline table. */
export function BisectTimeline({ bisect }: { bisect: ApiBisectRun }) {
  const ordered = [...bisect.probes].sort((a, b) => a.commitIndex - b.commitIndex);

  const width = 620;
  const height = 180;
  const padL = 62;
  const padR = 24;
  const padT = 20;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const medians = ordered.map((p) => p.candidateMedian);
  const minM = medians.length > 0 ? Math.min(...medians) * 0.95 : 0;
  const maxM = medians.length > 0 ? Math.max(...medians) * 1.05 : 1;
  const spanM = maxM - minM || 1;
  const xPos = (i: number): number =>
    ordered.length <= 1 ? padL + plotW / 2 : padL + (i / (ordered.length - 1)) * plotW;
  const yPos = (val: number): number => padT + plotH - ((val - minM) / spanM) * plotH;

  return (
    <section className="section-stack" aria-labelledby="bisect-heading">
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
        <h2 id="bisect-heading" style={{ margin: 0 }}>
          Auto-Bisect
        </h2>
        <BisectStatusBadge status={bisect.status} />
        <span className="muted mono">
          {bisect.probesUsed}/{bisect.probeBudget} fresh probes across {bisect.bisectedCommitsCount}
          /{bisect.totalCommitsInRange} commits
        </span>
      </div>

      {bisect.truncatedToNewest && (
        <div className="notice-banner" role="note">
          Commit range contained {bisect.totalCommitsInRange} commits; bisect was capped to the
          newest {bisect.bisectedCommitsCount} commits.
        </div>
      )}

      {bisect.status === "culprit_found" && bisect.culpritSha !== null ? (
        <div className="card culprit-card">
          <h3>Likely Culprit</h3>
          <dl className="kv-list">
            <div className="kv-item">
              <dt>Commit</dt>
              <dd className="mono">{bisect.shortCulpritSha ?? bisect.culpritSha.slice(0, 7)}</dd>
            </div>
            <div className="kv-item">
              <dt>Author</dt>
              <dd>{bisect.culpritAuthorName ?? "unknown"}</dd>
            </div>
            <div className="kv-item">
              <dt>Message</dt>
              <dd>{bisect.culpritMessage ?? "(no message)"}</dd>
            </div>
            {bisect.culpritChangePct !== null &&
              bisect.culpritCiLowerPct !== null &&
              bisect.culpritCiUpperPct !== null && (
                <div className="kv-item">
                  <dt>Effect ({bisect.culpritBenchmarkName ?? "benchmark"})</dt>
                  <dd>
                    <CiEffectText
                      changePct={bisect.culpritChangePct}
                      ciLowerPct={bisect.culpritCiLowerPct}
                      ciUpperPct={bisect.culpritCiUpperPct}
                    />
                  </dd>
                </div>
              )}
          </dl>
        </div>
      ) : (
        <div className="notice-banner" role="note">
          <strong>No culprit named:</strong>{" "}
          {bisect.inconclusiveReason ??
            (bisect.status === "no_regression"
              ? "Re-probing did not reproduce a regression."
              : "Evidence was insufficient to isolate a single culprit.")}
        </div>
      )}

      {ordered.length > 0 && (
        <figure className="chart-figure">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`Median duration across ${ordered.length} probed commits`}
          >
            <line
              x1={padL}
              y1={padT + plotH}
              x2={width - padR}
              y2={padT + plotH}
              stroke="#64748b"
            />
            <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#64748b" />
            <text x={padL - 6} y={padT + 8} textAnchor="end" fontSize="10" fill="currentColor">
              {maxM.toFixed(1)}
            </text>
            <text x={padL - 6} y={padT + plotH} textAnchor="end" fontSize="10" fill="currentColor">
              {minM.toFixed(1)}
            </text>
            <polyline
              fill="none"
              stroke="#60a5fa"
              strokeWidth="2"
              points={ordered
                .map((p, idx) => `${xPos(idx).toFixed(1)},${yPos(p.candidateMedian).toFixed(1)}`)
                .join(" ")}
            />
            {ordered.map((p, idx) => {
              const cx = xPos(idx);
              const cy = yPos(p.candidateMedian);
              const isCulprit =
                bisect.status === "culprit_found" && p.candidateSha === bisect.culpritSha;
              return (
                <g key={p.candidateSha}>
                  <circle
                    cx={cx.toFixed(1)}
                    cy={cy.toFixed(1)}
                    r={isCulprit ? 6 : 4}
                    fill={
                      isCulprit ? "#f87171" : p.verdict === "regression" ? "#fb923c" : "#60a5fa"
                    }
                    stroke="#0f172a"
                    strokeWidth="1"
                  />
                  <text
                    x={cx.toFixed(1)}
                    y={height - 10}
                    textAnchor="middle"
                    fontSize="10"
                    fill="currentColor"
                  >
                    {p.shortSha}
                  </text>
                </g>
              );
            })}
          </svg>
          <figcaption className="chart-caption">
            Probed commit medians ordered from oldest to newest; highlighted red circle marks the
            isolated culprit when found.
          </figcaption>
        </figure>
      )}

      {bisect.probes.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Probe #</th>
                <th>Commit</th>
                <th>Message</th>
                <th className="num">Base Median</th>
                <th className="num">Candidate Median</th>
                <th className="num">Change &amp; 95% CI</th>
                <th className="num">Adj. p</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {bisect.probes.map((probe) => (
                <tr key={`${probe.probeOrder}-${probe.candidateSha}`}>
                  <td>{probe.probeOrder}</td>
                  <td className="mono">
                    {probe.shortSha}
                    {probe.fromCache ? " (cached)" : ""}
                  </td>
                  <td>{probe.message ?? "—"}</td>
                  <td className="num">
                    {probe.baseMedian.toFixed(3)} {probe.unit}
                  </td>
                  <td className="num">
                    {probe.candidateMedian.toFixed(3)} {probe.unit}
                  </td>
                  <td className="num">
                    <CiEffectText
                      changePct={probe.changePct}
                      ciLowerPct={probe.ciLowerPct}
                      ciUpperPct={probe.ciUpperPct}
                    />
                  </td>
                  <td className="num mono">{formatPValue(probe.adjustedPValue)}</td>
                  <td>
                    <VerdictBadge verdict={probe.verdict} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="muted">{bisect.confidenceNote}</p>
    </section>
  );
}
