import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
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

export interface DockerRunArgsInput {
  step: "setup" | "run";
  containerName: string;
  image: string;
  command: string;
  workspaceHostPath: string;
  outHostDir?: string;
  limits: ContainerLimits;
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
    "65534:65534",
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
  private readonly onCommand: ((bin: string, args: readonly string[]) => void) | undefined;

  public constructor(options: DockerRunnerOptions = {}) {
    this.dockerBin = options.dockerBin ?? "docker";
    this.limits = options.limits ?? DEFAULT_DOCKER_LIMITS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.onCommand = options.onCommand;
  }

  public async prepare(ctx: PrepareContext): Promise<PreparedEnvironment> {
    const fingerprint = collectEnvironmentFingerprint({
      runnerType: "docker",
      image: ctx.config.image,
      containerLimits: this.limits,
    });

    const containsGit = await hasGitEntry(ctx.worktreePath);
    if (ctx.config.setup === undefined && !containsGit) {
      await assertNoGitEntry(ctx.worktreePath);
      return {
        commitSha: ctx.commitSha,
        worktreePath: ctx.worktreePath,
        workspaceHostPath: ctx.worktreePath,
        ownsWorkspaceCopy: false,
        config: ctx.config,
        fingerprint,
        runId: ctx.runId,
      };
    }

    const prepDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-prep-"));
    try {
      await cp(ctx.worktreePath, prepDir, {
        recursive: true,
        filter: (src) => path.basename(src) !== ".git",
      });
      await assertNoGitEntry(prepDir);

      if (ctx.config.setup !== undefined) {
        await chmod(prepDir, 0o777);

        const containerName = sanitizeContainerName("setup", ctx.runId);
        const args = buildDockerRunArgs({
          step: "setup",
          containerName,
          image: ctx.config.image,
          command: ctx.config.setup,
          workspaceHostPath: prepDir,
          limits: this.limits,
        });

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
        if (await hasGitEntry(prepDir)) {
          await rm(path.join(prepDir, ".git"), { recursive: true, force: true });
          await assertNoGitEntry(prepDir);
        }
      }

      return {
        commitSha: ctx.commitSha,
        worktreePath: ctx.worktreePath,
        workspaceHostPath: prepDir,
        ownsWorkspaceCopy: true,
        config: ctx.config,
        fingerprint,
        runId: ctx.runId,
      };
    } catch (error) {
      await rm(prepDir, { recursive: true, force: true });
      if (error instanceof RunnerSetupError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new RunnerSetupError(ctx.commitSha, msg);
    }
  }

  public async run(env: PreparedEnvironment, options: RunRoundOptions): Promise<RunRoundResult> {
    await assertNoGitEntry(env.workspaceHostPath);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.defaultMaxOutputBytes;
    const outHostDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-out-"));
    const containerName = sanitizeContainerName(`r${options.roundIndex}`, env.runId);

    try {
      await chmod(outHostDir, 0o777);
      const args = buildDockerRunArgs({
        step: "run",
        containerName,
        image: env.config.image,
        command: env.config.run,
        workspaceHostPath: env.workspaceHostPath,
        outHostDir,
        limits: this.limits,
      });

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
      await rm(outHostDir, { recursive: true, force: true });
    }
  }

  public async cleanup(env: PreparedEnvironment): Promise<void> {
    if (env.ownsWorkspaceCopy) {
      await rm(env.workspaceHostPath, { recursive: true, force: true });
    }
  }

  private async forceRemoveContainer(containerName: string): Promise<void> {
    try {
      await execFileAsync(this.dockerBin, ["rm", "-f", containerName], {
        timeout: 10_000,
      });
    } catch {
      // Container already exited and was auto-removed by --rm.
    }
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
      let timedOut = false;
      let outputExceeded = false;

      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const terminateContainer = (): void => {
        void this.forceRemoveContainer(containerName);
        child.kill("SIGKILL");
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateContainer();
        finishReject(new RunnerTimeoutError(timeoutMs, step));
      }, timeoutMs);

      const handleChunk = (target: Buffer[], chunk: Buffer): void => {
        if (settled || outputExceeded) return;
        const remaining = maxOutputBytes - totalBytes;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) {
            target.push(chunk.subarray(0, remaining));
          }
          totalBytes = maxOutputBytes;
          outputExceeded = true;
          terminateContainer();
          const captured = Buffer.concat([...stdoutChunks, ...stderrChunks]).toString("utf8");
          finishReject(new RunnerOutputLimitError(maxOutputBytes, captured));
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
        terminateContainer();
        finishReject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (settled || timedOut || outputExceeded) {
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
