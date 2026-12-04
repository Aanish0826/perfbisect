#!/usr/bin/env node
import { execFile as execFileCb } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { findRepoRoot } from "./api/evaluation-reader.js";
import { createDbConnection } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { upsertRepositoryAndPullRequest } from "./db/repository.js";
import { GitService } from "./git/git-service.js";
import { runBisectPipeline } from "./pipeline/bisect-pipeline.js";
import { runComparePipeline } from "./pipeline/compare-pipeline.js";
import { DockerRunner } from "./runner/docker-runner.js";
import { FakeRunner } from "./runner/fake-runner.js";

const execFileAsync = promisify(execFileCb);

export const DEV_DATABASE_NAME = "perfbisect";
export const DEMO_DATABASE_SUFFIX = "_demo";
const TEST_DATABASE_SUFFIX = "_test";
const VALID_PG_IDENTIFIER_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface DemoRepoMetadata {
  repoDir: string;
  c1: string;
  c2: string;
  c3: string;
  prMultiBranch: string;
  prMultiCommits: string[];
  prMultiBaseSha: string;
  prMultiCulpritSha: string;
  prMultiHeadSha: string;
}

export interface ParsedDemoSeedArgs {
  runner: "docker" | "fake";
  repoDir: string;
  repoFullName: string;
}

export class DemoSeedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DemoSeedError";
  }
}

/**
 * Permits seeding ONLY the dev database (`perfbisect`) or a dedicated `*_demo` database.
 * Refuses `_test` or any unrelated database name.
 */
export function assertSeedDatabaseName(databaseName: string): string {
  if (!databaseName || !VALID_PG_IDENTIFIER_REGEX.test(databaseName)) {
    throw new DemoSeedError(`Invalid database name "${databaseName}" in DATABASE_URL`);
  }
  if (databaseName.endsWith(TEST_DATABASE_SUFFIX)) {
    throw new DemoSeedError(
      `Refusing to seed test database "${databaseName}": demo:seed must never touch *_test databases`,
    );
  }
  if (databaseName !== DEV_DATABASE_NAME && !databaseName.endsWith(DEMO_DATABASE_SUFFIX)) {
    throw new DemoSeedError(
      `Refusing to seed database "${databaseName}": only "${DEV_DATABASE_NAME}" or databases ending in "${DEMO_DATABASE_SUFFIX}" are allowed`,
    );
  }
  return databaseName;
}

