import type { ApiBenchmarkSamples } from "../api.js";

/**
 * Pure SVG dot/strip plot comparing raw sample distributions for baseline vs PR head
 * with median markers (no external charting dependencies).
 */
export function SampleDotPlot({ sampleSet }: { sampleSet: ApiBenchmarkSamples }) {
  const allValues = [...sampleSet.baseSamples, ...sampleSet.headSamples];
  if (allValues.length === 0) {
    return <p className="muted">No raw samples stored for {sampleSet.benchmarkName}.</p>;
  }

  const width = 560;
  const height = 200;
  const padL = 70;
  const padR = 24;
  const padT = 28;
  const padB = 42;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const minVal = Math.min(...allValues);
  const maxVal = Math.max(...allValues);
  const span = maxVal - minVal || 1;
  const lo = minVal - span * 0.1;
  const hi = maxVal + span * 0.1;
  const xPos = (val: number): number => padL + ((val - lo) / (hi - lo)) * plotW;

  const baseY = padT + plotH * 0.32;
  const headY = padT + plotH * 0.72;

  const deterministicOffset = (idx: number, count: number): number => {
    if (count <= 1) return 0;
    const mod = ((idx * 37) % 11) - 5;
    return mod * 2.2;
  };

  return (
    <figure className="chart-figure">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Raw sample strip plot for ${sampleSet.benchmarkName}: base median ${sampleSet.baseMedian.toFixed(3)} ${sampleSet.unit}, head median ${sampleSet.headMedian.toFixed(3)} ${sampleSet.unit}`}
      >
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="#64748b" />
        <text x={padL} y={padT + plotH + 18} fontSize="11" fill="currentColor">
          {lo.toFixed(2)} {sampleSet.unit}
        </text>
        <text
          x={width - padR}
          y={padT + plotH + 18}
          textAnchor="end"
          fontSize="11"
          fill="currentColor"
        >
          {hi.toFixed(2)} {sampleSet.unit}
        </text>

        <text x={padL - 8} y={baseY + 4} textAnchor="end" fontSize="12" fill="currentColor">
          Base (n={sampleSet.baseSamples.length})
        </text>
        <text x={padL - 8} y={headY + 4} textAnchor="end" fontSize="12" fill="currentColor">
          Head (n={sampleSet.headSamples.length})
        </text>

        {sampleSet.baseSamples.map((v, idx) => (
          <circle
            key={`b-${idx}`}
            cx={xPos(v).toFixed(1)}
            cy={(baseY + deterministicOffset(idx, sampleSet.baseSamples.length)).toFixed(1)}
            r="3.5"
            fill="#60a5fa"
            fillOpacity="0.8"
          />
        ))}
        <line
          x1={xPos(sampleSet.baseMedian).toFixed(1)}
          y1={baseY - 16}
          x2={xPos(sampleSet.baseMedian).toFixed(1)}
          y2={baseY + 16}
          stroke="#93c5fd"
          strokeWidth="2.5"
        />

        {sampleSet.headSamples.map((v, idx) => (
          <circle
            key={`h-${idx}`}
            cx={xPos(v).toFixed(1)}
            cy={(headY + deterministicOffset(idx, sampleSet.headSamples.length)).toFixed(1)}
            r="3.5"
            fill="#f59e0b"
            fillOpacity="0.8"
          />
        ))}
        <line
          x1={xPos(sampleSet.headMedian).toFixed(1)}
          y1={headY - 16}
          x2={xPos(sampleSet.headMedian).toFixed(1)}
          y2={headY + 16}
          stroke="#fbbf24"
          strokeWidth="2.5"
        />
      </svg>
      <figcaption className="chart-caption">
        <span className="mono">{sampleSet.benchmarkName}</span>: vertical bars mark sample medians
        (Base: {sampleSet.baseMedian.toFixed(3)} {sampleSet.unit}, Head:{" "}
        {sampleSet.headMedian.toFixed(3)} {sampleSet.unit}).
      </figcaption>
    </figure>
  );
}
