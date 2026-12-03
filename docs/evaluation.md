# PerfBisect Evaluation Harness

`@perfbisect/eval` (`perfbisect-eval`) measures PerfBisect's empirical false-positive rate, calibrated regression recall curve, environment noise CV, and auto-bisect culprit accuracy using resumable JSONL checkpointing.

> **Status**: Real Docker evaluation has **not yet been measured** on this workspace. Do not cite simulated numbers as real Docker results.

## 1. Methodology

1. **A/A False-Positive Rate (`aa`)**:
   - Compares identical commits (`0%` change) `N` times.
   - Reports **both** the rejection rate at configured `alpha` ($p < \alpha$) and the rejection rate under PerfBisect's full per-run decision rule ($\text{adj. } p < \alpha \land |\Delta| \ge \text{threshold} \land 0 \notin 95\%\text{ bootstrap CI}$), each with exact two-sided **95% Clopper-Pearson binomial intervals**.
2. **Calibrated Detection Power by Effect Size (`power`)**:
   - Injects deterministic workloads (for example `+2%`, `+5%`, `+10%`, `+20%`, `+30%`) into `examples/demo-bench` via pass/fractional array sorting.
   - **Calibration step**: Measures empirical median change (`calibration.jsonl`) before trials and reports recall against the **measured** effect size, never the unverified nominal label.
   - Reports observed Minimum Detectable Effect (`>= 90%` recall) strictly from measured trials, or explicitly states when 90% recall was not reached.
3. **Noise Characterization (`noise`)**:
   - Computes baseline sample Coefficient of Variation ($\text{CV} = s / \bar{x} \times 100\%$) across all collected baseline arrays and records the full host/container environment fingerprint and Docker image digest.
4. **Bisect Accuracy (`bisect`)**:
   - Evaluates linear commit histories of lengths `4, 8, 16, 32` with seeded random culprit indices (`0 .. n-1`).
   - Reports exact culprit rate, off-by-one rate, wrong rate, inconclusive rate (with Clopper-Pearson 95% CIs), and average/max fresh probes used vs $\lceil \log_2(n) \rceil$.

## 2. Two Modes & Strict Separation

- **`--mode docker`**: End-to-end sandboxed Docker execution (`DockerRunner`). Slowest, real hardware + container scheduling noise. Writes raw samples to `eval-results/<run-id>/*.jsonl` after every trial; re-running with the same `--run-id` resumes automatically at the first missing `trialKey`.
- **`--mode simulated`**: Fast simulated sweep using the same Mann-Whitney/Holm/bootstrap stats engine and bisect search. Pass `--samples-from <docker-run-id>` to **bootstrap-resample real Docker baseline samples** recorded by a completed Docker run. Every table and chart is explicitly labeled `SIMULATED`, and resuming a `docker` run ID in `simulated` mode (or vice versa) is rejected.

## 3. Running Experiments & Expected Durations

Measured time on this host for an earlier local Docker demo comparison (`samples: 20`, `warmup: 5`): **~50 seconds per A/B comparison** (Docker mode); simulated runs finish in seconds. Full Docker sweeps have **not yet been measured**:

- **Estimated duration at ~50 s/comparison**:
  - `30` A/A trials + calibration (`5` effects) + `20` trials × `5` effects = `135` comparisons → `135 × 50 s ≈ 6,750 s` (~1 hour 50 minutes).
  - Adding `bisect` across `4, 8, 16, 32` adds `ceil(log2(n)) + 1..2` comparisons per bisect trial (~4 to 6 minutes per bisect trial).

```powershell
# Small real Docker run (resumable if interrupted via --run-id)
npm run build
npm run eval -- run --mode docker --run-id docker-eval-1 --experiments noise,aa,power --aa-trials 30 --power-trials 20 --noise-trials 5 --effects 2,5,10,20,30

# Real Docker bisect accuracy sweep
npm run eval -- run --mode docker --run-id docker-eval-1 --experiments bisect --bisect-trials 5 --bisect-lengths 4,8,16,32

# Bootstrap-simulated sweep from recorded Docker samples
npm run eval -- run --mode simulated --run-id sim-bootstrap-1 --samples-from docker-eval-1

# Regenerate REPORT.md and static SVG charts from any saved run
npm run eval:report -- docker-eval-1
```

## 4. Publishing Results

`eval-results/` is gitignored except `eval-results/published/`. To commit a verified report:

1. Run a real Docker evaluation and generate `REPORT.md` + `chart-*.svg`.
2. Copy the complete run directory into `eval-results/published/<run-id>/` (never hand-editing numbers or combining simulated and real runs).
