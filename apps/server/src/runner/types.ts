import type {
  BenchmarkSampleRecord,
  ContainerLimits,
  EnvironmentFingerprint,
  PerfBisectConfig,
} from "@perfbisect/shared";

export interface PrepareContext {
  commitSha: string;
  worktreePath: string;
  config: PerfBisectConfig;
  runId: string;
}

export interface PreparedEnvironment {
  commitSha: string;
  worktreePath: string;
  workspaceHostPath: string;
  prepRootDir?: string;
  ownsWorkspaceCopy: boolean;
  config: PerfBisectConfig;
  fingerprint: EnvironmentFingerprint;
  runId: string;
}

export interface RunRoundOptions {
  roundIndex: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RunRoundResult {
  samples: readonly BenchmarkSampleRecord[];
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** Isolated execution backend for preparing and running benchmark commits. */
export interface Runner {
  readonly name: "docker" | "local" | "fake";
  prepare(ctx: PrepareContext): Promise<PreparedEnvironment>;
  run(env: PreparedEnvironment, options: RunRoundOptions): Promise<RunRoundResult>;
  cleanup(env: PreparedEnvironment): Promise<void>;
}

export interface DockerRunnerOptions {
  dockerBin?: string;
  limits?: ContainerLimits;
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  setupTimeoutMs?: number;
  debug?: boolean;
  debugLog?: (entry: {
    step: "setup" | "run";
    dockerBin: string;
    args: readonly string[];
    workspaceHostPath: string;
    workspaceEntries: readonly string[];
  }) => void;
  onCommand?: (bin: string, args: readonly string[]) => void;
}

export class RunnerSetupError extends Error {
  public readonly commitSha: string;

  public constructor(commitSha: string, message: string) {
    super(`Setup failed for commit ${commitSha}: ${message}`);
    this.name = "RunnerSetupError";
    this.commitSha = commitSha;
  }
}

export class RunnerTimeoutError extends Error {
  public readonly timeoutMs: number;

  public constructor(timeoutMs: number, step: "setup" | "run") {
    super(`Container ${step} step timed out after ${timeoutMs}ms and was terminated`);
    this.name = "RunnerTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class RunnerOutputLimitError extends Error {
  public readonly maxOutputBytes: number;
  public readonly capturedOutput: string;

  public constructor(maxOutputBytes: number, capturedOutput: string) {
    super(`Runner output exceeded maximum limit of ${maxOutputBytes} bytes`);
    this.name = "RunnerOutputLimitError";
    this.maxOutputBytes = maxOutputBytes;
    this.capturedOutput = capturedOutput;
  }
}

export class RunnerExecutionError extends Error {
  public readonly exitCode: number | null;
  public readonly stderr: string;

  public constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.name = "RunnerExecutionError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export class UnsafeLocalRunnerDisabledError extends Error {
  public constructor() {
    super(
      "LocalRunner is disabled by default because it executes untrusted code without isolation. Set PERFBISECT_UNSAFE_LOCAL=1 (or unsafeAllowLocal: true) ONLY for trusted local testing.",
    );
    this.name = "UnsafeLocalRunnerDisabledError";
  }
}
