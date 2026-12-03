import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { readLatestPublishedEvaluation } from "./evaluation-reader.js";
import {
  ApiValidationError,
  InMemoryIpRateLimiter,
  applySecurityHeaders,
  isAuthorizedAdminRequest,
  isPublicDemoRepo,
  resolveAllowedCorsOrigin,
  validateBenchmarkQuery,
  validatePrNumber,
  validateRepoSegment,
} from "./security.js";
import type { ApiReadStore, Visibility } from "./store.js";

export const DEFAULT_MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface ApiDependencies {
  store?: ApiReadStore;
  adminToken?: string;
  publicDemoRepos: readonly string[];
  dashboardBaseUrl?: string;
  publishedEvalDir: string;
  maxResponseBytes?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  rateLimitNowMs?: () => number;
  logger?: Logger;
}

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

/**
 * Registers the read-only `/api/*` dashboard endpoints with fail-closed admin bearer auth,
 * `PUBLIC_DEMO_REPOS` filtering, per-IP rate limiting, strict CORS, security headers,
 * and response size enforcement.
 */
export function registerApiRoutes(app: FastifyInstance, deps: ApiDependencies): void {
  const allowedOrigin = resolveAllowedCorsOrigin(deps.dashboardBaseUrl);
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_API_RESPONSE_BYTES;
  const limiter = new InMemoryIpRateLimiter({
    ...(deps.rateLimitMaxRequests !== undefined ? { maxRequests: deps.rateLimitMaxRequests } : {}),
    ...(deps.rateLimitWindowMs !== undefined ? { windowMs: deps.rateLimitWindowMs } : {}),
    ...(deps.rateLimitNowMs !== undefined ? { nowMs: deps.rateLimitNowMs } : {}),
  });

  app.register(
    (apiScope, _opts, done) => {
      apiScope.addHook("onRequest", async (request, reply) => {
        applySecurityHeaders(reply);

        const rawOrigin = request.headers.origin;
        const origin = typeof rawOrigin === "string" ? rawOrigin : undefined;
        if (origin !== undefined) {
          if (allowedOrigin !== null && origin === allowedOrigin) {
            void reply.header("Access-Control-Allow-Origin", allowedOrigin);
            void reply.header("Vary", "Origin");
            void reply.header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
            void reply.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
          } else if (request.method === "OPTIONS") {
            return await reply.code(403).send({ error: "CORS origin not allowed" });
          }
        }

        if (request.method === "OPTIONS") {
          return await reply.code(204).send();
        }

        if (request.method !== "GET" && request.method !== "HEAD") {
          return await reply.code(405).send({ error: "API is read-only (GET/HEAD only)" });
        }

        const rate = limiter.check(request.ip || "unknown");
        if (!rate.allowed) {
          void reply.header("Retry-After", String(rate.retryAfterSec));
          return await reply.code(429).send({ error: "Rate limit exceeded" });
        }
      });

      apiScope.addHook("onSend", async (_request, reply, payload) => {
        const size =
          typeof payload === "string"
            ? Buffer.byteLength(payload, "utf8")
            : Buffer.isBuffer(payload)
              ? payload.length
              : 0;

        if (size > maxResponseBytes) {
          reply.code(413);
          void reply.header("Content-Type", "application/json; charset=utf-8");
          return JSON.stringify({ error: "Response size limit exceeded" });
        }
        return await Promise.resolve(payload);
      });

      const resolveRepoVisibility = (
        owner: string,
        name: string,
        authHeader: string | string[] | undefined,
      ): { isAdmin: boolean; allowed: boolean; visibility: Visibility } => {
        const isAdmin = isAuthorizedAdminRequest(authHeader, deps.adminToken);
        if (isAdmin) {
          return { isAdmin: true, allowed: true, visibility: { kind: "all" } };
        }
        return {
          isAdmin: false,
          allowed: isPublicDemoRepo(`${owner}/${name}`, deps.publicDemoRepos),
          visibility: { kind: "only", names: deps.publicDemoRepos },
        };
      };

      apiScope.get("/health", async () => {
        await Promise.resolve();
        return {
          status: "ok",
          databaseConfigured: deps.store !== undefined,
          publicDemoReposCount: deps.publicDemoRepos.length,
        };
      });

      apiScope.get("/overview", async (request, reply) => {
        if (deps.store === undefined) {
          return await reply.code(503).send({ error: "Database not configured" });
        }
        const { isAdmin, visibility } = resolveRepoVisibility(
          "",
          "",
          request.headers.authorization,
        );
        const repositories = await deps.store.listRepositories(visibility);
        return {
          repositories,
          authenticated: isAdmin,
          publicDemoOnly: !isAdmin,
        };
      });

      apiScope.get<{ Params: { owner: string; name: string } }>(
        "/repos/:owner/:name/pulls",
        async (request, reply) => {
          if (deps.store === undefined) {
            return await reply.code(503).send({ error: "Database not configured" });
          }
          let owner: string;
          let name: string;
          try {
            owner = validateRepoSegment(request.params.owner, "owner");
            name = validateRepoSegment(request.params.name, "name");
          } catch (err) {
            return await reply
              .code(400)
              .send({ error: err instanceof Error ? err.message : "Invalid repo" });
          }

          const { allowed, visibility } = resolveRepoVisibility(
            owner,
            name,
            request.headers.authorization,
          );
          if (!allowed) {
            return await reply.code(401).send({ error: "Unauthorized" });
          }

          const pulls = await deps.store.listPullRequests(owner, name, visibility);
          if (pulls === null) {
            return await reply.code(404).send({ error: "Repository not found" });
          }
          return {
            repository: { owner, name, fullName: `${owner}/${name}` },
            pulls,
          };
        },
      );

      apiScope.get<{ Params: { owner: string; name: string; number: string } }>(
        "/repos/:owner/:name/pulls/:number",
        async (request, reply) => {
          if (deps.store === undefined) {
            return await reply.code(503).send({ error: "Database not configured" });
          }
          let owner: string;
          let name: string;
          let prNumber: number;
          try {
            owner = validateRepoSegment(request.params.owner, "owner");
            name = validateRepoSegment(request.params.name, "name");
            prNumber = validatePrNumber(request.params.number);
          } catch (err) {
            return await reply
              .code(400)
              .send({ error: err instanceof Error ? err.message : "Invalid parameters" });
          }

          const { allowed, visibility } = resolveRepoVisibility(
            owner,
            name,
            request.headers.authorization,
          );
          if (!allowed) {
            return await reply.code(401).send({ error: "Unauthorized" });
          }

          const detail = await deps.store.getPullRequestDetail(owner, name, prNumber, visibility);
          if (detail === null) {
            return await reply.code(404).send({ error: "Pull request not found" });
          }
          return detail;
        },
      );

      apiScope.get<{
        Params: { owner: string; name: string };
        Querystring: { benchmark?: string };
      }>("/repos/:owner/:name/history", async (request, reply) => {
        if (deps.store === undefined) {
          return await reply.code(503).send({ error: "Database not configured" });
        }
        let owner: string;
        let name: string;
        let benchmark: string | undefined;
        try {
          owner = validateRepoSegment(request.params.owner, "owner");
          name = validateRepoSegment(request.params.name, "name");
          benchmark = validateBenchmarkQuery(request.query.benchmark);
        } catch (err) {
          return await reply
            .code(400)
            .send({ error: err instanceof Error ? err.message : "Invalid parameters" });
        }

        const { allowed, visibility } = resolveRepoVisibility(
          owner,
          name,
          request.headers.authorization,
        );
        if (!allowed) {
          return await reply.code(401).send({ error: "Unauthorized" });
        }

        const history = await deps.store.getRepoHistory(owner, name, visibility, benchmark);
        if (history === null) {
          return await reply.code(404).send({ error: "Repository not found" });
        }
        return history;
      });

      apiScope.get("/evaluation", async (_request, reply) => {
        try {
          return await readLatestPublishedEvaluation(deps.publishedEvalDir);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          deps.logger?.error({ err: msg }, "Failed to read published evaluation");
          return await reply.code(500).send({ error: "Failed to read evaluation results" });
        }
      });

      apiScope.setNotFoundHandler(async (_request, reply) => {
        applySecurityHeaders(reply);
        return await reply.code(404).send({ error: "API endpoint not found" });
      });

      apiScope.setErrorHandler(async (error, _request, reply) => {
        applySecurityHeaders(reply);
        if (error instanceof ApiValidationError) {
          return await reply.code(400).send({ error: error.message });
        }
        const msg = error instanceof Error ? error.message : String(error);
        deps.logger?.error({ err: msg }, "Unhandled API error");
        return await reply.code(500).send({ error: "Internal server error" });
      });

      done();
    },
    { prefix: "/api" },
  );
}

