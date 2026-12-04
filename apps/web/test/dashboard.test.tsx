// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApiBenchmarkSamples,
  ApiBisectRun,
  ApiEvaluationResponse,
  ApiHistoryPoint,
} from "../src/api.js";
import { DashboardRoutes } from "../src/App.js";
import { BisectTimeline } from "../src/components/BisectTimeline.js";
import { BisectAccuracyChart, FprChart, RecallChart } from "../src/components/EvaluationCharts.js";
import { HistoryChart } from "../src/components/HistoryChart.js";
import { SampleDotPlot } from "../src/components/SampleDotPlot.js";
import {
  CiEffectText,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../src/components/StatusViews.js";
import { BisectStatusBadge, VerdictBadge } from "../src/components/VerdictBadge.js";
import { EvaluationPage } from "../src/pages/EvaluationPage.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Explicitly marked fixture data for component & SVG chart tests (not real production measurements).
const FIXTURE_SAMPLES: ApiBenchmarkSamples = {
  benchmarkName: "fixture_sort_bench",
  unit: "ms",
  direction: "lower_is_better",
  baseSamples: [10.0, 10.2, 9.9, 10.1, 10.0],
  headSamples: [13.0, 13.1, 12.9, 13.2, 13.0],
  baseMedian: 10.0,
  headMedian: 13.0,
};

const FIXTURE_BISECT: ApiBisectRun = {
  status: "culprit_found",
  inconclusiveReason: null,
  totalCommitsInRange: 4,
  bisectedCommitsCount: 4,
  truncatedToNewest: false,
  probesUsed: 3,
  probeBudget: 5,
  culpritSha: "aaaa111122223333444455556666777788889999",
  shortCulpritSha: "aaaa111",
  culpritAuthorName: "Fixture Author",
  culpritMessage: "fixture: slowdown commit",
  culpritBenchmarkName: "fixture_sort_bench",
  culpritUnit: "ms",
  culpritBaseMedian: 10.0,
  culpritHeadMedian: 13.0,
  culpritChangePct: 30.0,
  culpritCiLowerPct: 26.0,
  culpritCiUpperPct: 34.0,
  culpritAdjustedPValue: 0.0001,
  confidenceNote: "Fixture confidence note (demo fixture only).",
  createdAt: "2026-12-03T00:00:00.000Z",
  probes: [
    {
      probeOrder: 1,
      commitIndex: 1,
      candidateSha: "0000111122223333444455556666777788889999",
      shortSha: "0000111",
      authorName: "Fixture Author",
      message: "fixture: baseline step",
      benchmarkName: "fixture_sort_bench",
      unit: "ms",
      baseMedian: 10.0,
      candidateMedian: 10.1,
      changePct: 1.0,
      ciLowerPct: -1.0,
      ciUpperPct: 3.0,
      adjustedPValue: 0.45,
      verdict: "no_change",
      borderline: false,
      extraRounds: 0,
      fromCache: false,
    },
    {
      probeOrder: 2,
      commitIndex: 2,
      candidateSha: "aaaa111122223333444455556666777788889999",
      shortSha: "aaaa111",
      authorName: "Fixture Author",
      message: "fixture: slowdown commit",
      benchmarkName: "fixture_sort_bench",
      unit: "ms",
      baseMedian: 10.0,
      candidateMedian: 13.0,
      changePct: 30.0,
      ciLowerPct: 26.0,
      ciUpperPct: 34.0,
      adjustedPValue: 0.0001,
      verdict: "regression",
      borderline: false,
      extraRounds: 0,
      fromCache: false,
    },
  ],
};

const FIXTURE_HISTORY: ApiHistoryPoint[] = [
  {
    sha: "0000111122223333444455556666777788889999",
    shortSha: "0000111",
    message: "fixture base",
    authorName: "Fixture Author",
    committedAt: "2026-12-03T00:00:00.000Z",
    benchmarkName: "fixture_sort_bench",
    unit: "ms",
    direction: "lower_is_better",
    median: 10.0,
    baseMedian: null,
    changePct: null,
    ciLowerPct: null,
    ciUpperPct: null,
    adjustedPValue: null,
    verdict: null,
  },
  {
    sha: "aaaa111122223333444455556666777788889999",
    shortSha: "aaaa111",
    message: "fixture regression",
    authorName: "Fixture Author",
    committedAt: "2026-12-03T00:05:00.000Z",
    benchmarkName: "fixture_sort_bench",
    unit: "ms",
    direction: "lower_is_better",
    median: 13.0,
    baseMedian: 10.0,
    changePct: 30.0,
    ciLowerPct: 26.0,
    ciUpperPct: 34.0,
    adjustedPValue: 0.0001,
    verdict: "regression",
  },
];

const FIXTURE_EVAL: ApiEvaluationResponse = {
  available: true,
  runId: "fixture-sim-eval",
  publishedRuns: ["fixture-sim-eval"],
  summary: {
    mode: "simulated",
    seed: 2026,
    date: "2026-12-03T00:00:00.000Z",
    gitCommit: "abcdef123456",
    nodeVersion: "v20.20.2",
    dockerImage: "node:20-bookworm-slim",
    dockerImageDigest: "not-applicable-simulated",
    fingerprint: {
      os: "linux",
      arch: "x64",
      cpuModel: "Fixture CPU",
      cpuCores: 4,
      runnerType: "fake",
      image: null,
      containerLimits: null,
    },
    config: {
      alpha: 0.01,
      thresholdPct: 5,
      samples: 20,
      warmup: 3,
      simulatedNoiseSource: "fixture simulated data (test only)",
    },
    noise: {
      totalSampleArrays: 10,
      totalSamplePoints: 200,
      pooledCvPct: 1.5,
      medianSampleCvPct: 1.4,
      minSampleCvPct: 1.1,
      maxSampleCvPct: 2.0,
      medianBaselineMs: 20.0,
    },
    aa: {
      trials: 20,
      rawPRejections: 0,
      rawPFpr: { successes: 0, trials: 20, confidence: 0.95, rate: 0, lower: 0, upper: 0.1684 },
      decisionRejections: 0,
      decisionFpr: { successes: 0, trials: 20, confidence: 0.95, rate: 0, lower: 0, upper: 0.1684 },
    },
    power: [
      {
        nominalEffectPct: 10,
        measuredEffectPct: 10.1,
        trials: 20,
        detections: 19,
        recall: {
          successes: 19,
          trials: 20,
          confidence: 0.95,
          rate: 0.95,
          lower: 0.751,
          upper: 0.999,
        },
        meanMeasuredChangePct: 10.1,
      },
    ],
    minimumDetectableEffectPct: 10.1,
    bisect: [
      {
        length: 8,
        ceilLog2N: 3,
        trials: 10,
        exactCount: 9,
        offByOneCount: 1,
        wrongCount: 0,
        inconclusiveCount: 0,
        exactRate: {
          successes: 9,
          trials: 10,
          confidence: 0.95,
          rate: 0.9,
          lower: 0.555,
          upper: 0.997,
        },
        offByOneRate: {
          successes: 1,
          trials: 10,
          confidence: 0.95,
          rate: 0.1,
          lower: 0.003,
          upper: 0.445,
        },
        inconclusiveRate: {
          successes: 0,
          trials: 10,
          confidence: 0.95,
          rate: 0,
          lower: 0,
          upper: 0.308,
        },
        avgProbesUsed: 4.2,
        maxProbesUsed: 5,
      },
    ],
  },
};

describe("Dashboard UI components", () => {
  it("renders verdict badges with both symbol icons and text labels", () => {
    render(
      <div>
        <VerdictBadge verdict="regression" />
        <VerdictBadge verdict="improvement" />
        <VerdictBadge verdict="no_change" />
        <VerdictBadge verdict={null} />
        <BisectStatusBadge status="culprit_found" />
        <BisectStatusBadge status="inconclusive" />
      </div>,
    );

    expect(screen.getByText("Regression")).toBeInTheDocument();
    expect(screen.getByText("▲")).toBeInTheDocument();
    expect(screen.getByText("Improvement")).toBeInTheDocument();
    expect(screen.getByText("▼")).toBeInTheDocument();
    expect(screen.getByText("No change")).toBeInTheDocument();
    expect(screen.getByText("Pending")).toBeInTheDocument();
    expect(screen.getByText("Culprit found")).toBeInTheDocument();
    expect(screen.getByText("Inconclusive")).toBeInTheDocument();
  });

  it("formats effect sizes with 95% confidence intervals and renders loading, error, and empty states", () => {
    render(
      <div>
        <CiEffectText changePct={12.34} ciLowerPct={8.5} ciUpperPct={16.2} />
        <LoadingState label="Fetching fixture..." />
        <ErrorState message="Fixture request error" />
        <EmptyState title="No fixture data" description="Nothing recorded yet." />
      </div>,
    );

    expect(screen.getByText("+12.34% (95% CI [+8.50%, +16.20%])")).toBeInTheDocument();
    expect(screen.getByText("Fetching fixture...")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Fixture request error");
    expect(screen.getByText("No fixture data")).toBeInTheDocument();
  });

  it("renders SVG chart components with fixture data and bisect culprit/inconclusive states", () => {
    const evalSummary = FIXTURE_EVAL.summary;
    if (evalSummary === null || evalSummary.aa === null) {
      throw new Error("Expected fixture eval summary");
    }

    const { rerender } = render(
      <div>
        <SampleDotPlot sampleSet={FIXTURE_SAMPLES} />
        <BisectTimeline bisect={FIXTURE_BISECT} />
        <HistoryChart points={FIXTURE_HISTORY} benchmark="fixture_sort_bench" />
        <FprChart aa={evalSummary.aa} alpha={evalSummary.config.alpha} />
        <RecallChart power={evalSummary.power} />
        <BisectAccuracyChart bisect={evalSummary.bisect} />
      </div>,
    );

    expect(screen.getByRole("img", { name: /Raw sample strip plot/i })).toBeInTheDocument();
    expect(screen.getByText("Likely Culprit")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Commit history chart/i })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /False-positive rate/i })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Detection recall/i })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Bisect probe counts/i })).toBeInTheDocument();

    // Inconclusive state must explain plains and never show Likely Culprit
    rerender(
      <BisectTimeline
        bisect={{
          ...FIXTURE_BISECT,
          status: "inconclusive",
          culpritSha: null,
          shortCulpritSha: null,
          inconclusiveReason: "Fixture non-monotonic history.",
        }}
      />,
    );
    expect(screen.queryByText("Likely Culprit")).not.toBeInTheDocument();
    expect(screen.getByText(/Fixture non-monotonic history\./)).toBeInTheDocument();
  });

  it("renders EvaluationPage strictly from API data without inventing numbers", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(FIXTURE_EVAL), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <MemoryRouter initialEntries={["/evaluation"]}>
        <Routes>
          <Route path="/evaluation" element={<EvaluationPage adminToken="" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Evaluation — SIMULATED EVALUATION/)).toBeInTheDocument();
    expect(screen.getByText(/fixture-sim-eval/)).toBeInTheDocument();
    expect(screen.getByText(/10\.10% \(measured\)/)).toBeInTheDocument();
    expect(screen.getByText("abcdef123456")).toBeInTheDocument();
    expect(
      screen.getByText(
        /shared cloud CI VMs and other hardware configurations were not measured here/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/do not generalize/i)).not.toBeInTheDocument();
  });

  it("renders searched directory and missing-file diagnostics when no published evaluation run is loadable", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          available: false,
          runId: null,
          publishedRuns: [],
          searchedDir: "/repo/eval-results/published",
          emptyReason:
            'Searched "/repo/eval-results/published". Found 1 candidate directory, none loadable: docker-eval-v1 (missing: metadata.json).',
          runDiagnostics: [
            { runId: "docker-eval-v1", missingFiles: ["metadata.json"], invalidFiles: [] },
          ],
          summary: null,
        } satisfies ApiEvaluationResponse),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    render(
      <MemoryRouter initialEntries={["/evaluation"]}>
        <Routes>
          <Route path="/evaluation" element={<EvaluationPage adminToken="" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("No published evaluation run found")).toBeInTheDocument();
    expect(screen.getByText("/repo/eval-results/published")).toBeInTheDocument();
    expect(screen.getAllByText(/missing: metadata\.json/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("docker-eval-v1")).toBeInTheDocument();
  });

  it("renders long provenance values cleanly, truncates long digests, and copies the full digest on click", async () => {
    const baseSummary = FIXTURE_EVAL.summary;
    if (baseSummary === null) throw new Error("Expected fixture eval summary");

    const longCommit = "aaca74d8237e9f1b4c2d8e0f1122334455667788";
    const longNode = "v24.13.1-custom-lts-build+20261204";
    const longDigest =
      "node@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0";
    const longCpu =
      "13th Gen Intel(R) Core(TM) i5-1335U Dual-Cluster Mobile Workstation Processor @ 4.60GHz";

    const longEval: ApiEvaluationResponse = {
      ...FIXTURE_EVAL,
      summary: {
        ...baseSummary,
        gitCommit: longCommit,
        nodeVersion: longNode,
        dockerImageDigest: longDigest,
        fingerprint: {
          ...baseSummary.fingerprint,
          cpuModel: longCpu,
        },
      },
    };

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(longEval), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const { container } = render(
      <MemoryRouter initialEntries={["/evaluation"]}>
        <Routes>
          <Route path="/evaluation" element={<EvaluationPage adminToken="" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(longCommit)).toBeInTheDocument();
    expect(screen.getByText(longNode)).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(longCpu.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))),
    ).toBeInTheDocument();

    const copyBtn = screen.getByRole("button", {
      name: new RegExp(`Copy full Docker image digest: ${longDigest}`),
    });
    expect(copyBtn).toHaveAttribute("title", longDigest);
    expect(copyBtn).toHaveTextContent("node@sha256:2cf067…febfc0");
    expect(copyBtn).toHaveTextContent("Copy");

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(longDigest);
    });
    expect(await screen.findByText("Copied")).toBeInTheDocument();

    const provenanceCard = container.querySelector(".kv-list-provenance");
    expect(provenanceCard).not.toBeNull();
    const axeResults = await axe.run(container);
    expect(axeResults.violations).toEqual([]);
  });

  it("displays visible Demo data markers when repositories or PRs come from fake runner seeding", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url.endsWith("/api/overview")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              authenticated: false,
              publicDemoOnly: true,
              repositories: [
                {
                  owner: "demo",
                  name: "perfbisect-demo",
                  fullName: "demo/perfbisect-demo",
                  defaultBranch: "main",
                  isPublicDemo: true,
                  prCount: 1,
                  latestVerdict: "regression",
                  latestPrNumber: 2,
                  hasDemoData: true,
                  updatedAt: "2026-12-04T00:00:00.000Z",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/api/repos/demo/perfbisect-demo/pulls")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              repository: {
                owner: "demo",
                name: "perfbisect-demo",
                fullName: "demo/perfbisect-demo",
              },
              pulls: [
                {
                  prNumber: 2,
                  baseBranch: "main",
                  headBranch: "pr-multi",
                  baseSha: "1111111111111111111111111111111111111111",
                  headSha: "2222222222222222222222222222222222222222",
                  shortBaseSha: "1111111",
                  shortHeadSha: "2222222",
                  isFork: false,
                  state: "open",
                  latestVerdict: "regression",
                  benchmarkCount: 1,
                  bisectStatus: "culprit_found",
                  culpritShortSha: "2222222",
                  jobStatus: "completed",
                  hasDemoData: true,
                  updatedAt: "2026-12-04T00:00:00.000Z",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ error: "Not found" }), { status: 404 }));
    });

    render(
      <MemoryRouter initialEntries={["/"]}>
        <DashboardRoutes
          adminToken=""
          onSaveToken={() => undefined}
          onClearToken={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText("demo/perfbisect-demo")).toBeInTheDocument();
    expect(screen.getAllByText("Demo data").length).toBeGreaterThanOrEqual(2);
  });

  it("passes axe-core accessibility checks on key dashboard shell and chart components", async () => {
    const evalSummary = FIXTURE_EVAL.summary;
    if (evalSummary === null || evalSummary.aa === null) {
      throw new Error("Expected fixture eval summary");
    }

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ repositories: [], authenticated: false, publicDemoOnly: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { container } = render(
      <MemoryRouter initialEntries={["/"]}>
        <DashboardRoutes
          adminToken=""
          onSaveToken={() => undefined}
          onClearToken={() => undefined}
        />
        <section aria-label="Fixture charts">
          <h1>Chart Accessibility Fixture</h1>
          <SampleDotPlot sampleSet={FIXTURE_SAMPLES} />
          <BisectTimeline bisect={FIXTURE_BISECT} />
          <HistoryChart points={FIXTURE_HISTORY} benchmark="fixture_sort_bench" />
          <FprChart aa={evalSummary.aa} alpha={evalSummary.config.alpha} />
          <RecallChart power={evalSummary.power} />
          <BisectAccuracyChart bisect={evalSummary.bisect} />
        </section>
      </MemoryRouter>,
    );

    // Wait for initial async effect to settle cleanly
    await screen.findByText(/No repositories visible/i);

    const results = await axe.run(container, {
      rules: {
        // jsdom has no CSS layout/canvas color rendering; disable color-contrast check only under jsdom
        "color-contrast": { enabled: false },
        // Avoid nested-landmark violation from the extra test section sibling alongside <main>
        region: { enabled: false },
      },
    });
    expect(results.violations).toEqual([]);
  });
});
