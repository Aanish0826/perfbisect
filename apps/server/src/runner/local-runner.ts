import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseBenchmarkOutput } from "@perfbisect/shared";
import type { Logger } from "pino";
import { collectEnvironmentFingerprint } from "./fingerprint.js";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_RUNNER_TIMEOUT_MS,
  assertNoGitEntry,
} from "./docker-runner.js";
import {
  type PrepareContext,
  type PreparedEnvironment,
  type RunRoundOptions,
  type RunRoundResult,
  type Runner,
  RunnerExecutionError,
  RunnerOutputLimitError,
  RunnerSetupError,
  RunnerTimeoutError,
  UnsafeLocalRunnerDisabledError,
} from "./types.js";

export interface LocalRunnerOptions {
  unsafeAllowLocal?: boolean;
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  logger?: Logger;
}

/**
 * UNSAFE local host runner.
 * Disabled unless `PERFBISECT_UNSAFE_LOCAL=1` or `unsafeAllowLocal: true` is passed.
 * Executes benchmark commands directly on the host without container isolation.
 */
export class LocalRunner implements Runner {
  public readonly name = "local" as const;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;
  private readonly logger: Logger | undefined;

  public constructor(options: LocalRunnerOptions = {}) {
    const enabled =
      options.unsafeAllowLocal === true || process.env["PERFBISECT_UNSAFE_LOCAL"] === "1";
    if (!enabled) {
      throw new UnsafeLocalRunnerDisabledError();
    }
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.logger = options.logger;
    this.logger?.warn(
      "SECURITY WARNING: LocalRunner enabled — benchmark commands run directly on host without container isolation",
    );
  }

  public async prepare(ctx: PrepareContext): Promise<PreparedEnvironment> {
    const prepDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-local-prep-"));
    try {
      await cp(ctx.worktreePath, prepDir, {
        recursive: true,
        filter: (src) => path.basename(src) !== ".git",
      });
      await assertNoGitEntry(prepDir);

      if (ctx.config.setup !== undefined) {
        const setupRes = await this.execLocalCommand(
          ctx.config.setup,
          prepDir,
          {},
          this.defaultTimeoutMs,
          this.defaultMaxOutputBytes,
          "setup",
        );
        if (setupRes.exitCode !== 0) {
          throw new RunnerSetupError(
            ctx.commitSha,
            `setup exited with code ${String(setupRes.exitCode)}: ${setupRes.stderr.slice(0, 1000)}`,
          );
        }
      }

      return {
        commitSha: ctx.commitSha,
        worktreePath: ctx.worktreePath,
        workspaceHostPath: prepDir,
        ownsWorkspaceCopy: true,
        config: ctx.config,
        fingerprint: collectEnvironmentFingerprint({ runnerType: "local" }),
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
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.defaultMaxOutputBytes;
    const outDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-local-out-"));
    const outFile = path.join(outDir, "result.json");

    try {
      const res = await this.execLocalCommand(
        env.config.run,
        env.workspaceHostPath,
        { PERFBISECT_OUT: outFile },
        timeoutMs,
        maxOutputBytes,
        "run",
      );

      if (res.exitCode !== 0) {
        throw new RunnerExecutionError(
          `Local benchmark exited with code ${String(res.exitCode)}: ${res.stderr.slice(0, 1000)}`,
          res.exitCode,
          res.stderr,
        );
      }

      const fileStat = await stat(outFile).catch(() => null);
      if (fileStat === null || !fileStat.isFile()) {
        throw new RunnerExecutionError(
          "Benchmark did not write output JSON to $PERFBISECT_OUT",
          res.exitCode,
          res.stderr,
        );
      }
      if (fileStat.size > maxOutputBytes) {
        throw new RunnerOutputLimitError(maxOutputBytes, res.stdout);
      }

      const jsonText = await readFile(outFile, "utf8");
      return {
        samples: parseBenchmarkOutput(jsonText),
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: res.durationMs,
      };
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }

  public async cleanup(env: PreparedEnvironment): Promise<void> {
    if (env.ownsWorkspaceCopy) {
      await rm(env.workspaceHostPath, { recursive: true, force: true });
    }
  }

  private async execLocalCommand(
    command: string,
    cwd: string,
    extraEnv: Readonly<Record<string, string>>,
    timeoutMs: number,
    maxOutputBytes: number,
    step: "setup" | "run",
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
    const startMs = Date.now();
    const isWin = process.platform === "win32";
    const bin = isWin ? "cmd.exe" : "sh";
    const args = isWin ? ["/d", "/s", "/c", command] : ["-c", command];

    // Strip potentially sensitive server/GitHub env vars even in unsafe local mode.
    const cleanEnv: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      CI: "true",
      ...extraEnv,
    };
    if (isWin && process.env["SYSTEMROOT"] !== undefined) {
      cleanEnv["SYSTEMROOT"] = process.env["SYSTEMROOT"];
    }
    if (process.env["TEMP"] !== undefined) cleanEnv["TEMP"] = process.env["TEMP"];
    if (process.env["TMP"] !== undefined) cleanEnv["TMP"] = process.env["TMP"];

    return await new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd,
        env: cleanEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new RunnerTimeoutError(timeoutMs, step));
      }, timeoutMs);

      const appendChunk = (target: Buffer[], chunk: Buffer): void => {
        if (settled) return;
        const remaining = maxOutputBytes - totalBytes;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) target.push(chunk.subarray(0, remaining));
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          const captured = Buffer.concat([...stdoutChunks, ...stderrChunks]).toString("utf8");
          reject(new RunnerOutputLimitError(maxOutputBytes, captured));
          return;
        }
        target.push(chunk);
        totalBytes += chunk.byteLength;
      };

      child.stdout.on("data", (chunk: Buffer) => {
        appendChunk(stdoutChunks, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        appendChunk(stderrChunks, chunk);
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
