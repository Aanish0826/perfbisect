import type { JobStatus } from "../db/schema.js";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_LEASE_DURATION_MS = 300_000;

export class InvalidQueueTransitionError extends Error {
  public readonly from: JobStatus;
  public readonly to: JobStatus;

  public constructor(from: JobStatus, to: JobStatus) {
    super(`Invalid job state transition: "${from}" -> "${to}"`);
    this.name = "InvalidQueueTransitionError";
    this.from = from;
    this.to = to;
  }
}

export class QueueValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "QueueValidationError";
  }
}

const ALLOWED_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ["running", "cancelled"],
  failed: ["running", "cancelled"],
  running: ["completed", "failed", "dead", "queued"],
  completed: [],
  dead: [],
  cancelled: [],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertValidTransition(from: JobStatus, to: JobStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidQueueTransitionError(from, to);
  }
}

export interface IdempotencyKeyInput {
  repo: string;
  baseSha: string;
  headSha: string;
  benchmark?: string;
}

/**
 * Builds the canonical idempotency key per (repo, base_sha, head_sha, benchmark).
 */
export function buildJobIdempotencyKey(input: IdempotencyKeyInput): string {
  const repo = input.repo.trim();
  const baseSha = input.baseSha.trim();
  const headSha = input.headSha.trim();
  const benchmark = (input.benchmark ?? "all").trim() || "all";

  if (repo.length === 0 || baseSha.length === 0 || headSha.length === 0) {
    throw new QueueValidationError("repo, baseSha, and headSha must be non-empty");
  }
  return `${repo}:${baseSha}:${headSha}:${benchmark}`;
}

export interface BackoffOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Optional jitter fraction in [0, 0.5] and random sample in [0, 1). */
  jitterRatio?: number;
  randomSample?: number;
}

/**
 * Computes exponential retry backoff in milliseconds:
 * `min(maxBackoffMs, baseBackoffMs * 2^(attempts - 1))`, with optional bounded jitter.
 */
export function computeBackoffMs(attempts: number, options: BackoffOptions = {}): number {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new QueueValidationError(`attempts must be an integer >= 1, received ${attempts}`);
  }
  const base = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const max = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  if (base < 0 || max < base) {
    throw new QueueValidationError(`Invalid backoff bounds: base=${base}, max=${max}`);
  }

  const raw = Math.min(max, base * 2 ** (attempts - 1));
  const jitterRatio = options.jitterRatio ?? 0;
  if (jitterRatio <= 0) {
    return Math.round(raw);
  }
  const sample = Math.min(1, Math.max(0, options.randomSample ?? 0.5));
  const factor = 1 - jitterRatio + 2 * jitterRatio * sample;
  return Math.min(max, Math.max(0, Math.round(raw * factor)));
}

export interface FailureDecisionInput extends BackoffOptions {
  attempts: number;
  maxAttempts: number;
  permanent?: boolean;
  now?: Date;
}

export interface FailureDecision {
  nextStatus: "failed" | "dead";
  backoffMs: number;
  nextAvailableAt: Date;
}

/**
 * Pure state-machine decision for a failing running job:
 * retries with backoff if `attempts < maxAttempts`, otherwise moves to `dead`.
 */
export function decideFailureOutcome(input: FailureDecisionInput): FailureDecision {
  if (!Number.isInteger(input.attempts) || input.attempts < 1) {
    throw new QueueValidationError(`attempts must be >= 1, received ${input.attempts}`);
  }
  if (!Number.isInteger(input.maxAttempts) || input.maxAttempts < 1) {
    throw new QueueValidationError(`maxAttempts must be >= 1, received ${input.maxAttempts}`);
  }
  const now = input.now ?? new Date();

  if (input.permanent === true || input.attempts >= input.maxAttempts) {
    return {
      nextStatus: "dead",
      backoffMs: 0,
      nextAvailableAt: now,
    };
  }

  const backoffMs = computeBackoffMs(input.attempts, input);
  return {
    nextStatus: "failed",
    backoffMs,
    nextAvailableAt: new Date(now.getTime() + backoffMs),
  };
}
