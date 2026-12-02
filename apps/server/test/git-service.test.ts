import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "pino";
import { GitCommandError, GitService, GitValidationError } from "../src/git/git-service.js";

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

async function initRepoWithCommit(
  dir: string,
  files: Readonly<Record<string, string>>,
  message: string,
): Promise<string> {
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "test@perfbisect.local");
  await git(dir, "config", "user.name", "PerfBisect Test");
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content, "utf8");
  }
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", message);
  return await git(dir, "rev-parse", "HEAD");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("GitService", () => {
  it("clones a bare mirror and fetches fork PR heads via refs/pull/<n>/head", async () => {
    const workRepo = await makeTempDir("pb-work-");
    const bareRemote = await makeTempDir("pb-remote-");
    const mirrorDir = path.join(await makeTempDir("pb-mirror-"), "repo.git");

    const baseSha = await initRepoWithCommit(
      workRepo,
      { "perfbisect.yml": "run: echo base\n" },
      "base",
    );
    await git(workRepo, "checkout", "-b", "fork-pr");
    await writeFile(path.join(workRepo, "feature.txt"), "fork change", "utf8");
    await git(workRepo, "add", ".");
    await git(workRepo, "commit", "-m", "fork pr commit");
    const prSha = await git(workRepo, "rev-parse", "HEAD");

    await git(bareRemote, "init", "--bare");
    await git(
      bareRemote,
      "fetch",
      workRepo,
      "refs/heads/main:refs/heads/main",
      "refs/heads/fork-pr:refs/pull/42/head",
    );

    const service = new GitService();
    await service.cloneOrFetch({
      repoUrl: bareRemote,
      mirrorDir,
      pullNumber: 42,
    });

    const resolvedBase = await service.resolveRef(mirrorDir, "refs/heads/main");
    const resolvedPr = await service.resolveRef(mirrorDir, "refs/remotes/origin/pr/42");
    expect(resolvedBase).toBe(baseSha);
    expect(resolvedPr).toBe(prSha);
  });

  it("reads perfbisect.yml from the specified base commit regardless of PR changes", async () => {
    const repo = await makeTempDir("pb-cfg-");
    const baseSha = await initRepoWithCommit(
      repo,
      { "perfbisect.yml": "run: node bench.js\nsamples: 20\n" },
      "base",
    );

    await writeFile(path.join(repo, "perfbisect.yml"), "run: echo pwned\nsamples: 999\n", "utf8");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "pr changes config");
    const headSha = await git(repo, "rev-parse", "HEAD");

    const service = new GitService();
    const baseYaml = await service.readFileAtCommit(repo, baseSha, "perfbisect.yml");
    const headYaml = await service.readFileAtCommit(repo, headSha, "perfbisect.yml");

    expect(baseYaml).toContain("node bench.js");
    expect(headYaml).toContain("echo pwned");
  });

  it("linearizes history along --first-parent in chronological order", async () => {
    const repo = await makeTempDir("pb-hist-");
    const c0 = await initRepoWithCommit(repo, { "a.txt": "0" }, "c0");

    // Side branch with two commits merged with --no-ff
    await git(repo, "checkout", "-b", "side");
    await writeFile(path.join(repo, "side.txt"), "1", "utf8");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "side-1");

    await git(repo, "checkout", "main");
    await writeFile(path.join(repo, "a.txt"), "1", "utf8");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "c1");
    const c1 = await git(repo, "rev-parse", "HEAD");

    await git(repo, "merge", "--no-ff", "side", "-m", "merge-side");
    const c2 = await git(repo, "rev-parse", "HEAD");

    const service = new GitService();
    const range = await service.linearizeFirstParent(repo, c0, c2);
    expect(range).toEqual([c1, c2]);
  });

  it("cleans up detached worktrees even when the callback throws", async () => {
    const repo = await makeTempDir("pb-wt-repo-");
    const wtRoot = await makeTempDir("pb-wt-root-");
    const sha = await initRepoWithCommit(repo, { "hello.txt": "world" }, "init");

    const service = new GitService({ worktreeRoot: wtRoot });
    let capturedPath = "";

    await expect(
      service.withWorktree(repo, sha, async (wtPath) => {
        capturedPath = wtPath;
        const content = await readFile(path.join(wtPath, "hello.txt"), "utf8");
        expect(content).toBe("world");
        throw new Error("simulated failure");
      }),
    ).rejects.toThrow("simulated failure");

    await expect(access(capturedPath)).rejects.toThrow();
    const worktreeList = await git(repo, "worktree", "list", "--porcelain");
    expect(worktreeList).not.toContain(capturedPath);
  });

  it("rejects flag/protocol injection and redacts secret tokens from errors and logs", async () => {
    const service = new GitService();

    await expect(
      service.cloneOrFetch({
        repoUrl: "--upload-pack=evil",
        mirrorDir: path.join(os.tmpdir(), "unused"),
      }),
    ).rejects.toThrowError(GitValidationError);

    await expect(
      service.cloneOrFetch({
        repoUrl: "ext::sh -c id",
        mirrorDir: path.join(os.tmpdir(), "unused"),
      }),
    ).rejects.toThrowError(GitValidationError);

    await expect(
      service.readFileAtCommit(os.tmpdir(), "not-a-sha", "perfbisect.yml"),
    ).rejects.toThrowError(GitValidationError);
    await expect(
      service.readFileAtCommit(os.tmpdir(), "abcdef1", "../secret"),
    ).rejects.toThrowError(GitValidationError);

    const logEntries: unknown[] = [];
    const fakeLogger = {
      debug: (obj: unknown, msg: string) => {
        logEntries.push({ obj, msg });
      },
    } as unknown as Logger;

    const loggedService = new GitService({ logger: fakeLogger });
    const secretToken = "ghs_super_secret_token_987654321";
    const missingMirror = path.join(await makeTempDir("pb-err-"), "missing.git");

    await expect(
      loggedService.cloneOrFetch({
        repoUrl: `https://x-access-token:${secretToken}@127.0.0.1:1/nonexistent.git`,
        mirrorDir: missingMirror,
        token: secretToken,
      }),
    ).rejects.toThrowError(GitValidationError);

    let caughtErr: unknown;
    try {
      await loggedService.cloneOrFetch({
        repoUrl: "https://127.0.0.1:1/nonexistent.git",
        mirrorDir: missingMirror,
        token: secretToken,
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(GitCommandError);
    expect((caughtErr as Error).message).not.toContain(secretToken);
    expect(JSON.stringify(logEntries)).not.toContain(secretToken);
  });

  it("checks out files into the resolved worktree path even when worktreeRoot is relative and repoDir has spaces", async () => {
    const repo = await makeTempDir("pb repo with spaces-");
    const sha = await initRepoWithCommit(
      repo,
      { "perfbisect.yml": "run: node bench.mjs\n", "bench.mjs": "console.log(1);\n" },
      "init",
    );

    const relWtParent = await mkdtemp(path.join(process.cwd(), ".tmp-wt-rel-"));
    tempDirs.push(relWtParent);
    const relativeWorktreeRoot = `.${path.sep}${path.basename(relWtParent)}`;

    const service = new GitService({ worktreeRoot: relativeWorktreeRoot });
    const wt = await service.createWorktree(repo, sha);
    try {
      expect(path.isAbsolute(wt.path)).toBe(true);
      const files = await readdir(wt.path);
      expect(files).toContain("bench.mjs");
      expect(files).toContain("perfbisect.yml");
    } finally {
      await wt.cleanup();
    }

    const worktreeList = await git(repo, "worktree", "list", "--porcelain");
    expect(worktreeList.match(/^worktree /gm)).toHaveLength(1);
  });
});
