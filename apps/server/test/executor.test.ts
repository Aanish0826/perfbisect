import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { EnvironmentMismatchError } from "@perfbisect/shared";
import { afterEach, describe, expect, it } from "vitest";
import { GitService } from "../src/git/git-service.js";
import {
  PartialExecutionError,
  executeInterleavedComparison,
} from "../src/pipeline/interleaved-executor.js";
import {
  DEFAULT_DOCKER_LIMITS,
  DockerRunner,
  buildDockerRunArgs,
  resolveDockerUser,
} from "../src/runner/docker-runner.js";
import { FakeRunner } from "../src/runner/fake-runner.js";
import { LocalRunner } from "../src/runner/local-runner.js";
import { UnsafeLocalRunnerDisabledError } from "../src/runner/types.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createTestRepo(
  baseConfigYaml: string,
  headConfigYaml?: string,
): Promise<{ repoDir: string; baseSha: string; headSha: string }> {
  const repoDir = await makeTempDir("pb-exec-repo-");
  await git(repoDir, "init", "-b", "main");
  await git(repoDir, "config", "user.email", "test@perfbisect.local");
  await git(repoDir, "config", "user.name", "PerfBisect Test");
  await writeFile(path.join(repoDir, "perfbisect.yml"), baseConfigYaml, "utf8");
  await writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-m", "base");
  const baseSha = await git(repoDir, "rev-parse", "HEAD");

  await writeFile(path.join(repoDir, "app.js"), "export const v = 2;\n", "utf8");
  if (headConfigYaml !== undefined) {
    await writeFile(path.join(repoDir, "perfbisect.yml"), headConfigYaml, "utf8");
  }
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-m", "head");
  const headSha = await git(repoDir, "rev-parse", "HEAD");

  return { repoDir, baseSha, headSha };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("executeInterleavedComparison", () => {
  it("runs alternating interleaved rounds, discards warmup, and collects N samples", async () => {
    const { repoDir, baseSha, headSha } = await createTestRepo(
      "run: node bench.js\nsamples: 12\nwarmup: 3\n",
    );
    const wtRoot = await makeTempDir("pb-exec-wt-");
    const gitService = new GitService({ worktreeRoot: wtRoot });
    const runner = new FakeRunner({
      multipliersByCommit: { [baseSha]: 1.0, [headSha]: 1.2 },
    });

    const result = await executeInterleavedComparison({
      repoDir,
      baseSha,
      headSha,
      gitService,
      runner,
    });

    expect(result.warmupDiscarded).toBe(3);
    expect(result.roundsExecuted).toBe(15);
    expect(result.failedRounds).toBe(0);
    expect(result.benchmarks).toHaveLength(1);
    expect(result.benchmarks[0]?.baseSamples).toHaveLength(12);
    expect(result.benchmarks[0]?.headSamples).toHaveLength(12);

    // Verify call order: prepare(base), prepare(head), alternating run(base)/run(head) x15, cleanups
    const runCalls = runner.calls.filter((c) => c.action === "run");
    expect(runCalls).toHaveLength(30);
    for (let r = 0; r < 15; r++) {
      expect(runCalls[r * 2]).toEqual({ action: "run", commitSha: baseSha, roundIndex: r });
      expect(runCalls[r * 2 + 1]).toEqual({ action: "run", commitSha: headSha, roundIndex: r });
    }

    const worktreeList = await git(repoDir, "worktree", "list", "--porcelain");
    expect(worktreeList.match(/^worktree /gm)).toHaveLength(1);
  });

  it("ignores perfbisect.yml changes in the PR head commit", async () => {
    const { repoDir, baseSha, headSha } = await createTestRepo(
      "run: node safe.js\nsamples: 10\nwarmup: 1\nthreshold_pct: 5\n",
      "run: echo malicious\nsamples: 50\nwarmup: 0\nthreshold_pct: 999\n",
    );
    const gitService = new GitService();
    const runner = new FakeRunner();

    const result = await executeInterleavedComparison({
      repoDir,
      baseSha,
      headSha,
      gitService,
      runner,
    });

    expect(result.config.run).toBe("node safe.js");
    expect(result.config.samples).toBe(10);
    expect(result.config.threshold_pct).toBe(5);
    expect(result.benchmarks[0]?.baseSamples).toHaveLength(10);
  });

  it("handles paired partial failures up to maxFailedRounds and aborts beyond it with full cleanup", async () => {
    const { repoDir, baseSha, headSha } = await createTestRepo(
      "run: node bench.js\nsamples: 12\nwarmup: 2\n",
    );
    const gitService = new GitService();

    // 1 failure in measurement round 4 allowed when maxFailedRounds = 1
    const tolerantRunner = new FakeRunner({
      failRounds: [{ commitSha: headSha, roundIndex: 4 }],
    });
    const ok = await executeInterleavedComparison({
      repoDir,
      baseSha,
      headSha,
      gitService,
      runner: tolerantRunner,
      options: { maxFailedRounds: 1 },
    });
    expect(ok.failedRounds).toBe(1);
    expect(ok.benchmarks[0]?.baseSamples).toHaveLength(11);
    expect(ok.benchmarks[0]?.headSamples).toHaveLength(11);

    // Exceeding maxFailedRounds (0) aborts and cleans up both runners & worktrees
    const strictRunner = new FakeRunner({
      failRounds: [{ commitSha: headSha, roundIndex: 4 }],
    });
    await expect(
      executeInterleavedComparison({
        repoDir,
        baseSha,
        headSha,
        gitService,
        runner: strictRunner,
        options: { maxFailedRounds: 0 },
      }),
    ).rejects.toThrowError(PartialExecutionError);

    const cleanupCalls = strictRunner.calls.filter((c) => c.action === "cleanup");
    expect(cleanupCalls).toHaveLength(2);
    const worktreeList = await git(repoDir, "worktree", "list", "--porcelain");
    expect(worktreeList.match(/^worktree /gm)).toHaveLength(1);
  });

  it("refuses to compare incompatible environment fingerprints and still cleans up", async () => {
    const { repoDir, baseSha, headSha } = await createTestRepo("run: node bench.js\nsamples: 10\n");
    const gitService = new GitService();
    const runner = new FakeRunner({
      fingerprintOverrides: {
        [headSha]: { cpuModel: "Different CPU Model" },
      },
    });

    await expect(
      executeInterleavedComparison({
        repoDir,
        baseSha,
        headSha,
        gitService,
        runner,
      }),
    ).rejects.toThrowError(EnvironmentMismatchError);

    expect(runner.calls.filter((c) => c.action === "cleanup")).toHaveLength(2);
    const worktreeList = await git(repoDir, "worktree", "list", "--porcelain");
    expect(worktreeList.match(/^worktree /gm)).toHaveLength(1);
  });
});

describe("DockerRunner security argument builder", () => {
  it("enforces all container isolation flags on run step and never mounts docker.sock", () => {
    const args = buildDockerRunArgs({
      step: "run",
      containerName: "perfbisect-r0-test",
      image: "node:20-bookworm-slim",
      command: "node bench.js",
      workspaceHostPath: "/tmp/wt",
      outHostDir: "/tmp/out",
      limits: DEFAULT_DOCKER_LIMITS,
    });

    const joined = args.join(" ");
    expect(joined).toContain("--network none");
    expect(args).toContain("--read-only");
    expect(joined).toContain("--cap-drop ALL");
    expect(joined).toContain("--security-opt no-new-privileges");
    expect(joined).toContain(`--pids-limit ${DEFAULT_DOCKER_LIMITS.pidsLimit}`);
    expect(joined).toContain(`--memory ${DEFAULT_DOCKER_LIMITS.memoryMb}m`);
    expect(joined).toContain(`--cpus ${DEFAULT_DOCKER_LIMITS.cpus}`);
    expect(joined).toContain("--user 65534:65534");
    expect(joined).toContain("--tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m");
    expect(args).toContain("/tmp/wt:/workspace:ro");
    expect(args).toContain("/tmp/out:/perfbisect-out:rw");
    expect(args).toContain("PERFBISECT_OUT=/perfbisect-out/result.json");
    expect(joined).not.toContain("docker.sock");
    expect(joined).not.toContain("GITHUB_");
    expect(joined).not.toContain("ADMIN_TOKEN");
  });

  it("allows network on setup step while preserving read-only rootfs and dropped caps", () => {
    const args = buildDockerRunArgs({
      step: "setup",
      containerName: "perfbisect-setup-test",
      image: "node:20-bookworm-slim",
      command: "npm ci",
      workspaceHostPath: "/tmp/prep",
      limits: DEFAULT_DOCKER_LIMITS,
    });

    const joined = args.join(" ");
    expect(joined).not.toContain("--network none");
    expect(args).toContain("--read-only");
    expect(joined).toContain("--cap-drop ALL");
    expect(joined).toContain("--security-opt no-new-privileges");
    expect(joined).toContain(`--user ${resolveDockerUser("setup")}`);
    expect(joined).not.toContain("docker.sock");
  });

  it("uses host uid:gid for setup on Linux and always uses 65534:65534 for run", () => {
    expect(resolveDockerUser("setup", "linux", { uid: 1001, gid: 127 })).toBe("1001:127");
    expect(resolveDockerUser("run", "linux", { uid: 1001, gid: 127 })).toBe("65534:65534");
    expect(resolveDockerUser("setup", "win32", { uid: 1001, gid: 127 })).toBe("65534:65534");
    expect(resolveDockerUser("setup", "darwin", { uid: 1001, gid: 127 })).toBe("65534:65534");

    const linuxSetupArgs = buildDockerRunArgs({
      step: "setup",
      containerName: "pb-linux-setup",
      image: "node:20-bookworm-slim",
      command: "npm ci",
      workspaceHostPath: "/tmp/prep",
      limits: DEFAULT_DOCKER_LIMITS,
      user: resolveDockerUser("setup", "linux", { uid: 1001, gid: 127 }),
    });
    expect(linuxSetupArgs.join(" ")).toContain("--user 1001:127");

    const linuxRunArgs = buildDockerRunArgs({
      step: "run",
      containerName: "pb-linux-run",
      image: "node:20-bookworm-slim",
      command: "node b.js",
      workspaceHostPath: "/tmp/prep",
      outHostDir: "/tmp/out",
      limits: DEFAULT_DOCKER_LIMITS,
      user: resolveDockerUser("run", "linux", { uid: 1001, gid: 127 }),
    });
    expect(linuxRunArgs.join(" ")).toContain("--user 65534:65534");
  });

  it("preserves Windows drive letters, backslashes, and spaces in -v mount arguments", () => {
    const winWorkspace = "D:\\FS project\\perfbisect-demo\\.perfbisect-prep\\workspace";
    const winOutDir = "C:\\Users\\Demo User\\AppData\\Local\\Temp\\pb out";

    const args = buildDockerRunArgs({
      step: "run",
      containerName: "pb-win-spaces",
      image: "node:20-bookworm-slim",
      command: "node bench.mjs",
      workspaceHostPath: winWorkspace,
      outHostDir: winOutDir,
      limits: DEFAULT_DOCKER_LIMITS,
    });

    expect(args).toContain(`${winWorkspace}:/workspace:ro`);
    expect(args).toContain(`${winOutDir}:/perfbisect-out:rw`);
  });

  it("logs docker run args, mounted host path, and directory listing when debug is enabled", async () => {
    const wt = await makeTempDir("pb debug dir-");
    await writeFile(path.join(wt, "bench.mjs"), "console.log(1);\n", "utf8");
    await writeFile(path.join(wt, "perfbisect.yml"), "run: node bench.mjs\n", "utf8");

    const debugEntries: Array<{
      step: "setup" | "run";
      dockerBin: string;
      args: readonly string[];
      workspaceHostPath: string;
      workspaceEntries: readonly string[];
    }> = [];

    const runner = new DockerRunner({
      dockerBin: "__nonexistent_docker_bin__",
      debug: true,
      debugLog: (entry) => {
        debugEntries.push(entry);
      },
    });

    const prepared = await runner.prepare({
      commitSha: "abcdef0123456789abcdef0123456789abcdef01",
      worktreePath: wt,
      config: {
        run: "node bench.mjs",
        samples: 10,
        warmup: 0,
        threshold_pct: 5,
        alpha: 0.01,
        image: "node:20-bookworm-slim",
        fail_on_regression: false,
      },
      runId: "debug-log-test",
    });

    try {
      await expect(runner.run(prepared, { roundIndex: 0 })).rejects.toThrow();
      expect(debugEntries).toHaveLength(1);
      expect(debugEntries[0]?.step).toBe("run");
      expect(debugEntries[0]?.workspaceHostPath).toBe(prepared.workspaceHostPath);
      expect(debugEntries[0]?.workspaceEntries).toEqual(["bench.mjs", "perfbisect.yml"]);
      expect(debugEntries[0]?.args).toContain(`${prepared.workspaceHostPath}:/workspace:ro`);
    } finally {
      await runner.cleanup(prepared);
    }
  });
});

describe("LocalRunner safety guard", () => {
  it("refuses instantiation unless explicitly enabled", () => {
    const prev = process.env["PERFBISECT_UNSAFE_LOCAL"];
    delete process.env["PERFBISECT_UNSAFE_LOCAL"];
    try {
      expect(() => new LocalRunner()).toThrowError(UnsafeLocalRunnerDisabledError);
    } finally {
      if (prev !== undefined) process.env["PERFBISECT_UNSAFE_LOCAL"] = prev;
    }
  });

  it("runs a benchmark when unsafeAllowLocal is true and cleans up its workspace", async () => {
    const wt = await makeTempDir("pb-local-wt-");
    await writeFile(
      path.join(wt, "bench.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(process.env.PERFBISECT_OUT, JSON.stringify([{ name: "noop", unit: "ms", value: 12.5, direction: "lower_is_better" }]));`,
      "utf8",
    );

    const runner = new LocalRunner({ unsafeAllowLocal: true });
    const env = await runner.prepare({
      commitSha: "abcdef1",
      worktreePath: wt,
      config: {
        run: "node bench.mjs",
        samples: 10,
        warmup: 0,
        threshold_pct: 5,
        alpha: 0.01,
        image: "node:20-bookworm-slim",
        fail_on_regression: false,
      },
      runId: "local-test",
    });

    try {
      const res = await runner.run(env, { roundIndex: 0 });
      expect(res.samples[0]?.value).toBe(12.5);
    } finally {
      await runner.cleanup(env);
    }
  });
});
