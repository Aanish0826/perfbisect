export function formatSignedPct(val: number): string {
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

export function formatPValue(p: number): string {
  return p < 0.0001 ? p.toExponential(2) : p.toFixed(4);
}

export function CiEffectText({
  changePct,
  ciLowerPct,
  ciUpperPct,
}: {
  changePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
}) {
  return (
    <span className="mono">
      {formatSignedPct(changePct)} (95% CI [{formatSignedPct(ciLowerPct)},{" "}
      {formatSignedPct(ciUpperPct)}])
    </span>
  );
}

export function LoadingState({ label = "Loading data..." }: { label?: string }) {
  return (
    <div className="state-box" role="status" aria-live="polite">
      <p>{label}</p>
    </div>
  );
}

export function ErrorState({ message }: { message: string }) {
  return (
    <div className="state-box state-error" role="alert">
      <strong>Unable to load view</strong>
      <p>{message}</p>
    </div>
  );
}

export function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="state-box">
      <h2>{title}</h2>
      <p className="muted">{description}</p>
    </div>
  );
}
