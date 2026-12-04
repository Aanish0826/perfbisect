import { useEffect, useRef, useState } from "react";
import { type ApiEvaluationResponse, fetchEvaluation } from "../api.js";
import { BisectAccuracyChart, FprChart, RecallChart } from "../components/EvaluationCharts.js";
import { EmptyState, ErrorState, LoadingState } from "../components/StatusViews.js";

function truncateDigest(digest: string, maxLen = 28): string {
  if (digest.length <= maxLen) return digest;
  return `${digest.slice(0, 18)}…${digest.slice(-6)}`;
}

export function EvaluationPage({ adminToken }: { adminToken: string }) {
  const [data, setData] = useState<ApiEvaluationResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    void fetchEvaluation(adminToken)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load evaluation data");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [adminToken]);

  if (loading) {
    return <LoadingState label="Loading published evaluation metrics..." />;
  }
  if (error !== null) {
    return <ErrorState message={error} />;
  }
  if (data === null || !data.available || data.summary === null) {
    const diagnostics = data?.runDiagnostics ?? [];
    const fallbackDesc =
      "No valid published evaluation run (metadata.json + JSONL result files) was found.";
    return (
      <div className="section-stack">
        <EmptyState
          title="No published evaluation run found"
          description={data?.emptyReason ?? fallbackDesc}
        />
        {(data?.searchedDir !== undefined || diagnostics.length > 0) && (
          <section className="card" aria-labelledby="eval-empty-diagnostics">
            <h2 id="eval-empty-diagnostics">Diagnostics</h2>
            {data?.searchedDir !== undefined && (
              <p className="muted">
                Searched directory: <span className="mono">{data.searchedDir}</span>
              </p>
            )}
            {diagnostics.length > 0 && (
              <ul>
                {diagnostics.map((item) => (
                  <li key={item.runId}>
                    <span className="mono">{item.runId}</span>
                    {item.missingFiles.length > 0 && (
                      <span> — missing: {item.missingFiles.join(", ")}</span>
                    )}
                    {item.invalidFiles.length > 0 && (
                      <span> — invalid: {item.invalidFiles.join(", ")}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    );
  }

  const s = data.summary;
  const totalTrials =
    (s.aa?.trials ?? 0) +
    s.power.reduce((acc, p) => acc + p.trials, 0) +
    s.bisect.reduce((acc, b) => acc + b.trials, 0);

  return (
    <div className="section-stack">
      <div className="page-header">
        <h1>
          Evaluation — {s.mode === "docker" ? "REAL DOCKER EVALUATION" : "SIMULATED EVALUATION"}
        </h1>
        <p className="muted">
          Derived strictly from JSONL records in <span className="mono">{data.runId}</span>.
        </p>
      </div>

      {s.mode === "simulated" && (
        <div className="notice-banner" role="note">
          <strong>Simulated Data Warning:</strong> These numbers were generated in{" "}
          <span className="mono">simulated</span> mode ({s.config.simulatedNoiseSource}), not real
          Docker execution.
        </div>
      )}

      <section className="card" aria-labelledby="eval-provenance">
        <h2 id="eval-provenance">Provenance &amp; Environment</h2>
        <dl className="kv-list kv-list-provenance">
          <div className="kv-item">
            <dt>Total Trials</dt>
            <dd>{totalTrials}</dd>
          </div>
          <div className="kv-item">
            <dt>Seed</dt>
            <dd className="mono">{s.seed}</dd>
          </div>
          <div className="kv-item">
            <dt>Date (UTC)</dt>
            <dd className="mono">{s.date}</dd>
          </div>
          <div className="kv-item">
            <dt>Git Commit</dt>
            <dd className="mono">{s.gitCommit}</dd>
          </div>
          <div className="kv-item">
            <dt>Node Version</dt>
            <dd className="mono">{s.nodeVersion}</dd>
          </div>
          <div className="kv-item">
            <dt>Docker Image &amp; Digest</dt>
            <dd>
              <div className="digest-row">
                <span className="mono">{s.dockerImage}</span>
                <button
                  type="button"
                  className="copy-digest-btn"
                  title={s.dockerImageDigest}
                  aria-label={`Copy full Docker image digest: ${s.dockerImageDigest}`}
                  onClick={() => {
                    const copy = async (): Promise<void> => {
                      try {
                        await navigator.clipboard.writeText(s.dockerImageDigest);
                        setCopiedDigest(true);
                        if (copyTimerRef.current !== null) {
                          window.clearTimeout(copyTimerRef.current);
                        }
                        copyTimerRef.current = window.setTimeout(() => {
                          setCopiedDigest(false);
                        }, 2000);
                      } catch {
                        // Ignore clipboard permission errors in restricted contexts
                      }
                    };
                    void copy();
                  }}
                >
                  <span>{truncateDigest(s.dockerImageDigest)}</span>
                  <span className="copy-digest-status" aria-live="polite">
                    {copiedDigest ? "Copied" : "Copy"}
                  </span>
                </button>
              </div>
            </dd>
          </div>
          <div className="kv-item">
            <dt>Machine / Fingerprint</dt>
            <dd>
              {s.fingerprint.os}/{s.fingerprint.arch}, {s.fingerprint.cpuCores} cores,{" "}
              {s.fingerprint.cpuModel}
            </dd>
          </div>
        </dl>
      </section>

      {s.noise !== null && (
        <section className="card" aria-labelledby="noise-heading">
          <h2 id="noise-heading">Noise Characterization (Coefficient of Variation)</h2>
          <dl className="kv-list">
            <div className="kv-item">
              <dt>Baseline Sample Arrays</dt>
              <dd>
                {s.noise.totalSampleArrays} ({s.noise.totalSamplePoints} points)
              </dd>
            </div>
            <div className="kv-item">
              <dt>Baseline Median</dt>
              <dd>{s.noise.medianBaselineMs.toFixed(3)} ms</dd>
            </div>
            <div className="kv-item">
              <dt>Pooled CV</dt>
              <dd>{s.noise.pooledCvPct.toFixed(2)}%</dd>
            </div>
            <div className="kv-item">
              <dt>Per-Array CV (Min / Med / Max)</dt>
              <dd>
                {s.noise.minSampleCvPct.toFixed(2)}% / {s.noise.medianSampleCvPct.toFixed(2)}% /{" "}
                {s.noise.maxSampleCvPct.toFixed(2)}%
              </dd>
            </div>
          </dl>
        </section>
      )}

      {s.aa !== null && (
        <section className="card section-stack" aria-labelledby="fpr-heading">
          <h2 id="fpr-heading">A/A False-Positive Rate (N={s.aa.trials})</h2>
          <FprChart aa={s.aa} alpha={s.config.alpha} />
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Rule</th>
                  <th className="num">Rejections / Trials</th>
                  <th className="num">FPR</th>
                  <th className="num">Exact 95% Clopper-Pearson CI</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Configured alpha ({s.config.alpha})</td>
                  <td className="num">
                    {s.aa.rawPRejections} / {s.aa.trials}
                  </td>
                  <td className="num">{(s.aa.rawPFpr.rate * 100).toFixed(2)}%</td>
                  <td className="num mono">
                    [{(s.aa.rawPFpr.lower * 100).toFixed(2)}%,{" "}
                    {(s.aa.rawPFpr.upper * 100).toFixed(2)}%]
                  </td>
                </tr>
                <tr>
                  <td>Per-run decision rule</td>
                  <td className="num">
                    {s.aa.decisionRejections} / {s.aa.trials}
                  </td>
                  <td className="num">{(s.aa.decisionFpr.rate * 100).toFixed(2)}%</td>
                  <td className="num mono">
                    [{(s.aa.decisionFpr.lower * 100).toFixed(2)}%,{" "}
                    {(s.aa.decisionFpr.upper * 100).toFixed(2)}%]
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      {s.power.length > 0 && (
        <section className="card section-stack" aria-labelledby="power-heading">
          <h2 id="power-heading">Detection Recall vs Measured Effect Size</h2>
          <RecallChart power={s.power} />
          <p>
            <strong>Observed Minimum Detectable Effect (&gt;= 90% recall):</strong>{" "}
            {s.minimumDetectableEffectPct !== null
              ? `+${s.minimumDetectableEffectPct.toFixed(2)}% (measured)`
              : "Not reached across tested effect sizes"}
          </p>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="num">Nominal</th>
                  <th className="num">Measured Effect</th>
                  <th className="num">Trials</th>
                  <th className="num">Detected</th>
                  <th className="num">Recall</th>
                  <th className="num">Exact 95% Clopper-Pearson CI</th>
                </tr>
              </thead>
              <tbody>
                {s.power.map((p) => (
                  <tr key={p.nominalEffectPct}>
                    <td className="num">+{p.nominalEffectPct.toFixed(1)}%</td>
                    <td className="num">+{p.measuredEffectPct.toFixed(2)}%</td>
                    <td className="num">{p.trials}</td>
                    <td className="num">{p.detections}</td>
                    <td className="num">{(p.recall.rate * 100).toFixed(1)}%</td>
                    <td className="num mono">
                      [{(p.recall.lower * 100).toFixed(1)}%, {(p.recall.upper * 100).toFixed(1)}%]
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {s.bisect.length > 0 && (
        <section className="card section-stack" aria-labelledby="eval-bisect-heading">
          <h2 id="eval-bisect-heading">Auto-Bisect Accuracy &amp; Probe Counts</h2>
          <BisectAccuracyChart bisect={s.bisect} />
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="num">Length</th>
                  <th className="num">ceil(log2(n))</th>
                  <th className="num">Trials</th>
                  <th className="num">Exact</th>
                  <th className="num">Off-by-1</th>
                  <th className="num">Inconclusive</th>
                  <th className="num">Avg / Max Probes</th>
                </tr>
              </thead>
              <tbody>
                {s.bisect.map((b) => (
                  <tr key={b.length}>
                    <td className="num">{b.length}</td>
                    <td className="num">{b.ceilLog2N}</td>
                    <td className="num">{b.trials}</td>
                    <td className="num">
                      {b.exactCount}/{b.trials} ({(b.exactRate.rate * 100).toFixed(1)}%)
                    </td>
                    <td className="num">
                      {b.offByOneCount} ({(b.offByOneRate.rate * 100).toFixed(1)}%)
                    </td>
                    <td className="num">
                      {b.inconclusiveCount} ({(b.inconclusiveRate.rate * 100).toFixed(1)}%)
                    </td>
                    <td className="num mono">
                      {b.avgProbesUsed.toFixed(2)} / {b.maxProbesUsed}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="card" aria-labelledby="limitations-heading">
        <h2 id="limitations-heading">Limitations</h2>
        <ul>
          <li>
            All trials were collected on a single host; shared cloud CI VMs and other hardware
            configurations were not measured here.
          </li>
          <li>
            Container runtime scheduling and host background load contribute to measured baseline
            CV.
          </li>
          <li>
            Benchmarks evaluate deterministic CPU array sorting (examples/demo-bench); I/O-bound,
            GC-heavy, and multi-threaded workloads were not measured here.
          </li>
        </ul>
      </section>
    </div>
  );
}
