import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ContainerLimits,
  type PerfBisectConfig,
  parseBenchmarkOutput,
} from "@perfbisect/shared";
import { collectEnvironmentFingerprint } from "./fingerprint.js";
import {
  type DockerRunnerOptions,
  type PrepareContext,
  type PreparedEnvironment,
  type RunRoundOptions,
  type RunRoundResult,
  type Runner,
  RunnerExecutionError,
  RunnerOutputLimitError,
  RunnerSetupError,
  RunnerTimeoutError,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_DOCKER_LIMITS: ContainerLimits = {
  memoryMb: 512,
  cpus: 1,
  pidsLimit: 64,
};

export const DEFAULT_RUNNER_TIMEOUT_MS = 60_000;
export const DEFAULT_SETUP_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

export class ContainerCleanupError extends Error {
  public readonly containerName: string;

  public constructor(containerName: string, diagnostics: string) {
    super(`Container "${containerName}" still exists after forced removal:\n${diagnostics}`);
    this.name = "ContainerCleanupError";
    this.containerName = containerName;
  }
}

export interface DockerRunArgsInput {
  step: "setup" | "run";
  containerName: string;
  image: string;
  command: string;
  workspaceHostPath: string;
  outHostDir?: string;
  limits: ContainerLimits;
  user?: string;
}

/**
 * Resolves the container `--user` flag:
 * - `run` always executes as unprivileged `65534:65534`.
 * - `setup` executes as the host `uid:gid` on Linux so setup-created build artifacts
 *   are host-owned and can be permission-normalized and cleaned up; non-Linux hosts
 *   keep `65534:65534`.
 */
export function resolveDockerUser(
  step: "setup" | "run",
  platform: NodeJS.Platform = process.platform,
  hostIds?: { uid: number; gid: number },
): string {
  if (step === "run" || platform !== "linux") {
    return "65534:65534";
  }
  const uid = hostIds?.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const gid = hostIds?.gid ?? (typeof process.getgid === "function" ? process.getgid() : undefined);
  if (uid !== undefined && gid !== undefined) {
    return `${uid}:${gid}`;
  }
  return "65534:65534";
}

function formatDetailedError(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? error : "unknown error";
  }
  const sysErr = error as NodeJS.ErrnoException;
  const extras: string[] = [];
  if (sysErr.code !== undefined) extras.push(`code=${sysErr.code}`);
  if (sysErr.syscall !== undefined) extras.push(`syscall=${sysErr.syscall}`);
  if (sysErr.path !== undefined) extras.push(`path=${sysErr.path}`);
  return extras.length > 0 ? `${error.message} (${extras.join(", ")})` : error.message;
}

/**
 * Builds the exact Docker CLI argument array for `setup` or `run`.
 * Pure function exported for unit testing security flags without a Docker daemon.
 */
export function buildDockerRunArgs(input: DockerRunArgsInput): string[] {
  const args: string[] = ["run", "--rm", "--init", "--name", input.containerName];

  if (input.step === "run") {
    args.push("--network", "none");
  }

  args.push(
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(input.limits.pidsLimit),
    "--memory",
    `${input.limits.memoryMb}m`,
    "--memory-swap",
    `${input.limits.memoryMb}m`,
    "--cpus",
    String(input.limits.cpus),
    "--user",
    input.user ?? resolveDockerUser(input.step),
    "--tmpfs",
    input.step === "run"
      ? "/tmp:rw,noexec,nosuid,nodev,size=64m"
      : "/tmp:rw,nosuid,nodev,size=256m",
    "-v",
    input.step === "run"
      ? `${input.workspaceHostPath}:/workspace:ro`
      : `${input.workspaceHostPath}:/workspace:rw`,
  );

  if (input.step === "run") {
    if (input.outHostDir === undefined) {
      throw new Error("outHostDir is required for Docker run step");
    }
    args.push(
      "-v",
      `${input.outHostDir}:/perfbisect-out:rw`,
      "-e",
      "PERFBISECT_OUT=/perfbisect-out/result.json",
    );
  } else {
    args.push("-e", "npm_config_cache=/tmp/.npm");
  }

  args.push(
    "-w",
    "/workspace",
    "-e",
    "HOME=/tmp",
    "-e",
    "CI=true",
    input.image,
    "sh",
    "-c",
    input.command,
  );

  return args;
}

