import { execFile } from "node:child_process";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_BENCHMARK_IMAGE, type PerfBisectConfig } from "@perfbisect/shared";
import { afterEach, describe, expect, it } from "vitest";
import { DockerRunner } from "../src/runner/docker-runner.js";
import {
  type DockerRunnerOptions,
  type PreparedEnvironment,
  RunnerOutputLimitError,
  RunnerTimeoutError,
} from "../src/runner/types.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<PerfBisectConfig>): PerfBisectConfig {
  return {
    run: "node bench.mjs",
    samples: 10,
    warmup: 0,
    threshold_pct: 5,
    alpha: 0.01,
    image: DEFAULT_BENCHMARK_IMAGE,
    fail_on_regression: false,
    ...overrides,
  };
}

async function statModeAndUid(targetPath: string): Promise<string> {
  try {
    const s = await stat(targetPath);
    return `mode=0${(s.mode & 0o777).toString(8)} uid=${s.uid}`;
  } catch (err) {
    return `stat failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function emitFailureDiagnostics(params: {
  testName: string;
  env: PreparedEnvironment | undefined;
  capturedCommands: readonly string[][];
}): Promise<void> {
  const lines: string[] = [`\n=== Docker Test Failure Diagnostics (${params.testName}) ===`];
  const hostUid = typeof process.getuid === "function" ? String(process.getuid()) : "n/a (win32)";
  lines.push(`host process.getuid(): ${hostUid}`);

  if (params.env !== undefined) {
    if (params.env.prepRootDir !== undefined) {
      lines.push(
        `prepRootDir (${params.env.prepRootDir}): ${await statModeAndUid(params.env.prepRootDir)}`,
      );
    }
    lines.push(
      `workspaceHostPath (${params.env.workspaceHostPath}): ${await statModeAndUid(params.env.workspaceHostPath)}`,
    );
  }

  for (const args of params.capturedCommands) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-v") {
        const mountSpec = args[i + 1] ?? "";
        const hostPath = mountSpec.split(":")[0];
        if (hostPath !== undefined && hostPath.length > 0) {
          lines.push(`mount (${mountSpec}): ${await statModeAndUid(hostPath)}`);
        }
      }
    }
  }

  lines.push(`docker arguments (no secrets): ${JSON.stringify(params.capturedCommands)}`);

  if (params.env !== undefined) {
    try {
      const { stdout, stderr } = await execFileAsync(
        "docker",
        [
          "run",
          "--rm",
          "--user",
          "65534:65534",
          "-v",
          `${params.env.workspaceHostPath}:/workspace:ro`,
          params.env.config.image,
          "sh",
          "-c",
          "id; ls -la /workspace",
        ],
        { timeout: 10_000 },
      );
      lines.push(`container probe (id; ls -la /workspace):\n${stdout || stderr}`);
    } catch (probeErr) {
      lines.push(
        `container probe error: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`,
      );
    }
  }

  lines.push("=== End Diagnostics ===\n");
  console.error(lines.join("\n"));
}

async function withObservedDockerRunner(
  testName: string,
  runnerOptions: DockerRunnerOptions,
  fn: (ctx: {
    runner: DockerRunner;
    capturedCommands: string[][];
    setEnv: (env: PreparedEnvironment) => void;
  }) => Promise<void>,
): Promise<void> {
  const capturedCommands: string[][] = [];
  let preparedEnv: PreparedEnvironment | undefined;

  const runner = new DockerRunner({
    ...runnerOptions,
    onCommand: (bin, args) => {
      capturedCommands.push([bin, ...args]);
      runnerOptions.onCommand?.(bin, args);
    },
  });

  try {
    await fn({
      runner,
      capturedCommands,
      setEnv: (env) => {
        preparedEnv = env;
      },
    });
  } catch (err) {
    await emitFailureDiagnostics({ testName, env: preparedEnv, capturedCommands });
    throw err;
  } finally {
    if (preparedEnv !== undefined) {
      await runner.cleanup(preparedEnv);
    }
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("DockerRunner isolation tests (requires Docker)", () => {
  it("blocks all outbound network access during the run step (--network none) and exposes no .git or secret env vars", async () => {
    const wt = await makeTempDir("pb-docker-net-");
    await writeFile(path.join(wt, ".git"), "gitdir: /host/secret/mirror.git\n", "utf8");
    await writeFile(
      path.join(wt, "bench.mjs"),
      `import fs from "node:fs";
import dns from "node:dns/promises";
if (fs.existsSync("/workspace/.git")) {
  throw new Error("Security violation: /workspace/.git must not exist inside container");
}
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GITHUB_") || key === "ADMIN_TOKEN" || key === "DATABASE_URL" || key === "GH_TOKEN") {
    throw new Error("Security violation: secret env var leaked into container: " + key);
  }
}
let blocked = false;
try {
  await dns.lookup("example.com");
} catch {
  blocked = true;
}
if (!blocked) {
  throw new Error("Expected DNS/network lookup to fail under --network none");
}
fs.writeFileSync(process.env.PERFBISECT_OUT, JSON.stringify([{ name: "net_blocked", unit: "ms", value: 1, direction: "lower_is_better" }]));
`,
      "utf8",
    );

    const prevSecret = process.env["GITHUB_WEBHOOK_SECRET"];
    process.env["GITHUB_WEBHOOK_SECRET"] = "do-not-leak-into-container";

    try {
      await withObservedDockerRunner("network-isolation", {}, async ({ runner, setEnv }) => {
        const env = await runner.prepare({
          commitSha: "0123456789abcdef0123456789abcdef01234567",
          worktreePath: wt,
          config: makeConfig({ run: "node bench.mjs" }),
          runId: "docker-net-test",
        });
        setEnv(env);
        const res = await runner.run(env, { roundIndex: 0 });
        expect(res.samples[0]?.name).toBe("net_blocked");
      });
    } finally {
      if (prevSecret === undefined) {
        Reflect.deleteProperty(process.env, "GITHUB_WEBHOOK_SECRET");
      } else {
        process.env["GITHUB_WEBHOOK_SECRET"] = prevSecret;
      }
    }
  });

  it("mounts the checkout read-only during run", async () => {
    const wt = await makeTempDir("pb-docker-ro-");
    await writeFile(
      path.join(wt, "bench.mjs"),
      `import fs from "node:fs";
