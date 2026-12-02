import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { GitCommandError, GitService } from "../src/git/git-service.js";
import {
  DEFAULT_DOCKER_LIMITS,
  DockerRunner,
  assertNoGitEntry,
  buildDockerRunArgs,
  createPrivateOutputDir,
  hasGitEntry,
} from "../src/runner/docker-runner.js";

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

async function collectAllFileContents(
  rootDir: string,
): Promise<Array<{ file: string; content: string }>> {
  const results: Array<{ file: string; content: string }> = [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectAllFileContents(fullPath)));
    } else if (entry.isFile()) {
      const buf = await readFile(fullPath);
      results.push({ file: fullPath, content: buf.toString("utf8") });
    }
  }
  return results;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Security isolation follow-up", () => {
  it("exports a .git-free clean tree when preparing a git worktree for container mount", async () => {
    const repo = await makeTempDir("pb-sec-repo-");
    const wtRoot = await makeTempDir("pb-sec-wt-");

    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@perfbisect.local");
    await git(repo, "config", "user.name", "PerfBisect Test");
    await mkdir(path.join(repo, "nested"), { recursive: true });
    await writeFile(path.join(repo, "perfbisect.yml"), "run: node bench.js\n", "utf8");
    await writeFile(path.join(repo, "nested", "bench.js"), "console.log('ok');\n", "utf8");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");
    const sha = await git(repo, "rev-parse", "HEAD");

    const gitService = new GitService({ worktreeRoot: wtRoot });
    const wt = await gitService.createWorktree(repo, sha);

    // Also place a nested .git file to verify recursive stripping.
    await writeFile(path.join(wt.path, "nested", ".git"), "gitdir: ../../secret\n", "utf8");
    expect(await hasGitEntry(wt.path)).toBe(true);

    const runner = new DockerRunner();
    const prepared = await runner.prepare({
      commitSha: sha,
      worktreePath: wt.path,
      config: {
        run: "node nested/bench.js",
        samples: 10,
        warmup: 0,
        threshold_pct: 5,
        alpha: 0.01,
        image: "node:20-bookworm-slim",
        fail_on_regression: false,
      },
      runId: "sec-nogit",
    });

    try {
      expect(prepared.ownsWorkspaceCopy).toBe(true);
      expect(prepared.workspaceHostPath).not.toBe(wt.path);
      expect(await hasGitEntry(prepared.workspaceHostPath)).toBe(false);
      await expect(assertNoGitEntry(prepared.workspaceHostPath)).resolves.toBeUndefined();

      const copiedBench = await readFile(
        path.join(prepared.workspaceHostPath, "nested", "bench.js"),
        "utf8",
      );
      expect(copiedBench).toContain("console.log('ok')");

      const dockerArgs = buildDockerRunArgs({
        step: "run",
        containerName: "pb-sec-check",
        image: prepared.config.image,
        command: prepared.config.run,
        workspaceHostPath: prepared.workspaceHostPath,
        outHostDir: "/tmp/out",
        limits: DEFAULT_DOCKER_LIMITS,
      });
      expect(dockerArgs).toContain(`${prepared.workspaceHostPath}:/workspace:ro`);
      expect(dockerArgs).not.toContain(`${wt.path}:/workspace:ro`);
    } finally {
      await runner.cleanup(prepared);
      await wt.cleanup();
    }

    await expect(access(prepared.workspaceHostPath)).rejects.toThrow();
    if (prepared.prepRootDir !== undefined) {
      await expect(access(prepared.prepRootDir)).rejects.toThrow();
    }
  });

  it("always mounts an exported copy (never the caller's directory) with container-readable modes inside a 0700 parent and creates a 0777 output dir inside a 0700 parent", async () => {
    const srcDir = await makeTempDir("pb-perm-src-");
    await chmod(srcDir, 0o700);
    await mkdir(path.join(srcDir, "sub"), { mode: 0o700 });
    await writeFile(path.join(srcDir, "bench.mjs"), "console.log(1);\n", { mode: 0o600 });
    await writeFile(path.join(srcDir, "sub", "tool.sh"), "#!/bin/sh\necho ok\n", { mode: 0o700 });

    const runner = new DockerRunner();
    const prepared = await runner.prepare({
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      worktreePath: srcDir,
      config: {
        run: "node bench.mjs",
        samples: 10,
        warmup: 0,
        threshold_pct: 5,
        alpha: 0.01,
        image: "node:20-bookworm-slim",
        fail_on_regression: false,
      },
      runId: "perm-check",
    });

    const out = await createPrivateOutputDir();

    try {
      // Never mount the caller's directory directly, even when there is no .git and no setup step.
      expect(prepared.ownsWorkspaceCopy).toBe(true);
      expect(prepared.workspaceHostPath).not.toBe(srcDir);
      expect(prepared.prepRootDir).toBeDefined();
      expect(path.dirname(prepared.workspaceHostPath)).toBe(prepared.prepRootDir);
      expect(path.dirname(out.outDir)).toBe(out.parentDir);

      const dockerArgs = buildDockerRunArgs({
        step: "run",
        containerName: "pb-perm-run",
        image: prepared.config.image,
        command: prepared.config.run,
        workspaceHostPath: prepared.workspaceHostPath,
        outHostDir: out.outDir,
        limits: DEFAULT_DOCKER_LIMITS,
      });
      expect(dockerArgs).toContain(`${prepared.workspaceHostPath}:/workspace:ro`);
      expect(dockerArgs).not.toContain(`${srcDir}:/workspace:ro`);

      if (process.platform !== "win32") {
        const prepRootMode = (await stat(prepared.prepRootDir ?? "")).mode & 0o777;
        const workspaceMode = (await stat(prepared.workspaceHostPath)).mode & 0o777;
        const subDirMode = (await stat(path.join(prepared.workspaceHostPath, "sub"))).mode & 0o777;
        const fileMode =
          (await stat(path.join(prepared.workspaceHostPath, "bench.mjs"))).mode & 0o777;
        const execFileMode =
          (await stat(path.join(prepared.workspaceHostPath, "sub", "tool.sh"))).mode & 0o777;

        expect(prepRootMode).toBe(0o700);
        expect(workspaceMode).toBe(0o755);
        expect(subDirMode).toBe(0o755);
        expect(fileMode).toBe(0o644);
        expect(execFileMode).toBe(0o755);

        const outParentMode = (await stat(out.parentDir)).mode & 0o777;
        const outDirMode = (await stat(out.outDir)).mode & 0o777;
        expect(outParentMode).toBe(0o700);
        expect(outDirMode).toBe(0o777);

        if (typeof process.getuid === "function") {
          const workspaceUid = (await stat(prepared.workspaceHostPath)).uid;
          expect(workspaceUid).toBe(process.getuid());
        }
      }
    } finally {
      await runner.cleanup(prepared);
      await rm(out.parentDir, { recursive: true, force: true });
    }
  });

  it("runs setup with host uid:gid on Linux so setup directory and artifacts remain host-owned", async () => {
    if (
      process.platform !== "linux" ||
      typeof process.getuid !== "function" ||
      typeof process.getgid !== "function"
    ) {
      return;
    }

    const srcDir = await makeTempDir("pb-setup-own-");
    await writeFile(path.join(srcDir, "bench.mjs"), "console.log(1);\n", "utf8");

    const fakeDockerDir = await makeTempDir("pb-fake-docker-");
    const fakeDockerPath = path.join(fakeDockerDir, "docker");
    // Simulates `docker run` writing a build artifact into the mounted `-v <host>:/workspace:rw`
    await writeFile(
      fakeDockerPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-v" && (args[i + 1] || "").endsWith(":/workspace:rw")) {
    const hostDir = args[i + 1].split(":")[0];
    fs.mkdirSync(path.join(hostDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(hostDir, "dist", "built.txt"), "ok");
  }
}
`,
      { mode: 0o755 },
    );

    const capturedCommands: string[][] = [];
    const runner = new DockerRunner({
      dockerBin: fakeDockerPath,
      onCommand: (_bin, args) => {
        capturedCommands.push([...args]);
      },
    });

    const prepared = await runner.prepare({
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      worktreePath: srcDir,
      config: {
        setup: "node build.js",
        run: "node bench.mjs",
        samples: 10,
        warmup: 0,
        threshold_pct: 5,
        alpha: 0.01,
        image: "node:20-bookworm-slim",
        fail_on_regression: false,
      },
      runId: "linux-setup-uid",
    });

    try {
      const uid = process.getuid();
      const gid = process.getgid();
      expect(capturedCommands[0]).toContain(`${uid}:${gid}`);
      expect((await stat(prepared.workspaceHostPath)).uid).toBe(uid);
      expect((await stat(path.join(prepared.workspaceHostPath, "dist", "built.txt"))).uid).toBe(
        uid,
      );
      expect(
        (await stat(path.join(prepared.workspaceHostPath, "dist", "built.txt"))).mode & 0o777,
      ).toBe(0o644);
    } finally {
      await runner.cleanup(prepared);
    }
  });

  it("never passes host tokens/secrets into container env or leaks GitHub tokens in logs, args, or temp files", async () => {
    const secretToken = "ghs_SENSITIVE_TEST_TOKEN_XYZ987654321";
    const secretBase64 = Buffer.from(`x-access-token:${secretToken}`, "utf8").toString("base64");
    const envSecrets: Record<string, string> = {
      GITHUB_WEBHOOK_SECRET: "whsec_do_not_leak_abc",
      GITHUB_TOKEN: secretToken,
      GITHUB_APP_ID: "999999",
      ADMIN_TOKEN: "admin_secret_do_not_leak_xyz",
      DATABASE_URL: "postgres://user:supersecretpass@localhost:5432/db",
    };

    const previousEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(envSecrets)) {
      previousEnv[k] = process.env[k];
      process.env[k] = v;
    }

    try {
      // 1. Verify container CLI -e arguments never carry any host secret or token env vars.
      for (const step of ["setup", "run"] as const) {
        const args = buildDockerRunArgs({
          step,
          containerName: `pb-env-${step}`,
          image: "node:20-bookworm-slim",
          command: "env",
          workspaceHostPath: "/tmp/clean",
          ...(step === "run" ? { outHostDir: "/tmp/out" } : {}),
          limits: DEFAULT_DOCKER_LIMITS,
        });

        const envValues: string[] = [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "-e") {
            const val = args[i + 1];
            if (val !== undefined) envValues.push(val);
          }
        }

        const allowedKeys =
          step === "run"
            ? new Set(["PERFBISECT_OUT", "HOME", "CI"])
            : new Set(["npm_config_cache", "HOME", "CI"]);
        for (const entry of envValues) {
          const key = entry.split("=")[0] ?? "";
          expect(allowedKeys.has(key)).toBe(true);
        }

        const serializedArgs = args.join("\n");
        for (const secretVal of Object.values(envSecrets)) {
          expect(serializedArgs).not.toContain(secretVal);
        }
      }

      // 2. Verify GitService never leaks token into process args, pino logs, errors, or temp repo/worktree files.
      const upstream = await makeTempDir("pb-sec-upstream-");
      const mirrorParent = await makeTempDir("pb-sec-mirror-");
      const mirrorDir = path.join(mirrorParent, "mirror.git");
      const wtRoot = await makeTempDir("pb-sec-wtroot-");

      await git(upstream, "init", "-b", "main");
      await git(upstream, "config", "user.email", "test@perfbisect.local");
      await git(upstream, "config", "user.name", "PerfBisect Test");
      await writeFile(path.join(upstream, "perfbisect.yml"), "run: node b.js\n", "utf8");
      await git(upstream, "add", ".");
      await git(upstream, "commit", "-m", "base");
      const sha = await git(upstream, "rev-parse", "HEAD");

      const capturedLogs: string[] = [];
      const logStream = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          capturedLogs.push(chunk.toString("utf8"));
          callback();
        },
      });
      const logger = pino({ level: "trace" }, logStream);
      const observedArgs: Array<{ bin: string; args: readonly string[] }> = [];

      const gitService = new GitService({
        worktreeRoot: wtRoot,
        logger,
        onCommand: (bin, args) => {
          observedArgs.push({ bin, args: [...args] });
        },
      });

      await gitService.cloneOrFetch({
        repoUrl: upstream,
        mirrorDir,
        token: secretToken,
      });

      const wt = await gitService.createWorktree(mirrorDir, sha);
      const runner = new DockerRunner({
        onCommand: (bin, args) => {
          observedArgs.push({ bin, args: [...args] });
        },
      });
      const prepared = await runner.prepare({
        commitSha: sha,
        worktreePath: wt.path,
        config: {
          run: "node b.js",
          samples: 10,
          warmup: 0,
          threshold_pct: 5,
          alpha: 0.01,
          image: "node:20-bookworm-slim",
          fail_on_regression: false,
        },
        runId: "sec-token-check",
      });

      try {
        // Also exercise error path and embedded-credential URL rejection.
        let errMessage = "";
        try {
          await gitService.cloneOrFetch({
            repoUrl: "https://127.0.0.1:1/fail.git",
            mirrorDir: path.join(mirrorParent, "missing.git"),
            token: secretToken,
          });
        } catch (err) {
          expect(err).toBeInstanceOf(GitCommandError);
          errMessage = (err as Error).message;
        }

        await expect(
          gitService.cloneOrFetch({
            repoUrl: `https://x-access-token:${secretToken}@127.0.0.1:1/fail.git`,
            mirrorDir: path.join(mirrorParent, "missing2.git"),
            token: secretToken,
          }),
        ).rejects.toThrow("must not contain embedded credentials");

        const allArgsText = JSON.stringify(observedArgs);
        const allLogsText = capturedLogs.join("");

        expect(allArgsText).not.toContain(secretToken);
        expect(allArgsText).not.toContain(secretBase64);
        expect(allLogsText).not.toContain(secretToken);
        expect(allLogsText).not.toContain(secretBase64);
        expect(errMessage).not.toContain(secretToken);
        expect(errMessage).not.toContain(secretBase64);

        for (const dir of [mirrorParent, wtRoot, prepared.workspaceHostPath]) {
          const files = await collectAllFileContents(dir);
          for (const f of files) {
            expect(f.content).not.toContain(secretToken);
            expect(f.content).not.toContain(secretBase64);
          }
        }
      } finally {
        await runner.cleanup(prepared);
        await wt.cleanup();
      }
    } finally {
      for (const [k, prev] of Object.entries(previousEnv)) {
        if (prev === undefined) {
          Reflect.deleteProperty(process.env, k);
        } else {
          process.env[k] = prev;
        }
      }
    }
  });
});
