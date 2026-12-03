import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply } from "fastify";

const REPO_SEGMENT_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

export class ApiValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ApiValidationError";
  }
}

export function validateRepoSegment(value: string, label: "owner" | "name"): string {
  const trimmed = value.trim();
  if (!REPO_SEGMENT_REGEX.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new ApiValidationError(`Invalid repository ${label}`);
  }
  return trimmed;
}

export function validatePrNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,8}$/.test(trimmed)) {
    throw new ApiValidationError("Invalid pull request number");
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ApiValidationError("Invalid pull request number");
  }
  return n;
}

export function validateBenchmarkQuery(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 128 || CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new ApiValidationError("Invalid benchmark name");
  }
  return trimmed;
}

/**
 * Verifies `Authorization: Bearer <token>` against `adminToken` in constant time
 * (hashing both inputs to 32-byte SHA-256 digests so length cannot leak).
 * Fails closed whenever `adminToken` is unset or empty.
 */
export function isAuthorizedAdminRequest(
  authorizationHeader: string | string[] | undefined,
  adminToken: string | undefined,
): boolean {
  if (!adminToken || adminToken.length === 0) {
    return false;
  }
  const scalar = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!scalar) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(scalar.trim());
  const providedToken = match?.[1]?.trim();
  if (!providedToken) {
    return false;
  }

  const expectedHash = createHash("sha256").update(adminToken, "utf8").digest();
  const providedHash = createHash("sha256").update(providedToken, "utf8").digest();
  return timingSafeEqual(providedHash, expectedHash);
}

export function isPublicDemoRepo(
  repoFullName: string,
  publicDemoRepos: readonly string[],
): boolean {
  const needle = repoFullName.trim().toLowerCase();
  return publicDemoRepos.some((entry) => entry.trim().toLowerCase() === needle);
}

export function resolveAllowedCorsOrigin(dashboardBaseUrl: string | undefined): string | null {
  if (!dashboardBaseUrl) return null;
  try {
    return new URL(dashboardBaseUrl).origin;
  } catch {
    return null;
  }
}

export function applySecurityHeaders(reply: FastifyReply): void {
  void reply.header("X-Content-Type-Options", "nosniff");
  void reply.header("X-Frame-Options", "DENY");
  void reply.header("Referrer-Policy", "no-referrer");
  void reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  void reply.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  );
}

/** Simple in-memory fixed-window per-IP rate limiter for read-only `/api` endpoints. */
export class InMemoryIpRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly nowMs: () => number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  public constructor(
    options: {
      maxRequests?: number;
      windowMs?: number;
      nowMs?: () => number;
    } = {},
  ) {
    this.maxRequests = options.maxRequests ?? 120;
    this.windowMs = options.windowMs ?? 60_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public check(ip: string): { allowed: boolean; retryAfterSec: number } {
    const now = this.nowMs();
    const existing = this.buckets.get(ip);

    if (existing === undefined || now >= existing.resetAt) {
      // Opportunistically prune stale buckets if map grows large.
      if (this.buckets.size > 5_000) {
        for (const [k, v] of this.buckets) {
          if (now >= v.resetAt) {
            this.buckets.delete(k);
          }
        }
      }
      this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing.count >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
}
