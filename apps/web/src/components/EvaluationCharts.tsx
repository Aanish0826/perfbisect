import type { ApiEvaluationResponse } from "../api.js";

type EvalSummary = NonNullable<ApiEvaluationResponse["summary"]>;

export function FprChart({ aa, alpha }: { aa: NonNullable<EvalSummary["aa"]>; alpha: number }) {
  const width = 560;
  const height = 220;
  const padL = 68;
  const padR = 28;
  const padT = 28;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxY = Math.max(0.15, aa.rawPFpr.upper * 1.15, aa.decisionFpr.upper * 1.15, alpha * 3);
  const yPos = (rate: number): number => padT + plotH - (rate / maxY) * plotH;

  const items = [
    { label: `At alpha=${alpha}`, ci: aa.rawPFpr, color: "#94a3b8" },
    { label: "Per-run decision rule", ci: aa.decisionFpr, color: "#38bdf8" },
  ];

  return (
    <figure className="chart-figure">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`False-positive rate across ${aa.trials} A/A trials`}
      >
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#64748b" />
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="#64748b" />
        <line
          x1={padL}
          y1={yPos(alpha).toFixed(1)}
          x2={width - padR}
          y2={yPos(alpha).toFixed(1)}
          stroke="#f87171"
          strokeDasharray="4 4"
        />
        {items.map((item, idx) => {
          const cx = padL + ((idx + 0.5) * plotW) / items.length;
          const barW = 64;
          const yTop = yPos(item.ci.rate);
          const yZero = yPos(0);
          return (
            <g key={item.label}>
              <rect
                x={(cx - barW / 2).toFixed(1)}
                y={yTop.toFixed(1)}
                width={barW}
                height={Math.max(2, yZero - yTop).toFixed(1)}
                fill={item.color}
                rx="4"
              />
              <line
                x1={cx.toFixed(1)}
                y1={yPos(item.ci.upper).toFixed(1)}
                x2={cx.toFixed(1)}
                y2={yPos(item.ci.lower).toFixed(1)}
                stroke="currentColor"
                strokeWidth="2"
              />
              <text
                x={cx.toFixed(1)}
                y={Math.max(14, yPos(item.ci.upper) - 6).toFixed(1)}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
              >
                {(item.ci.rate * 100).toFixed(1)}% [{(item.ci.lower * 100).toFixed(1)}%,{" "}
                {(item.ci.upper * 100).toFixed(1)}%]
              </text>
              <text
                x={cx.toFixed(1)}
                y={height - 14}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
              >
                {item.label}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-caption">
        Exact 95% Clopper-Pearson confidence intervals across {aa.trials} A/A trials (dashed line
        marks alpha={alpha}).
      </figcaption>
    </figure>
  );
}

export function RecallChart({ power }: { power: EvalSummary["power"] }) {
  const width = 620;
  const height = 240;
  const padL = 64;
  const padR = 28;
  const padT = 26;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxEff = Math.max(35, ...power.map((p) => p.measuredEffectPct * 1.1));
  const xPos = (eff: number): number => padL + (Math.max(0, eff) / maxEff) * plotW;
  const yPos = (rate: number): number => padT + plotH - rate * plotH;

  return (
    <figure className="chart-figure">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Detection recall across ${power.length} measured effect sizes`}
      >
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#64748b" />
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="#64748b" />
        <line
          x1={padL}
          y1={yPos(0.9).toFixed(1)}
          x2={width - padR}
          y2={yPos(0.9).toFixed(1)}
          stroke="#34d399"
          strokeDasharray="4 4"
        />
        <polyline
          fill="none"
          stroke="#60a5fa"
          strokeWidth="2"
          points={power
            .map((p) => `${xPos(p.measuredEffectPct).toFixed(1)},${yPos(p.recall.rate).toFixed(1)}`)
            .join(" ")}
        />
        {power.map((p) => {
          const cx = xPos(p.measuredEffectPct);
          const cy = yPos(p.recall.rate);
          return (
            <g key={p.nominalEffectPct}>
              <line
                x1={cx.toFixed(1)}
                y1={yPos(p.recall.upper).toFixed(1)}
                x2={cx.toFixed(1)}
                y2={yPos(p.recall.lower).toFixed(1)}
                stroke="currentColor"
                strokeWidth="1.8"
              />
              <circle cx={cx.toFixed(1)} cy={cy.toFixed(1)} r="4.5" fill="#60a5fa" />
              <text
                x={cx.toFixed(1)}
                y={height - 14}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
              >
                +{p.measuredEffectPct.toFixed(1)}%
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-caption">
        Measured recall vs calibrated effect size with exact 95% Clopper-Pearson intervals (dashed
        green line marks 90% recall target).
      </figcaption>
    </figure>
  );
}

export function BisectAccuracyChart({ bisect }: { bisect: EvalSummary["bisect"] }) {
  const width = 580;
  const height = 220;
  const padL = 62;
  const padR = 24;
  const padT = 26;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxProbes =
    Math.max(6, ...bisect.map((b) => Math.max(b.maxProbesUsed, b.ceilLog2N + 3))) * 1.15;
  const yPos = (val: number): number => padT + plotH - (val / maxProbes) * plotH;

  return (
    <figure className="chart-figure">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Bisect probe counts across ${bisect.length} history lengths`}
      >
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#64748b" />
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="#64748b" />
        {bisect.map((b, idx) => {
          const cx = padL + ((idx + 0.5) * plotW) / bisect.length;
          const barW = 22;
          const yAvg = yPos(b.avgProbesUsed);
          const yMax = yPos(b.maxProbesUsed);
          const yZero = yPos(0);
          return (
            <g key={b.length}>
              <rect
                x={(cx - barW - 2).toFixed(1)}
                y={yAvg.toFixed(1)}
                width={barW}
                height={Math.max(2, yZero - yAvg).toFixed(1)}
                fill="#38bdf8"
              />
              <rect
                x={(cx + 2).toFixed(1)}
                y={yMax.toFixed(1)}
                width={barW}
                height={Math.max(2, yZero - yMax).toFixed(1)}
                fill="#818cf8"
              />
              <line
                x1={(cx - barW - 6).toFixed(1)}
                y1={yPos(b.ceilLog2N).toFixed(1)}
                x2={(cx + barW + 6).toFixed(1)}
                y2={yPos(b.ceilLog2N).toFixed(1)}
                stroke="#fb923c"
                strokeWidth="2"
              />
              <text
                x={cx.toFixed(1)}
                y={height - 14}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
              >
                n={b.length}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-caption">
        Average (blue) and maximum (indigo) fresh probes used vs ceil(log2(n)) theoretical bound
        (orange line).
      </figcaption>
    </figure>
  );
}
