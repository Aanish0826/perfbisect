import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { CliUsageError, parseCliArgs, runCli } from "../src/cli.js";
import { FakeRunner } from "../src/runner/fake-runner.js";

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

async function createCliRepo(): Promise<{ repoDir: string; baseSha: string; headSha: string }> {
  const repoDir = await makeTempDir("pb-cli-repo-");
  await git(repoDir, "init", "-b", "main");
  await git(repoDir, "config", "user.email", "test@perfbisect.local");
  await git(repoDir, "config", "user.name", "PerfBisect Test");
  await writeFile(
    path.join(repoDir, "perfbisect.yml"),
    "run: node bench.js\nsamples: 12\nwarmup: 2\nthreshold_pct: 5\nalpha: 0.01\n",
    "utf8",
  );
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-m", "base commit");
  const baseSha = await git(repoDir, "rev-parse", "HEAD");

  await writeFile(path.join(repoDir, "feature.txt"), "change", "utf8");
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-m", "head commit");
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

describe("CLI argument parsing", () => {
  it("parses valid compare arguments and runner flags", () => {
    expect(parseCliArgs(["compare", "./repo", "HEAD~1", "HEAD"])).toEqual({
      command: "compare",
      repoPath: "./repo",
      baseSha: "HEAD~1",
      headSha: "HEAD",
      runner: "docker",
    });

    expect(parseCliArgs(["compare", "./repo", "abc", "def", "--runner", "fake"])).toEqual({
      command: "compare",
      repoPath: "./repo",
      baseSha: "abc",
      headSha: "def",
      runner: "fake",
    });

    expect(parseCliArgs(["compare", "./repo", "abc", "def", "--runner=local"])).toEqual({
      command: "compare",
      repoPath: "./repo",
      baseSha: "abc",
      headSha: "def",
      runner: "local",
    });
  });

  it("rejects invalid commands, flags, or missing arguments", () => {
    expect(() => parseCliArgs(["unknown"])).toThrowError(CliUsageError);
    expect(() => parseCliArgs(["compare", "./repo", "abc"])).toThrowError(CliUsageError);
    expect(() => parseCliArgs(["compare", "./repo", "abc", "def", "--runner", "bad"])).toThrowError(
      CliUsageError,
    );
  });
});

describe("perfbisect compare CLI", () => {
  it("exits 1 and prints regression verdict on an injected slowdown", async () => {
    const { repoDir, baseSha, headSha } = await createCliRepo();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli(["compare", repoDir, baseSha, headSha, "--runner", "fake"], {
      env: {},
      runnerFactory: () =>
        new FakeRunner({
          multipliersByCommit: { [baseSha]: 1.0, [headSha]: 1.2 },
        }),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    expect(err).toEqual([]);
    expect(code).toBe(1);
    const rendered = out.join("\n");
    expect(rendered).toContain("parse_json");
    expect(rendered).toContain("regression");
    expect(rendered).toContain("Overall Verdict: REGRESSION");
  });

  it("exits 0 and prints no_change on an A/A comparison", async () => {
    const { repoDir, baseSha, headSha } = await createCliRepo();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli(["compare", repoDir, baseSha, headSha, "--runner", "fake"], {
      env: {},
      runnerFactory: () =>
        new FakeRunner({
          multipliersByCommit: { [baseSha]: 1.0, [headSha]: 1.0 },
        }),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    expect(err).toEqual([]);
    expect(code).toBe(0);
    const rendered = out.join("\n");
    expect(rendered).toContain("no_change");
    expect(rendered).toContain("Overall Verdict: NO_CHANGE");
  });

  it("exits 2 on CLI usage errors", async () => {
    const err: string[] = [];
    const code = await runCli(["compare", "./only-one-arg"], {
      env: {},
      stderr: (line) => err.push(line),
    });
    expect(code).toBe(2);
    expect(err[0]).toContain("Usage:");
  });
});