export function resolveSeedDatabaseUrl(rawUrl: string | undefined): {
  databaseName: string;
  databaseUrl: string;
} {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new DemoSeedError("DATABASE_URL is required to run npm run demo:seed");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DemoSeedError("DATABASE_URL is not a valid PostgreSQL URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new DemoSeedError("DATABASE_URL must use postgres:// or postgresql://");
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  assertSeedDatabaseName(dbName);
  return { databaseName: dbName, databaseUrl: parsed.toString() };
}

/**
 * Resolves the target demo git repo outside the main PerfBisect repository folder
 * (defaulting to `<repo-root>/../perfbisect-demo-repo`).
 */
export function resolveExternalDemoRepoDir(repoRoot: string, requestedDir?: string): string {
  const rootAbs = path.resolve(repoRoot);
  const candidate = requestedDir?.trim()
    ? path.resolve(requestedDir)
    : path.resolve(rootAbs, "..", "perfbisect-demo-repo");

  const normRoot = process.platform === "win32" ? rootAbs.toLowerCase() : rootAbs;
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  if (normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`)) {
    throw new DemoSeedError(
      `Demo repository directory "${candidate}" must be outside the PerfBisect project folder "${rootAbs}"`,
    );
  }
  return candidate;
}

export function parseDemoSeedArgs(argv: readonly string[], repoRoot: string): ParsedDemoSeedArgs {
  let runner: "docker" | "fake" = "docker";
  let requestedDir: string | undefined;
  let repoFullName = "demo/perfbisect-demo";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--runner") {
      const val = argv[++i];
      if (val !== "docker" && val !== "fake") {
        throw new DemoSeedError(`Invalid --runner "${String(val)}": expected docker or fake`);
      }
      runner = val;
    } else if (arg.startsWith("--runner=")) {
      const val = arg.slice("--runner=".length);
      if (val !== "docker" && val !== "fake") {
        throw new DemoSeedError(`Invalid --runner "${val}": expected docker or fake`);
      }
      runner = val;
    } else if (arg === "--repo-dir") {
      requestedDir = argv[++i];
      if (!requestedDir) throw new DemoSeedError("--repo-dir requires a path");
    } else if (arg === "--repo") {
      const val = argv[++i];
      if (!val || !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(val)) {
        throw new DemoSeedError(`Invalid --repo "${String(val)}": expected owner/name`);
      }
      repoFullName = val;
    } else {
      throw new DemoSeedError(
        `Unknown argument "${arg}". Usage: npm run demo:seed -- [--runner docker|fake] [--repo-dir <path>] [--repo owner/name]`,
      );
    }
  }

  return {
    runner,
    repoDir: resolveExternalDemoRepoDir(repoRoot, requestedDir),
    repoFullName,
  };
}

function loadDatabaseUrlFromDotEnvIfMissing(repoRoot: string): string | undefined {
  const existing = process.env["DATABASE_URL"];
  if (existing !== undefined && existing.trim().length > 0) {
    return existing;
  }
  const envPath = path.join(repoRoot, ".env");
  if (!existsSync(envPath)) return undefined;
  const raw = readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key !== "DATABASE_URL") continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

async function generateExternalDemoRepo(
  repoRoot: string,
  repoDir: string,
): Promise<DemoRepoMetadata> {
  if (existsSync(repoDir)) {
    const looksLikePreviousDemo =
      existsSync(path.join(repoDir, ".git")) && existsSync(path.join(repoDir, "perfbisect.yml"));
    if (!looksLikePreviousDemo) {
      throw new DemoSeedError(
        `Refusing to overwrite non-demo directory "${repoDir}". Remove it or pass --repo-dir <new-path>.`,
      );
    }
    await rm(repoDir, { recursive: true, force: true });
  }

  const scriptPath = path.join(repoRoot, "scripts", "make-demo-repo.mjs");
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, repoDir, "--json"], {
    cwd: repoRoot,
  });
  return JSON.parse(stdout.trim()) as DemoRepoMetadata;
}

export async function runDemoSeed(
  argv: readonly string[],
  options: { repoRoot?: string; stdout?: (line: string) => void } = {},
): Promise<void> {
  const stdout =
    options.stdout ??
    ((line: string) => {
      console.log(line);
    });
  const repoRoot = options.repoRoot ?? findRepoRoot();
  const parsedArgs = parseDemoSeedArgs(argv, repoRoot);
  const rawDbUrl = loadDatabaseUrlFromDotEnvIfMissing(repoRoot);
  const { databaseName, databaseUrl } = resolveSeedDatabaseUrl(rawDbUrl);

  const [owner, name] = parsedArgs.repoFullName.split("/") as [string, string];
  const demo = await generateExternalDemoRepo(repoRoot, parsedArgs.repoDir);

  const dbConn = createDbConnection(databaseUrl);
  try {
    await runMigrations(dbConn.pool);

    const pr1 = await upsertRepositoryAndPullRequest(dbConn.db, {
      githubRepoId: "900001",
      owner,
      name,
      fullName: parsedArgs.repoFullName,
      installationId: "900001",
      defaultBranch: "main",
      prNumber: 1,
      baseBranch: "main",
      headBranch: "refactor/array-cleanup",
      baseSha: demo.c1,
      headSha: demo.c2,
      isFork: false,
      state: "closed",
    });

    const pr2 = await upsertRepositoryAndPullRequest(dbConn.db, {
      githubRepoId: "900001",
      owner,
      name,
      fullName: parsedArgs.repoFullName,
      installationId: "900001",
      defaultBranch: "main",
      prNumber: 2,
      baseBranch: "main",
      headBranch: demo.prMultiBranch,
      baseSha: demo.c1,
      headSha: demo.prMultiHeadSha,
      isFork: false,
      state: "open",
    });

    await dbConn.db
      .updateTable("repositories")
      .set({ is_public_demo: true, updated_at: new Date() })
      .where("id", "=", pr1.repositoryId)
      .execute();

    const makeRunner = () => {
      if (parsedArgs.runner === "docker") {
        return new DockerRunner();
      }
      const multipliers: Record<string, number> = {
        [demo.c1]: 1.0,
        [demo.c2]: 1.0,
        [demo.c3]: 1.32,
      };
      demo.prMultiCommits.forEach((sha, idx) => {
        multipliers[sha] = idx >= 4 ? 1.32 : 1.0;
      });
      return new FakeRunner({
        benchmarks: [
          {
            name: "sort_seeded_array",
            unit: "ms",
            baseMedian: 10.5,
            direction: "lower_is_better",
            noiseStd: 0.45,
          },
        ],
        multipliersByCommit: multipliers,
      });
    };

    const gitService = new GitService();
    const runner = makeRunner();

    stdout(
      `Seeding database "${databaseName}" (${parsedArgs.repoFullName}) using runner="${parsedArgs.runner}" from ${demo.repoDir}...`,
    );

    const comparePr1 = await runComparePipeline({
      repoPath: demo.repoDir,
      repoFullName: parsedArgs.repoFullName,
      baseSha: demo.c1,
      headSha: demo.c2,
      gitService,
      runner,
      db: dbConn.db,
      pullRequestId: pr1.pullRequestId,
      githubRepoId: "900001",
      installationId: "900001",
    });
    stdout(`PR #1 (C1 -> C2): ${comparePr1.report.overallVerdict}`);

    const compareMain = await runComparePipeline({
      repoPath: demo.repoDir,
      repoFullName: parsedArgs.repoFullName,
      baseSha: demo.c1,
      headSha: demo.c3,
      gitService,
      runner,
      db: dbConn.db,
      githubRepoId: "900001",
      installationId: "900001",
    });
    stdout(`Main (C1 -> C3): ${compareMain.report.overallVerdict}`);

    const comparePr2 = await runComparePipeline({
      repoPath: demo.repoDir,
      repoFullName: parsedArgs.repoFullName,
      baseSha: demo.c1,
      headSha: demo.prMultiHeadSha,
      gitService,
      runner,
      db: dbConn.db,
      pullRequestId: pr2.pullRequestId,
      githubRepoId: "900001",
      installationId: "900001",
    });
    stdout(`PR #2 (C1 -> pr-multi): ${comparePr2.report.overallVerdict}`);

    const bisectPr2 = await runBisectPipeline({
      repoPath: demo.repoDir,
      repoFullName: parsedArgs.repoFullName,
      goodSha: demo.c1,
      badSha: demo.prMultiHeadSha,
      gitService,
      runner,
      db: dbConn.db,
      repositoryId: pr2.repositoryId,
      pullRequestId: pr2.pullRequestId,
      githubRepoId: "900001",
      installationId: "900001",
    });
    stdout(
      `PR #2 auto-bisect: ${bisectPr2.status}${
        bisectPr2.culprit ? ` (culprit=${bisectPr2.culprit.sha.slice(0, 7)})` : ""
      }`,
    );

    stdout("");
    stdout(`Done! Set PUBLIC_DEMO_REPOS=${parsedArgs.repoFullName} (or use ADMIN_TOKEN) and run:`);
    stdout("  npm run build");
    stdout("  npm run dev:api");
    stdout("  npm run dev:web");
  } finally {
    await dbConn.close();
  }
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
  void runDemoSeed(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