function sanitizeContainerName(prefix: string, runId: string): string {
  const cleanId = runId.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 32);
  const suffix = randomBytes(4).toString("hex");
  return `perfbisect-${prefix}-${cleanId}-${suffix}`;
}

/** Recursively checks whether any `.git` file or directory exists under `rootDir`. */
export async function hasGitEntry(rootDir: string): Promise<boolean> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git") {
      return true;
    }
    if (entry.isDirectory()) {
      if (await hasGitEntry(path.join(rootDir, entry.name))) {
        return true;
      }
    }
  }
  return false;
}

/** Throws if any `.git` file or directory exists anywhere under `rootDir`. */
export async function assertNoGitEntry(rootDir: string): Promise<void> {
  if (await hasGitEntry(rootDir)) {
    throw new Error(`Security violation: mounted workspace "${rootDir}" contains a .git entry`);
  }
}

/**
 * Sets container-readable permissions without making read-only workspace mounts writable:
 * directories -> 0755, regular files -> 0644 (or 0755 if any executable bit was set).
 * Skips symlinks via lstat so host link targets are never modified.
 */
export async function setContainerReadablePermissions(rootDir: string): Promise<void> {
  const rootStat = await lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return;
  }
  await chmod(rootDir, 0o755);

  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const entryStat = await lstat(fullPath);
    if (entryStat.isSymbolicLink()) {
      continue;
    }
    if (entryStat.isDirectory()) {
      await setContainerReadablePermissions(fullPath);
    } else if (entryStat.isFile()) {
      const hasExecBit = (entryStat.mode & 0o111) !== 0;
      await chmod(fullPath, hasExecBit ? 0o755 : 0o644);
    }
  }
}

/**
 * Sets temporary writable permissions ONLY during the `setup` step so UID 65534
 * can install dependencies or build artifacts before switching back to read-only modes.
 */
async function setSetupWritablePermissions(rootDir: string): Promise<void> {
  const rootStat = await lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return;
  }
  await chmod(rootDir, 0o777);

  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const entryStat = await lstat(fullPath);
    if (entryStat.isSymbolicLink()) {
      continue;
    }
    if (entryStat.isDirectory()) {
      await setSetupWritablePermissions(fullPath);
    } else if (entryStat.isFile()) {
      const hasExecBit = (entryStat.mode & 0o111) !== 0;
      await chmod(fullPath, hasExecBit ? 0o777 : 0o666);
    }
  }
}

/**
 * Creates a private (0700) parent temp directory containing a writable (0777) `out`
 * directory for container `$PERFBISECT_OUT` writes under `--user 65534:65534`.
 */
export async function createPrivateOutputDir(): Promise<{ parentDir: string; outDir: string }> {
  const parentDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-out-"));
  await chmod(parentDir, 0o700);
  const outDir = path.join(parentDir, "out");
  await mkdir(outDir);
  await chmod(outDir, 0o777);
  return { parentDir, outDir };
}

interface SpawnCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Docker-backed isolated benchmark runner.
 * Spawns Docker CLI with argument arrays only, never mounts the Docker socket,
 * never passes secrets into containers, and enforces network/capability/resource/output limits.
 */
export class DockerRunner implements Runner {
  public readonly name = "docker" as const;
  private readonly dockerBin: string;
  private readonly limits: ContainerLimits;
  private readonly defaultTimeoutMs: number;
  private readonly setupTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;
  private readonly debugOverride: boolean | undefined;
  private readonly debugLog:
    | ((entry: {
        step: "setup" | "run";
        dockerBin: string;
        args: readonly string[];
        workspaceHostPath: string;
        workspaceEntries: readonly string[];
      }) => void)
    | undefined;
  private readonly onCommand: ((bin: string, args: readonly string[]) => void) | undefined;

