import type { ApiHistoryPoint } from "../api.js";

/** SVG commit history chart plotting median per commit, CI bands, and distinct regression markers. */
export function HistoryChart({
  points,
  benchmark,
}: {
  points: readonly ApiHistoryPoint[];
  benchmark: string;
}) {
  if (points.length === 0) {
    return null;
  }

  const width = 680;
  const height = 260;
  const padL = 70;
  const padR = 28;
  const padT = 28;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const bandPoints = points.map((pt) => {
    if (pt.baseMedian !== null && pt.ciLowerPct !== null && pt.ciUpperPct !== null) {
      return {
        lo: pt.baseMedian * (1 + pt.ciLowerPct / 100),
        hi: pt.baseMedian * (1 + pt.ciUpperPct / 100),
      };
    }
    return { lo: pt.median, hi: pt.median };
  });

  const allY = points.flatMap((p, idx) => [
    p.median,
    bandPoints[idx]?.lo ?? p.median,
    bandPoints[idx]?.hi ?? p.median,
  ]);
  const minY = Math.min(...allY) * 0.95;
  const maxY = Math.max(...allY) * 1.05;
  const spanY = maxY - minY || 1;

  const xPos = (i: number): number =>
    points.length <= 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
  const yPos = (val: number): number => padT + plotH - ((val - minY) / spanY) * plotH;

  const unit = points[0]?.unit ?? "ms";

  return (
    <figure className="chart-figure">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Commit history chart for ${benchmark} across ${points.length} commits`}
      >
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="#64748b" />
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#64748b" />
        <text x={padL - 8} y={padT + 8} textAnchor="end" fontSize="11" fill="currentColor">
          {maxY.toFixed(1)} {unit}
        </text>
        <text x={padL - 8} y={padT + plotH} textAnchor="end" fontSize="11" fill="currentColor">
          {minY.toFixed(1)} {unit}
        </text>

        <polyline
          fill="none"
          stroke="#60a5fa"
          strokeWidth="2"
          points={points
            .map((p, idx) => `${xPos(idx).toFixed(1)},${yPos(p.median).toFixed(1)}`)
            .join(" ")}
        />

        {points.map((pt, idx) => {
          const cx = xPos(idx);
          const cy = yPos(pt.median);
          const band = bandPoints[idx];
          const isReg = pt.verdict === "regression";
          const isImp = pt.verdict === "improvement";
          return (
            <g key={pt.sha}>
              {band !== undefined && band.lo !== band.hi && (
                <line
                  x1={cx.toFixed(1)}
                  y1={yPos(band.hi).toFixed(1)}
                  x2={cx.toFixed(1)}
                  y2={yPos(band.lo).toFixed(1)}
                  stroke={isReg ? "#f87171" : "#93c5fd"}
                  strokeWidth="2"
                />
              )}
              {isReg ? (
                <polygon
                  points={`${cx},${cy - 6} ${cx - 5},${cy + 4} ${cx + 5},${cy + 4}`}
                  fill="#f87171"
                  stroke="#0f172a"
                  strokeWidth="1"
                />
              ) : isImp ? (
                <polygon
                  points={`${cx},${cy + 6} ${cx - 5},${cy - 4} ${cx + 5},${cy - 4}`}
                  fill="#34d399"
                  stroke="#0f172a"
                  strokeWidth="1"
                />
              ) : (
                <circle cx={cx.toFixed(1)} cy={cy.toFixed(1)} r="4" fill="#60a5fa" />
              )}
              {(points.length <= 10 || idx === 0 || idx === points.length - 1 || isReg) && (
                <text
                  x={cx.toFixed(1)}
                  y={height - 14}
                  textAnchor="middle"
                  fontSize="10"
                  fill="currentColor"
                >
                  {pt.shortSha}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-caption">
        Commit medians with 95% CI vertical bars; triangles (▲) mark detected regressions and
        inverted triangles (▼) mark improvements.
      </figcaption>
    </figure>
  );
}