let writeErrCode = "";
try {
  fs.writeFileSync("/workspace/tamper.txt", "should-fail");
} catch (err) {
  writeErrCode = err.code ?? "ERR";
}
if (writeErrCode !== "EROFS" && writeErrCode !== "EACCES") {
  throw new Error("Expected read-only filesystem error, got: " + writeErrCode);
}
fs.writeFileSync(process.env.PERFBISECT_OUT, JSON.stringify([{ name: "ro_ok", unit: "ms", value: 1, direction: "lower_is_better" }]));
`,
      "utf8",
    );

    await withObservedDockerRunner("read-only-checkout", {}, async ({ runner, setEnv }) => {
      const env = await runner.prepare({
        commitSha: "abcdef0123456789abcdef0123456789abcdef01",
        worktreePath: wt,
        config: makeConfig({ run: "node bench.mjs" }),
        runId: "docker-ro-test",
      });
      setEnv(env);
      const res = await runner.run(env, { roundIndex: 0 });
      expect(res.samples[0]?.name).toBe("ro_ok");
      await expect(access(path.join(wt, "tamper.txt"))).rejects.toThrow();
    });
  });

  it("kills the container on timeout and leaves no lingering containers", async () => {
    const wt = await makeTempDir("pb-docker-to-");
    const runId = `to-${Date.now()}`;
    let capturedContainerName = "";

    await withObservedDockerRunner(
      "timeout-kill",
      {
        defaultTimeoutMs: 1000,
        onCommand: (_bin, args) => {
          const nameIdx = args.indexOf("--name");
          if (nameIdx !== -1) {
            const val = args[nameIdx + 1];
            if (val !== undefined) {
              capturedContainerName = val;
            }
          }
        },
      },
      async ({ runner, setEnv }) => {
        const env = await runner.prepare({
          commitSha: "1111111111111111111111111111111111111111",
          worktreePath: wt,
          config: makeConfig({ run: "sleep 30" }),
          runId,
        });
        setEnv(env);

        await expect(runner.run(env, { roundIndex: 0, timeoutMs: 1000 })).rejects.toThrowError(
          RunnerTimeoutError,
        );
        expect(capturedContainerName).toContain(`perfbisect-r0-${runId}`);

        let removed = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            await execFileAsync("docker", ["inspect", capturedContainerName]);
          } catch {
            removed = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(removed).toBe(true);
      },
    );
  });

  it("caps oversize stdout/stderr output and terminates runaway containers", async () => {
    const wt = await makeTempDir("pb-docker-out-");

    await withObservedDockerRunner(
      "output-cap",
      { maxOutputBytes: 16_384 },
      async ({ runner, setEnv }) => {
        const env = await runner.prepare({
          commitSha: "2222222222222222222222222222222222222222",
          worktreePath: wt,
          config: makeConfig({
            run: `node -e "process.stdout.write('A'.repeat(256 * 1024))"`,
          }),
          runId: "docker-cap-test",
        });
        setEnv(env);

        let caught: unknown;
        try {
          await runner.run(env, { roundIndex: 0, maxOutputBytes: 16_384 });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RunnerOutputLimitError);
        const err = caught as RunnerOutputLimitError;
        expect(Buffer.byteLength(err.capturedOutput, "utf8")).toBeLessThanOrEqual(16_384);
      },
    );
  });

  it("supports setup artifacts in read-only run step and cleans up prep copy on failure", async () => {
    const wt = await makeTempDir("pb-docker-setup-");
    await writeFile(
      path.join(wt, "bench.mjs"),
      `import fs from "node:fs";
const built = fs.readFileSync("/workspace/built.txt", "utf8");
if (built !== "compiled-ok") throw new Error("missing built artifact");
fs.writeFileSync(process.env.PERFBISECT_OUT, JSON.stringify([{ name: "setup_ok", unit: "ms", value: 2, direction: "lower_is_better" }]));
`,
      "utf8",
    );

    const runner = new DockerRunner();
    const env = await runner.prepare({
      commitSha: "3333333333333333333333333333333333333333",
      worktreePath: wt,
      config: makeConfig({
        setup: `node -e "require('fs').writeFileSync('built.txt', 'compiled-ok')"`,
        run: "node bench.mjs",
      }),
      runId: "docker-setup-test",
    });

    expect(env.ownsWorkspaceCopy).toBe(true);
    try {
      const res = await runner.run(env, { roundIndex: 0 });
      expect(res.samples[0]?.name).toBe("setup_ok");
    } finally {
      await runner.cleanup(env);
    }
    await expect(access(env.workspaceHostPath)).rejects.toThrow();
    if (env.prepRootDir !== undefined) {
      await expect(access(env.prepRootDir)).rejects.toThrow();
    }
  });
});