  public constructor(options: DockerRunnerOptions = {}) {
    this.dockerBin = options.dockerBin ?? "docker";
    this.limits = options.limits ?? DEFAULT_DOCKER_LIMITS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.debugOverride = options.debug;
    this.debugLog = options.debugLog;
    this.onCommand = options.onCommand;
  }

  public async prepare(ctx: PrepareContext): Promise<PreparedEnvironment> {
    const fingerprint = collectEnvironmentFingerprint({
      runnerType: "docker",
      image: ctx.config.image,
      containerLimits: this.limits,
    });

    const prepRootDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-prep-"));
    await chmod(prepRootDir, 0o700);
    const workspaceDir = path.join(prepRootDir, "workspace");

    try {
      await mkdir(workspaceDir, { mode: 0o755 });
      await cp(ctx.worktreePath, workspaceDir, {
        recursive: true,
        filter: (src) => path.basename(src) !== ".git",
      });
      await assertNoGitEntry(workspaceDir);

      if (ctx.config.setup !== undefined) {
        // On Linux, setup runs as the host uid:gid so owner-writable (0755/0644) suffices;
        // on non-Linux hosts (Docker Desktop), keep writable modes for uid 65534.
        if (process.platform === "linux") {
          await setContainerReadablePermissions(workspaceDir);
        } else {
          await setSetupWritablePermissions(workspaceDir);
        }

        const containerName = sanitizeContainerName("setup", ctx.runId);
        const args = buildDockerRunArgs({
          step: "setup",
          containerName,
          image: ctx.config.image,
          command: ctx.config.setup,
          workspaceHostPath: workspaceDir,
          limits: this.limits,
        });

        await this.logContainerLaunchIfDebug("setup", args, workspaceDir);

        const res = await this.execContainer(
          args,
          containerName,
          "setup",
          this.setupTimeoutMs,
          this.defaultMaxOutputBytes,
        );

        if (res.exitCode !== 0) {
          throw new RunnerSetupError(
            ctx.commitSha,
            `setup exited with code ${String(res.exitCode)}: ${res.stderr.slice(0, 2000)}`,
          );
        }

        // Remove any .git created during setup and verify clean tree.
        if (await hasGitEntry(workspaceDir)) {
          await rm(path.join(workspaceDir, ".git"), { recursive: true, force: true });
          await assertNoGitEntry(workspaceDir);
        }
      }

      // Ensure container UID 65534 can traverse and read /workspace:ro without making it writable.
      await setContainerReadablePermissions(workspaceDir);

      return {
        commitSha: ctx.commitSha,
        worktreePath: ctx.worktreePath,
        workspaceHostPath: workspaceDir,
        prepRootDir,
        ownsWorkspaceCopy: true,
        config: ctx.config,
        fingerprint,
        runId: ctx.runId,
      };
    } catch (error) {
      let cleanupNote = "";
      try {
        await rm(prepRootDir, { recursive: true, force: true });
      } catch (rmErr) {
        cleanupNote = ` (cleanup of "${prepRootDir}" also failed: ${formatDetailedError(rmErr)})`;
      }
      if (error instanceof RunnerSetupError) {
        throw new RunnerSetupError(ctx.commitSha, `${error.message}${cleanupNote}`);
      }
      throw new RunnerSetupError(ctx.commitSha, `${formatDetailedError(error)}${cleanupNote}`);
    }
  }