/**
 * Registers static asset serving and SPA fallback (`index.html`) for the built
 * React dashboard (`apps/web/dist`), never intercepting `/api/*` or `/webhook`.
 */
export function registerStaticDashboard(
  app: FastifyInstance,
  options: { webDistDir: string; logger?: Logger },
): void {
  const resolvedDist = path.resolve(options.webDistDir);
  const indexHtmlPath = path.join(resolvedDist, "index.html");

  app.setNotFoundHandler(async (request, reply) => {
    applySecurityHeaders(reply);

    const urlPath = (request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
    if (
      urlPath === "webhook" ||
      urlPath === "api" ||
      urlPath.startsWith("api/") ||
      (request.method !== "GET" && request.method !== "HEAD")
    ) {
      return await reply.code(404).send({ error: "Not found" });
    }

    if (!existsSync(indexHtmlPath)) {
      return await reply
        .code(404)
        .send({ error: "Dashboard static bundle not built (run npm run build:web)" });
    }

    const candidateRel = urlPath === "" ? "index.html" : urlPath;
    const candidateAbs = path.resolve(resolvedDist, candidateRel);
    const isInsideDist =
      candidateAbs === resolvedDist || candidateAbs.startsWith(`${resolvedDist}${path.sep}`);

    if (isInsideDist && existsSync(candidateAbs)) {
      try {
        const info = await stat(candidateAbs);
        if (info.isFile()) {
          const ext = path.extname(candidateAbs).toLowerCase();
          const mime = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";
          const isImmutableAsset = candidateRel.startsWith("assets/");
          const cacheControl =
            candidateRel === "index.html"
              ? "no-cache"
              : isImmutableAsset
                ? "public, max-age=31536000, immutable"
                : "public, max-age=3600";
          const contents = await readFile(candidateAbs);
          void reply.header("Content-Type", mime);
          void reply.header("Cache-Control", cacheControl);
          return await reply.code(200).send(contents);
        }
      } catch (err) {
        options.logger?.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Failed to serve static asset; falling back to SPA index",
        );
      }
    }

    const html = await readFile(indexHtmlPath);
    void reply.header("Content-Type", "text/html; charset=utf-8");
    void reply.header("Cache-Control", "no-cache");
    return await reply.code(200).send(html);
  });
}

/** Builds a standalone Fastify server for `/api/*` and optional static SPA serving (for tests and `--api-only`). */
export function buildApiServer(deps: ApiDependencies & { webDistDir?: string }): FastifyInstance {
  const app = Fastify({ logger: false });
  app.get("/healthz", async () => {
    await Promise.resolve();
    return { status: "ok" };
  });
  registerApiRoutes(app, deps);
  if (deps.webDistDir !== undefined) {
    registerStaticDashboard(app, {
      webDistDir: deps.webDistDir,
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    });
  }
  return app;
}
