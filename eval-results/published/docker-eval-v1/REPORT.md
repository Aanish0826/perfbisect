# PerfBisect Evaluation Report — REAL DOCKER EVALUATION

> **REAL DOCKER RUN**: Executed end-to-end inside isolated Docker containers on commit `aaca74d8237e`.

## Run Provenance

| Metadata            | Value                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Evaluation Mode     | **REAL DOCKER EVALUATION**                                                                                                 |
| Trials              | 130                                                                                                                        |
| Seed                | 20261203                                                                                                                   |
| Date (UTC)          | 2026-12-03T06:42:02.395Z                                                                                                   |
| Git Commit          | `aaca74d8237e`                                                                                                             |
| Node Version        | v24.13.1                                                                                                                   |
| Docker Image        | `node:20-bookworm-slim`                                                                                                    |
| Docker Image Digest | `node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`                                             |
| Fingerprint         | docker (linux/x64, 12 cores, 13th Gen Intel(R) Core(TM) i5-1335U, image node:20-bookworm-slim, 1 CPU, 512 MB RAM, 64 PIDs) |

## 1. Noise Characterization

| Metadata            | Value                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Evaluation Mode     | **REAL DOCKER EVALUATION**                                                                                                 |
| Trials              | 170                                                                                                                        |
| Seed                | 20261203                                                                                                                   |
| Date (UTC)          | 2026-12-03T06:42:02.395Z                                                                                                   |
| Git Commit          | `aaca74d8237e`                                                                                                             |
| Node Version        | v24.13.1                                                                                                                   |
| Docker Image        | `node:20-bookworm-slim`                                                                                                    |
| Docker Image Digest | `node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`                                             |
| Fingerprint         | docker (linux/x64, 12 cores, 13th Gen Intel(R) Core(TM) i5-1335U, image node:20-bookworm-slim, 1 CPU, 512 MB RAM, 64 PIDs) |

| Metric                               | Measured Value |
| ------------------------------------ | -------------: |
| Sample Arrays Collected              |            170 |
| Total Baseline Measurements          |           3425 |
| Baseline Median Duration             |      10.353 ms |
| Pooled Coefficient of Variation (CV) |          7.90% |
| Median Per-Array CV                  |          6.41% |
| Min / Max Per-Array CV               | 2.31% / 23.29% |

## 2. A/A False-Positive Rate

| Metadata            | Value                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Evaluation Mode     | **REAL DOCKER EVALUATION**                                                                                                 |
| Trials              | 30                                                                                                                         |
| Seed                | 20261203                                                                                                                   |
| Date (UTC)          | 2026-12-03T06:42:02.395Z                                                                                                   |
| Git Commit          | `aaca74d8237e`                                                                                                             |
| Node Version        | v24.13.1                                                                                                                   |
| Docker Image        | `node:20-bookworm-slim`                                                                                                    |
| Docker Image Digest | `node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`                                             |
| Fingerprint         | docker (linux/x64, 12 cores, 13th Gen Intel(R) Core(TM) i5-1335U, image node:20-bookworm-slim, 1 CPU, 512 MB RAM, 64 PIDs) |

| Criterion                                               | Rejections / Trials |   FPR | Exact 95% Clopper-Pearson CI | Mean Duration |
| ------------------------------------------------------- | ------------------: | ----: | ---------------------------: | ------------: |
| Configured alpha (0.01)                                 |              0 / 30 | 0.00% |              [0.00%, 11.57%] |      26819 ms |
| Per-run decision rule (alpha=0.01, threshold=5%, CI!=0) |              0 / 30 | 0.00% |              [0.00%, 11.57%] |      26819 ms |

![A/A False-Positive Rate](./chart-fpr.svg)

## 3. Detection Power by Measured Effect Size

| Metadata            | Value                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Evaluation Mode     | **REAL DOCKER EVALUATION**                                                                                                 |
| Trials              | 100                                                                                                                        |
| Seed                | 20261203                                                                                                                   |
| Date (UTC)          | 2026-12-03T06:42:02.395Z                                                                                                   |
| Git Commit          | `aaca74d8237e`                                                                                                             |
| Node Version        | v24.13.1                                                                                                                   |
| Docker Image        | `node:20-bookworm-slim`                                                                                                    |
| Docker Image Digest | `node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`                                             |
| Fingerprint         | docker (linux/x64, 12 cores, 13th Gen Intel(R) Core(TM) i5-1335U, image node:20-bookworm-slim, 1 CPU, 512 MB RAM, 64 PIDs) |

| Nominal Slowdown | Calibrated Measured Effect | Trials | Detected | Recall | Exact 95% Clopper-Pearson CI | Mean Trial Time |
| ---------------: | -------------------------: | -----: | -------: | -----: | ---------------------------: | --------------: |
|            +2.0% |                     +2.61% |     20 |        0 |   0.0% |                [0.0%, 16.8%] |        26455 ms |
|            +5.0% |                     +4.52% |     20 |        6 |  30.0% |               [11.9%, 54.3%] |        27600 ms |
|           +10.0% |                     +9.18% |     20 |       19 |  95.0% |               [75.1%, 99.9%] |        25850 ms |
|           +20.0% |                    +18.66% |     20 |       20 | 100.0% |              [83.2%, 100.0%] |        24933 ms |
|           +30.0% |                    +27.21% |     20 |       20 | 100.0% |              [83.2%, 100.0%] |        25572 ms |

**Observed Minimum Detectable Effect (>= 90% recall)**: **+9.18%** (measured via calibration step).

![Detection Recall vs Measured Effect Size](./chart-recall.svg)

> **Small sample notice**: One or more effect-size buckets have fewer than 30 trials, resulting in wider Clopper-Pearson intervals.

## 4. Auto-Bisect Attribution Accuracy & Probe Budget

Not yet measured in this run.

## 5. Limitations & Measurement Caveats

- **Single-machine hardware**: All runs were collected on a single host (docker (linux/x64, 12 cores, 13th Gen Intel(R) Core(TM) i5-1335U, image node:20-bookworm-slim, 1 CPU, 512 MB RAM, 64 PIDs)); multi-tenant cloud CI VMs typically exhibit higher variance.
- **Container & scheduler noise**: Docker Desktop / container runtime scheduling and host background load affect per-round CPU timing.
- **Benchmark workload scope**: Measurements come from the deterministic CPU-bound `sort_seeded_array` workload (`examples/demo-bench`); I/O-bound, GC-heavy, or multi-threaded workloads can behave differently.
- **Observed minimum detectable effect**: Under these settings (samples=20, threshold=5%, alpha=0.01), >= 90% recall was first observed at +9.18% measured slowdown.
