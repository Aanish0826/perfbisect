import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseBenchmarkOutput, parsePerfBisectConfig } from "@perfbisect/shared";
import { afterEach, describe, expect, it } from "vitest";
import { GitService } from "../src/git/git-service.js";
import { runBisectPipeline } from "../src/pipeline/bisect-pipeline.js";
import { runComparePipeline } from "../src/pipeline/compare-pipeline.js";
import { FakeRunner } from "../src/runner/fake-runner.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const makeDemoScript = path.join(repoRoot, "scripts", "make-demo-repo.mjs");
const demoBenchDir = path.join(repoRoot, "examples", "demo-bench");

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

describe("reproducible demo repo", () => {
  it("validates examples/demo-bench/perfbisect.yml and bench.mjs output schema", async () => {
    const rawConfig = await readFile(path.join(demoBenchDir, "perfbisect.yml"), "utf8");
    const config = parsePerfBisectConfig(rawConfig);
    expect(config.run).toBe("node bench.mjs");
    expect(config.samples).toBe(20);

    const outDir = await makeTempDir("pb-demo-bench-out-");
    const outFile = path.join(outDir, "result.json");
    await execFileAsync(process.execPath, [path.join(demoBenchDir, "bench.mjs")], {
      cwd: demoBenchDir,
      env: { ...process.env, PERFBISECT_OUT: outFile },
    });

    const rawOut = await readFile(outFile, "utf8");
    const records = parseBenchmarkOutput(rawOut);
    expect(records).toHaveLength(1);
    expect(records[0]?.name).toBe("sort_seeded_array");
    expect(records[0]?.unit).toBe("ms");
    expect(records[0]?.direction).toBe("lower_is_better");
  });

  it("generates C1..C3 via make-demo-repo.mjs and completes compare pipeline with FakeRunner", async () => {
    const targetParent = await makeTempDir("pb-demo-target-");
    const targetRepo = path.join(targetParent, "demo");

    const { stdout } = await execFileAsync(process.execPath, [makeDemoScript, targetRepo], {
      cwd: repoRoot,
    });

    const c1Match = /C1 \(baseline\):\s+([0-9a-f]{40})/i.exec(stdout);
    const c2Match = /C2 \(harmless refactor\):\s+([0-9a-f]{40})/i.exec(stdout);
    const c3Match = /C3 \(~30% slowdown\):\s+([0-9a-f]{40})/i.exec(stdout);

    const c1 = c1Match?.[1];
    const c2 = c2Match?.[1];
    const c3 = c3Match?.[1];
    expect(c1).toBeDefined();
    expect(c2).toBeDefined();
    expect(c3).toBeDefined();
    if (!c1 || !c2 || !c3) return;

    const gitService = new GitService();
    const history = await gitService.linearizeFirstParent(targetRepo, c1, c3);
    expect(history).toEqual([c2, c3]);

    // Verify bench.mjs and perfbisect.yml exist at the root of C1, C2, and C3.
    for (const sha of [c1, c2, c3]) {
      const { stdout: treeFiles } = await execFileAsync("git", [
        "-C",
        targetRepo,
        "ls-tree",
        "--name-only",
        sha,
      ]);
      const entries = treeFiles
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      expect(entries).toContain("bench.mjs");
      expect(entries).toContain("perfbisect.yml");
      expect(entries).toContain("src");
    }

    // Run compare pipeline on C1 -> C2 and C1 -> C3 using FakeRunner
    const fakeRunner = new FakeRunner({
      benchmarks: [
        {
          name: "sort_seeded_array",
          unit: "ms",
          baseMedian: 20,
          direction: "lower_is_better",
          noiseStd: 0.4,
        },
      ],
      multipliersByCommit: {
        [c1]: 1.0,
        [c2]: 1.0,
        [c3]: 1.3,
      },
    });

    const res12 = await runComparePipeline({
      repoPath: targetRepo,
      baseSha: c1,
      headSha: c2,
      gitService,
      runner: fakeRunner,
    });
    expect(res12.execution.benchmarks[0]?.baseSamples).toHaveLength(20);
    expect(res12.report.overallVerdict).toBe("no_change");

    const res13 = await runComparePipeline({
      repoPath: targetRepo,
      baseSha: c1,
      headSha: c3,
      gitService,
      runner: fakeRunner,
    });
    expect(res13.execution.benchmarks[0]?.headSamples).toHaveLength(20);
    expect(res13.report.overallVerdict).toBe("regression");

    // Verify pr-multi branch has 8 commits from C1 with culprit at the 5th commit
    const culpritMatch = /pr-multi culprit \(5\/8\):\s+([0-9a-f]{40})/i.exec(stdout);
    const headMatch = /pr-multi head \(8\/8\):\s+([0-9a-f]{40})/i.exec(stdout);
    const multiCulprit = culpritMatch?.[1];
    const multiHead = headMatch?.[1];
    expect(multiCulprit).toBeDefined();
    expect(multiHead).toBeDefined();
    if (!multiCulprit || !multiHead) return;

    const multiCommits = await gitService.linearizeFirstParent(targetRepo, c1, multiHead);
    expect(multiCommits).toHaveLength(8);
    expect(multiCommits[4]).toBe(multiCulprit);

    const multiRunner = new FakeRunner({
      benchmarks: [
        {
          name: "sort_seeded_array",
          unit: "ms",
          baseMedian: 20,
          direction: "lower_is_better",
          noiseStd: 0.4,
        },
      ],
      multipliersByCommit: Object.fromEntries<number>([
        [c1, 1.0],
        ...multiCommits.map((sha, idx): readonly [string, number] => [sha, idx >= 4 ? 1.3 : 1.0]),
      ]),
    });

    const bisectRes = await runBisectPipeline({
      repoPath: targetRepo,
      goodSha: c1,
      badSha: multiHead,
      gitService,
      runner: multiRunner,
      maxExtraRounds: 0,
    });
    expect(bisectRes.status).toBe("culprit_found");
    expect(bisectRes.culprit?.sha).toBe(multiCulprit);
  }, 25_000);
});