  public async run(env: PreparedEnvironment, options: RunRoundOptions): Promise<RunRoundResult> {
    await assertNoGitEntry(env.workspaceHostPath);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.defaultMaxOutputBytes;
    const { parentDir: outParentDir, outDir: outHostDir } = await createPrivateOutputDir();
    const containerName = sanitizeContainerName(`r${options.roundIndex}`, env.runId);

    try {
      const args = buildDockerRunArgs({
        step: "run",
        containerName,
        image: env.config.image,
        command: env.config.run,
        workspaceHostPath: env.workspaceHostPath,
        outHostDir,
        limits: this.limits,
      });

      await this.logContainerLaunchIfDebug("run", args, env.workspaceHostPath);

      const execRes = await this.execContainer(
        args,
        containerName,
        "run",
        timeoutMs,
        maxOutputBytes,
      );

      if (execRes.exitCode !== 0) {
        throw new RunnerExecutionError(
          `Benchmark container exited with code ${String(execRes.exitCode)}: ${execRes.stderr.slice(0, 1000)}`,
          execRes.exitCode,
          execRes.stderr,
        );
      }

      const outFile = path.join(outHostDir, "result.json");
      const fileStat = await stat(outFile).catch(() => null);
      if (fileStat === null || !fileStat.isFile()) {
        throw new RunnerExecutionError(
          "Benchmark did not write output JSON to $PERFBISECT_OUT",
          execRes.exitCode,
          execRes.stderr,
        );
      }
      if (fileStat.size > maxOutputBytes) {
        throw new RunnerOutputLimitError(maxOutputBytes, execRes.stdout);
      }

      const rawJson = await readFile(outFile, "utf8");
      const samples = parseBenchmarkOutput(rawJson);

      return {
        samples,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        durationMs: execRes.durationMs,
      };
    } finally {
      await this.forceRemoveContainer(containerName);
      await this.cleanupOutputDir(outParentDir, outHostDir, env.config.image);
    }
  }

  public async cleanup(env: PreparedEnvironment): Promise<void> {
    if (env.ownsWorkspaceCopy) {
      const target = env.prepRootDir ?? env.workspaceHostPath;
      try {
        await rm(target, { recursive: true, force: true });
      } catch (error) {
        throw new Error(
          `Failed to clean up workspace directory "${target}": ${formatDetailedError(error)}`,
        );
      }
    }
  }

  private async logContainerLaunchIfDebug(
    step: "setup" | "run",
    args: readonly string[],
    workspaceHostPath: string,
  ): Promise<void> {
    const enabled = this.debugOverride ?? process.env["PERFBISECT_DEBUG"] === "1";
    if (!enabled) {
      return;
    }

    let workspaceEntries: string[];
    try {
      workspaceEntries = (await readdir(workspaceHostPath)).sort();
    } catch (err) {
      workspaceEntries = [`<readdir failed: ${formatDetailedError(err)}>`];
    }

    const entry = {
      step,
      dockerBin: this.dockerBin,
      args,
      workspaceHostPath,
      workspaceEntries,
    };

    if (this.debugLog !== undefined) {
      this.debugLog(entry);
    } else {
      console.debug(`[perfbisect:debug] docker ${step} launch`, JSON.stringify(entry));
    }
  }

