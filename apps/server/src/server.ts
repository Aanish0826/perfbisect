import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadBaseEnvConfig, loadGitHubAppEnvConfig } from "@perfbisect/shared";
import pino from "pino";
import {
  PgApiReadStore,
  buildApiServer,
  registerApiRoutes,
  registerStaticDashboard,
} from "./api/index.js";
import { createDbConnection } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { GitService } from "./git/git-service.js";
import { InstallationTokenManager } from "./github/auth.js";
import { OctokitGitHubClient } from "./github/octokit-client.js";
import { PgDeliveryStore, buildWebhookServer } from "./github/webhook.js";
import { PgJobQueue } from "./queue/pg-queue.js";
import { JobWorker } from "./queue/worker.js";
import { DockerRunner } from "./runner/docker-runner.js";
import { FakeRunner } from "./runner/fake-runner.js";
import { LocalRunner } from "./runner/local-runner.js";

function resolveRepoSubdir(...segments: string[]): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "..", "..", "..", ...segments);
}

/** Starts only the read-only `/api/*` server and static SPA dashboard against Postgres (no GitHub App secrets required). */
export async function startApiOnlyServer(): Promise<void> {
  const env = loadBaseEnvConfig(process.env);
  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to start the PerfBisect API server");
  }
  const logger = pino({
    level: env.LOG_LEVEL,
    redact: {
      paths: ["token", "secret", "privateKey", "authorization", "*.token", "*.secret"],
      remove: true,
    },
  });

  const dbConn = createDbConnection(env.DATABASE_URL);
  await runMigrations(dbConn.pool);

  const app = buildApiServer({
    store: new PgApiReadStore(dbConn.db),
    ...(env.ADMIN_TOKEN !== undefined ? { adminToken: env.ADMIN_TOKEN } : {}),
    publicDemoRepos: env.PUBLIC_DEMO_REPOS,
    dashboardBaseUrl: env.DASHBOARD_BASE_URL,
    publishedEvalDir: resolveRepoSubdir("eval-results", "published"),
    webDistDir: resolveRepoSubdir("apps", "web", "dist"),
    logger,
  });

  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info({ host: env.HOST, port: env.PORT, apiOnly: true }, "PerfBisect API server listening");

  const shutdown = async (): Promise<void> => {
    logger.info("Shutting down PerfBisect API server");
    await app.close();
    await dbConn.close();
  };

  process.on("SIGTERM", () => {
    void shutdown();
  });
  process.on("SIGINT", () => {
    void shutdown();
  });
}

/** Starts the PerfBisect GitHub App webhook server and Postgres job worker. */
export async function startServer(): Promise<void> {
  const env = loadGitHubAppEnvConfig(process.env);
  const logger = pino({
    level: env.LOG_LEVEL,
    redact: {
      paths: ["token", "secret", "privateKey", "authorization", "*.token", "*.secret"],
      remove: true,
    },
  });

  const dbConn = createDbConnection(env.DATABASE_URL);
  await runMigrations(dbConn.pool);

  const tokenManager = new InstallationTokenManager({
    appId: env.GITHUB_APP_ID,
    privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH,
    logger,
  });
  const githubClient = new OctokitGitHubClient(tokenManager, logger);
  const gitService = new GitService({
    worktreeRoot: env.WORKTREE_ROOT,
    logger,
  });
  const queue = new PgJobQueue(dbConn.pool);
  const deliveryStore = new PgDeliveryStore(dbConn.pool);

  const runnerFactory = (kind: "docker" | "local" | "fake") => {
    if (kind === "local") return new LocalRunner({ logger });
    if (kind === "fake") return new FakeRunner();
    return new DockerRunner({
      dockerBin: env.DOCKER_BIN,
      limits: {
        memoryMb: env.RUNNER_MEMORY_MB,
        cpus: env.RUNNER_CPUS,
        pidsLimit: env.RUNNER_PIDS_LIMIT,
      },
      defaultTimeoutMs: env.RUNNER_TIMEOUT_MS,
      maxOutputBytes: env.RUNNER_MAX_OUTPUT_BYTES,
    });
  };

  const worker = new JobWorker({
    queue,
    db: dbConn.db,
    gitService,
    runnerFactory,
    workerId: `worker-${process.pid}`,
    githubClient,
    dashboardBaseUrl: env.DASHBOARD_BASE_URL,
    maxConcurrentPerInstall: env.MAX_CONCURRENT_JOBS_PER_INSTALL,
    maxBisectCommits: env.MAX_BISECT_COMMITS,
    bisectMaxExtraRounds: env.BISECT_MAX_EXTRA_ROUNDS,
    ...(env.BISECT_MAX_PROBES !== undefined ? { bisectMaxProbes: env.BISECT_MAX_PROBES } : {}),
    logger,
  });

  const app = buildWebhookServer({
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    deliveryStore,
    queue,
    githubClient,
    gitService,
    mirrorRoot: path.resolve(env.MIRROR_ROOT),
    db: dbConn.db,
    runnerType: env.PERFBISECT_UNSAFE_LOCAL ? "local" : "docker",
    dashboardBaseUrl: env.DASHBOARD_BASE_URL,
    logger,
  });

  registerApiRoutes(app, {
    store: new PgApiReadStore(dbConn.db),
    ...(env.ADMIN_TOKEN !== undefined ? { adminToken: env.ADMIN_TOKEN } : {}),
    publicDemoRepos: env.PUBLIC_DEMO_REPOS,
    dashboardBaseUrl: env.DASHBOARD_BASE_URL,
    publishedEvalDir: resolveRepoSubdir("eval-results", "published"),
    logger,
  });
  registerStaticDashboard(app, {
    webDistDir: resolveRepoSubdir("apps", "web", "dist"),
    logger,
  });

  worker.start();
  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info({ host: env.HOST, port: env.PORT }, "PerfBisect server listening");

  const shutdown = async (): Promise<void> => {
    logger.info("Shutting down PerfBisect server");
    await app.close();
    await worker.stop();
    await dbConn.close();
  };

  process.on("SIGTERM", () => {
    void shutdown();
  });
  process.on("SIGINT", () => {
    void shutdown();
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const entry = process.argv.includes("--api-only") ? startApiOnlyServer : startServer;
  void entry().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
