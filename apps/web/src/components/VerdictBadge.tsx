import type { Verdict } from "../api.js";

export interface VerdictBadgeProps {
  verdict: Verdict | null;
}

const VERDICT_CONFIG: Readonly<
  Record<Verdict, { icon: string; label: string; className: string }>
> = {
  regression: {
    icon: "▲",
    label: "Regression",
    className: "verdict-badge verdict-regression",
  },
  improvement: {
    icon: "▼",
    label: "Improvement",
    className: "verdict-badge verdict-improvement",
  },
  no_change: {
    icon: "●",
    label: "No change",
    className: "verdict-badge verdict-neutral",
  },
};

/** Verdict pill combining color, symbol icon, and text label (never color alone). */
export function VerdictBadge({ verdict }: VerdictBadgeProps) {
  if (verdict === null) {
    return (
      <span className="verdict-badge verdict-neutral">
        <span aria-hidden="true">○</span>
        <span>Pending</span>
      </span>
    );
  }
  const cfg = VERDICT_CONFIG[verdict];
  return (
    <span className={cfg.className}>
      <span aria-hidden="true">{cfg.icon}</span>
      <span>{cfg.label}</span>
    </span>
  );
}

export function BisectStatusBadge({
  status,
}: {
  status: "culprit_found" | "inconclusive" | "no_regression" | null;
}) {
  if (status === null) {
    return (
      <span className="verdict-badge verdict-neutral">
        <span aria-hidden="true">—</span>
        <span>Not bisected</span>
      </span>
    );
  }
  if (status === "culprit_found") {
    return (
      <span className="verdict-badge verdict-regression">
        <span aria-hidden="true">!</span>
        <span>Culprit found</span>
      </span>
    );
  }
  if (status === "inconclusive") {
    return (
      <span className="verdict-badge verdict-warn">
        <span aria-hidden="true">?</span>
        <span>Inconclusive</span>
      </span>
    );
  }
  return (
    <span className="verdict-badge verdict-neutral">
      <span aria-hidden="true">✓</span>
      <span>No regression</span>
    </span>
  );
}