  private async cleanupOutputDir(
    outParentDir: string,
    outHostDir: string,
    image: string,
  ): Promise<void> {
    try {
      await rm(outParentDir, { recursive: true, force: true });
      return;
    } catch (firstErr) {
      if (process.platform !== "linux") {
        throw new Error(
          `Failed to clean up output directory "${outParentDir}": ${formatDetailedError(firstErr)}`,
        );
      }
    }

    // On Linux, a run container (uid 65534) may have created nested subdirectories in outHostDir
    // that host rm cannot unlink; clear them using an isolated uid-65534 container then remove.
    try {
      await execFileAsync(
        this.dockerBin,
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--user",
          "65534:65534",
          "-v",
          `${outHostDir}:/perfbisect-out:rw`,
          image,
          "sh",
          "-c",
          "find /perfbisect-out -mindepth 1 -delete",
        ],
        { timeout: 15_000 },
      );
      await rm(outParentDir, { recursive: true, force: true });
    } catch (err) {
      throw new Error(
        `Failed to clean up output directory "${outParentDir}": ${formatDetailedError(err)}`,
      );
    }
  }

  private async collectContainerDiagnostics(containerName: string): Promise<string> {
    const parts: string[] = [];
    try {
      const { stdout, stderr } = await execFileAsync(
        this.dockerBin,
        ["ps", "-a", "--no-trunc", "--filter", `name=${containerName}`],
        { timeout: 5_000 },
      );
      parts.push(`docker ps -a:\n${stdout || stderr || "(empty)"}`);
    } catch (err) {
      parts.push(`docker ps -a error: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        this.dockerBin,
        ["inspect", "--format", "{{.State.Status}} {{.State.Error}}", containerName],
        { timeout: 5_000 },
      );
      parts.push(`docker inspect:\n${stdout || stderr || "(empty)"}`);
    } catch (err) {
      parts.push(`docker inspect error: ${err instanceof Error ? err.message : String(err)}`);
    }

    return parts.join("\n");
  }

  private async forceRemoveContainer(containerName: string): Promise<void> {
    const toErrorMessage = (err: unknown): string => {
      if (err instanceof Error) return err.message;
      if (typeof err === "string") return err;
      return "unknown docker error";
    };

    let rmError: unknown = null;
    try {
      await execFileAsync(this.dockerBin, ["rm", "-f", containerName], {
        timeout: 10_000,
      });
    } catch (error) {
      rmError = error;
    }

    if (rmError !== null) {
      const msg = toErrorMessage(rmError).toLowerCase();
      if (msg.includes("no such container")) {
        return;
      }
    }

    // Verify removal completed (handles async --rm or "removal already in progress" states).
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        await execFileAsync(this.dockerBin, ["inspect", containerName], {
          timeout: 5_000,
        });
      } catch {
        // docker inspect exits non-zero once container is completely removed.
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // One final forced removal attempt and confirm via inspect.
    try {
      await execFileAsync(this.dockerBin, ["rm", "-f", containerName], {
        timeout: 10_000,
      });
    } catch (error) {
      const msg = toErrorMessage(error).toLowerCase();
      if (msg.includes("no such container")) {
        return;
      }
    }

    try {
      await execFileAsync(this.dockerBin, ["inspect", containerName], {
        timeout: 5_000,
      });
    } catch {
      return;
    }

    const diagnostics = await this.collectContainerDiagnostics(containerName);
    throw new ContainerCleanupError(containerName, diagnostics);
  }

  private async execContainer(
    args: readonly string[],
    containerName: string,
    step: "setup" | "run",
    timeoutMs: number,
    maxOutputBytes: number,
  ): Promise<SpawnCommandResult> {
    this.onCommand?.(this.dockerBin, args);
    const startMs = Date.now();

    return await new Promise<SpawnCommandResult>((resolve, reject) => {
      const child = spawn(this.dockerBin, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;
      let terminating = false;

      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const terminateAndReject = (err: Error): void => {
        if (settled || terminating) return;
        terminating = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        void (async () => {
          let cleanupError: unknown = null;
          try {
            await this.forceRemoveContainer(containerName);
          } catch (rmErr) {
            cleanupError = rmErr;
          }
          if (cleanupError instanceof ContainerCleanupError) {
            finishReject(cleanupError);
            return;
          }
          finishReject(err);
        })();
      };

      const timer = setTimeout(() => {
        terminateAndReject(new RunnerTimeoutError(timeoutMs, step));
      }, timeoutMs);

      const handleChunk = (target: Buffer[], chunk: Buffer): void => {
        if (settled || terminating) return;
        const remaining = maxOutputBytes - totalBytes;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) {
            target.push(chunk.subarray(0, remaining));
          }
          totalBytes = maxOutputBytes;
          const captured = Buffer.concat([...stdoutChunks, ...stderrChunks]).toString("utf8");
          terminateAndReject(new RunnerOutputLimitError(maxOutputBytes, captured));
          return;
        }
        target.push(chunk);
        totalBytes += chunk.byteLength;
      };

      child.stdout.on("data", (chunk: Buffer) => {
        handleChunk(stdoutChunks, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        handleChunk(stderrChunks, chunk);
      });

      child.on("error", (err) => {
        terminateAndReject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (settled || terminating) {
          return;
        }
        settled = true;
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          durationMs: Date.now() - startMs,
        });
      });
    });
  }
}

export type { PerfBisectConfig };
