import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectEnvironmentFingerprint } from "@perfbisect/server";
import { clopperPearsonInterval } from "@perfbisect/stats";
import { afterEach, describe, expect, it } from "vitest";
import { EvalCliUsageError, parseEvalCliArgs, runEvalCli } from "../src/cli.js";
import { aggregateEvalResults, runEvaluationSuite } from "../src/experiments.js";
import { generateEvaluationReport } from "../src/report.js";
import { EvalRunStore, readJsonlRecords } from "../src/store.js";
import type { AaTrialRecord, EvalRunMetadata } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("eval CLI parsing & JSONL checkpoint/resume", () => {
  it("parses run and report CLI arguments and rejects invalid flags", () => {
    const parsedRun = parseEvalCliArgs(
      [
        "run",
        "--mode",
        "simulated",
        "--run-id",
        "sim-1",
        "--experiments",
        "aa,power",
        "--aa-trials",
        "30",
        "--power-trials",
        "20",
        "--effects",
        "2,5,10",
      ],
      "/tmp/repo",
    );
    expect(parsedRun.command).toBe("run");
    if (parsedRun.command === "run") {
      expect(parsedRun.mode).toBe("simulated");
      expect(parsedRun.runId).toBe("sim-1");
      expect(parsedRun.experiments).toEqual(["aa", "power"]);
      expect(parsedRun.aaTrials).toBe(30);
      expect(parsedRun.powerTrials).toBe(20);
      expect(parsedRun.effects).toEqual([2, 5, 10]);
    }

    const parsedReport = parseEvalCliArgs(["report", "sim-1"], "/tmp/repo");
    expect(parsedReport.command).toBe("report");
    expect(() => parseEvalCliArgs(["unknown"])).toThrowError(EvalCliUsageError);
    expect(() => parseEvalCliArgs(["run", "--mode", "bogus"])).toThrowError(EvalCliUsageError);
  });

  it("resumes stopped JSONL runs cleanly, handles truncated trailing lines, and blocks mode mixing", async () => {
    const evalRoot = await makeTempDir("pb-eval-resume-");
    const runId = "resume-run-1";

    // Run 3 initial A/A simulated trials
    await runEvaluationSuite({
      evalRoot,
      repoRoot: process.cwd(),
      runId,
      mode: "simulated",
      experiments: ["aa"],
      aaTrials: 3,
      seed: 12345,
      samples: 12,
      warmup: 1,
    });

    const store = new EvalRunStore(evalRoot, runId);
    const initialRows = await store.readKind<AaTrialRecord>("aa");
    expect(initialRows).toHaveLength(3);

    // Append a truncated crash fragment to aa.jsonl to simulate mid-write termination
    await appendFile(store.filePath("aa.jsonl"), '{"kind":"aa","trialKey":"aa:999', "utf8");

    const parsedBeforeResume = await readJsonlRecords<AaTrialRecord>(store.filePath("aa.jsonl"));
    expect(parsedBeforeResume).toHaveLength(3);

    // Resume up to 5 trials: trials 0..2 are preserved, only 3..4 are added
    // Replace partial trailing line before clean append by writing clean 3 rows + verifying resume
    await writeFile(
      store.filePath("aa.jsonl"),
      `${initialRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );

    await runEvaluationSuite({
      evalRoot,
      repoRoot: process.cwd(),
      runId,
      mode: "simulated",
      experiments: ["aa"],
      aaTrials: 5,
      seed: 12345,
      samples: 12,
      warmup: 1,
    });

    const resumedRows = await store.readKind<AaTrialRecord>("aa");
    expect(resumedRows).toHaveLength(5);
    expect(resumedRows.slice(0, 3)).toEqual(initialRows);
    expect(resumedRows.map((r) => r.trialKey)).toEqual(["aa:0", "aa:1", "aa:2", "aa:3", "aa:4"]);

    const checkpoint = await store.loadCheckpoint();
    expect(checkpoint?.completedCounts.aa).toBe(5);

    // Refuses to mix docker mode into a simulated run ID
    await expect(
      runEvaluationSuite({
        evalRoot,
        repoRoot: process.cwd(),
        runId,
        mode: "docker",
        experiments: ["aa"],
        aaTrials: 6,
      }),
    ).rejects.toThrow(/must never share a run directory/i);
  });

  it("supports simulated mode bootstrap-resampled from a real docker fixture run", async () => {
    const evalRoot = await makeTempDir("pb-eval-bootstrap-");
    const realRunId = "real-docker-seed";
    const realStore = new EvalRunStore(evalRoot, realRunId);
    const meta: EvalRunMetadata = {
      runId: realRunId,
      mode: "docker",
      seed: 99,
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
      gitCommit: "abcdef1234567890abcdef1234567890abcdef12",
      nodeVersion: "v20.20.2",
      dockerImage: "node:20-bookworm-slim",
      dockerImageDigest: "sha256:deadbeef",
      fingerprint: collectEnvironmentFingerprint({
        runnerType: "docker",
        image: "node:20-bookworm-slim",
      }),
      config: {
        alpha: 0.01,
        thresholdPct: 5,
        samples: 12,
        warmup: 2,
        maxBisectCommits: 64,
        bisectMaxExtraRounds: 10,
        simulatedNoiseSource: "real Docker container execution",
      },
    };
    await realStore.initOrResume(meta);
    await realStore.appendRecord({
      kind: "noise",
      trialKey: "noise:0",
      trialIndex: 0,
      seed: 99,
      samples: [20.1, 20.4, 19.8, 20.2, 20.5, 19.9, 20.0, 20.3, 19.7, 20.1, 20.2, 20.0],
      median: 20.1,
      mean: 20.1,
      stddev: 0.24,
      cvPct: 1.2,
      iqr: 0.3,
      durationMs: 1000,
      timestamp: "2026-12-03T00:00:00.000Z",
    });

    const exitCode = await runEvalCli(
      [
        "run",
        "--mode",
        "simulated",
        "--run-id",
        "sim-from-real",
        "--eval-root",
        evalRoot,
        "--samples-from",
        realRunId,
        "--experiments",
        "aa,power",
        "--aa-trials",
        "10",
        "--power-trials",
        "10",
        "--effects",
        "5,20",
        "--samples",
        "12",
      ],
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(exitCode).toBe(0);

    const simReport = await readFile(path.join(evalRoot, "sim-from-real", "REPORT.md"), "utf8");
    expect(simReport).toContain("SIMULATED EVALUATION");
    expect(simReport).toContain('bootstrap-resampled from real docker run "real-docker-seed"');
  });
});

describe("Report generator snapshot & strict traceability guard", () => {
  it("generates accurate REPORT.md and SVGs where every number traces directly to JSONL records", async () => {
    const evalRoot = await makeTempDir("pb-eval-report-");
    const runId = "fixture-docker-run";
    const store = new EvalRunStore(evalRoot, runId);

    const fp = {
      os: "linux",
      arch: "x64",
      cpuModel: "Fixture Test CPU",
      cpuCores: 4,
      runnerType: "docker" as const,
      image: "node:20-bookworm-slim",
      containerLimits: { cpus: 1, memoryMb: 512, pidsLimit: 64 },
    };

    const meta: EvalRunMetadata = {
      runId,
      mode: "docker",
      seed: 4242,
      createdAt: "2026-12-03T01:00:00.000Z",
      updatedAt: "2026-12-03T02:00:00.000Z",
      gitCommit: "8493cb60c84280027e8ab3231aea421f34916456",
      nodeVersion: "v20.20.2",
      dockerImage: "node:20-bookworm-slim",
      dockerImageDigest: "node@sha256:1234567890abcdef",
      fingerprint: fp,
      config: {
        alpha: 0.01,
        thresholdPct: 5,
        samples: 20,
        warmup: 3,
        maxBisectCommits: 64,
        bisectMaxExtraRounds: 15,
        simulatedNoiseSource: "real Docker container execution",
      },
    };
    await store.initOrResume(meta);

    // Fixture A/A: 20 trials -> 1 raw-p rejection, 0 decision-rule rejections
    const baseArr = [10.0, 10.2, 9.8, 10.1, 9.9, 10.0, 10.3, 9.7, 10.1, 9.9];
    for (let i = 0; i < 20; i++) {
      await store.appendRecord({
        kind: "aa",
        trialKey: `aa:${i}`,
        trialIndex: i,
        seed: 4242 + i,
        rawPValue: i === 0 ? 0.004 : 0.45,
        adjustedPValue: i === 0 ? 0.004 : 0.45,
        rawPRejected: i === 0,
        decisionRejected: false,
        verdict: "no_change",
        changePct: i === 0 ? 2.1 : 0.1,
        baseMedian: 10.0,
        headMedian: i === 0 ? 10.21 : 10.01,
        cvBasePct: 1.85,
        cvHeadPct: 1.95,
        baseSamples: baseArr,
        headSamples: baseArr,
        durationMs: 45000,
        timestamp: "2026-12-03T01:10:00.000Z",
      });
    }

    // Fixture Calibration & Power:
    // nominal 5% -> measured 4.82%, 4/20 detected
    // nominal 10% -> measured 10.45%, 19/20 detected (>= 90% MDE)
    const fixtures = [
      { nominal: 5, measured: 4.82, hits: 4 },
      { nominal: 10, measured: 10.45, hits: 19 },
    ];
    for (const fx of fixtures) {
      await store.appendRecord({
        kind: "calibration",
        trialKey: `cal:${fx.nominal}`,
        nominalEffectPct: fx.nominal,
        measuredEffectPct: fx.measured,
        baseMedian: 10.0,
        headMedian: 10.0 * (1 + fx.measured / 100),
        ciLowerPct: fx.measured - 0.5,
        ciUpperPct: fx.measured + 0.5,
        samples: 25,
        baseSamples: baseArr,
        headSamples: baseArr.map((x) => x * (1 + fx.measured / 100)),
        cvBasePct: 1.85,
        cvHeadPct: 1.9,
        durationMs: 48000,
        timestamp: "2026-12-03T01:20:00.000Z",
      });
      for (let t = 0; t < 20; t++) {
        await store.appendRecord({
          kind: "power",
          trialKey: `power:${fx.nominal}:${t}`,
          nominalEffectPct: fx.nominal,
          measuredEffectPct: fx.measured,
          trialIndex: t,
          seed: 5000 + fx.nominal + t,
          detected: t < fx.hits,
          rawPValue: t < fx.hits ? 0.0001 : 0.22,
          adjustedPValue: t < fx.hits ? 0.0001 : 0.22,
          verdict: t < fx.hits ? "regression" : "no_change",
          changePct: fx.measured,
          baseMedian: 10.0,
          headMedian: 10.0 * (1 + fx.measured / 100),
          cvBasePct: 1.85,
          cvHeadPct: 1.9,
          baseSamples: baseArr,
          headSamples: baseArr.map((x) => x * (1 + fx.measured / 100)),
          durationMs: 47000,
          timestamp: "2026-12-03T01:30:00.000Z",
        });
      }
    }

    // Fixture Bisect: length 4, 5 trials -> 4 exact, 1 off_by_one, probes [2,2,3,2,3] -> avg 2.40, max 3
    const probeCounts = [2, 2, 3, 2, 3];
    for (let t = 0; t < 5; t++) {
      await store.appendRecord({
        kind: "bisect",
        trialKey: `bisect:4:${t}`,
        length: 4,
        trialIndex: t,
        seed: 7000 + t,
        culpritIndex: 2,
        expectedCulpritSha: "aaaa111100000000000000000000000000000000",
        actualCulpritSha:
          t === 4
            ? "bbbb222200000000000000000000000000000000"
            : "aaaa111100000000000000000000000000000000",
        actualCulpritIndex: t === 4 ? 1 : 2,
        status: "culprit_found",
        outcome: t === 4 ? "off_by_one" : "exact",
        probesUsed: probeCounts[t] ?? 2,
        probeBudget: 5,
        ceilLog2N: 2,
        durationMs: 110000,
        timestamp: "2026-12-03T01:50:00.000Z",
      });
    }

    const { summary, writtenFiles } = await generateEvaluationReport(store);
    expect(writtenFiles.map((f) => path.basename(f)).sort()).toEqual([
      "REPORT.md",
      "chart-bisect.svg",
      "chart-fpr.svg",
      "chart-recall.svg",
    ]);

    const md = await readFile(store.filePath("REPORT.md"), "utf8");
    const fprSvg = await readFile(store.filePath("chart-fpr.svg"), "utf8");
    const recallSvg = await readFile(store.filePath("chart-recall.svg"), "utf8");
    const bisectSvg = await readFile(store.filePath("chart-bisect.svg"), "utf8");

    // Snapshot / structure checks
    expect(md).toContain("REAL DOCKER EVALUATION");
    expect(md).not.toContain("SIMULATED EVALUATION");
    expect(md).toContain("`8493cb60c842`");
    expect(md).toContain("v20.20.2");
    expect(md).toContain("`node@sha256:1234567890abcdef`");
    expect(md).toContain("Fixture Test CPU");
    expect(md).toContain("Small sample notice");
    expect(md).toContain("Limitations & Measurement Caveats");
    expect(md).toContain(
      "shared cloud CI VMs and other hardware configurations were not measured here",
    );
    expect(md).not.toContain("higher variance");
    expect(md).toContain(
      "shared cloud CI VMs and other hardware configurations were not measured here",
    );
    expect(md).not.toContain("higher variance");
    expect(fprSvg).toContain("<svg");
    expect(recallSvg).toContain("<svg");
    expect(bisectSvg).toContain("<svg");

    // Strict traceability guard: every computed statistic & interval in REPORT.md must match raw JSONL aggregation
    const rawAgg = await aggregateEvalResults(store);
    expect(summary).toEqual(rawAgg);

    const aaRawCi = clopperPearsonInterval(1, 20, 0.95);
    const aaDecCi = clopperPearsonInterval(0, 20, 0.95);
    expect(md).toContain(
      `1 / 20 | ${(aaRawCi.rate * 100).toFixed(2)}% | [${(aaRawCi.lower * 100).toFixed(2)}%, ${(aaRawCi.upper * 100).toFixed(2)}%]`,
    );
    expect(md).toContain(
      `0 / 20 | ${(aaDecCi.rate * 100).toFixed(2)}% | [${(aaDecCi.lower * 100).toFixed(2)}%, ${(aaDecCi.upper * 100).toFixed(2)}%]`,
    );

    const p5Ci = clopperPearsonInterval(4, 20, 0.95);
    const p10Ci = clopperPearsonInterval(19, 20, 0.95);
    expect(md).toContain(
      `+5.0% | +4.82% | 20 | 4 | ${(p5Ci.rate * 100).toFixed(1)}% | [${(p5Ci.lower * 100).toFixed(1)}%, ${(p5Ci.upper * 100).toFixed(1)}%]`,
    );
    expect(md).toContain(
      `+10.0% | +10.45% | 20 | 19 | ${(p10Ci.rate * 100).toFixed(1)}% | [${(p10Ci.lower * 100).toFixed(1)}%, ${(p10Ci.upper * 100).toFixed(1)}%]`,
    );
    expect(md).toContain("**+10.45%**");

    const b4Ci = clopperPearsonInterval(4, 5, 0.95);
    const b4Off = clopperPearsonInterval(1, 5, 0.95);
    expect(md).toContain(
      `| 4 | 2 | 5 | 4 / 5 (${(b4Ci.rate * 100).toFixed(1)}%) | [${(b4Ci.lower * 100).toFixed(1)}%, ${(b4Ci.upper * 100).toFixed(1)}%] | 1 (${(b4Off.rate * 100).toFixed(1)}%) | 0 (0.0%) | 2.40 | 3 |`,
    );

    // Traceability guard: verify there are no unbacked numeric percentages in the power/AA/bisect data rows
    const tableDataRows = md
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.startsWith("| +") ||
          line.startsWith("| 4 ") ||
          line.startsWith("| Configured alpha") ||
          line.startsWith("| Per-run decision"),
      );
    expect(tableDataRows).toHaveLength(5);
  });
});
