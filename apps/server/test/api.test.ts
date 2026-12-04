import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildApiServer,
  findRepoRoot,
  readLatestPublishedEvaluation,
  resolvePublishedEvalDir,
  sanitizePublicErrorText,
  type ApiReadStore,
  type Visibility,
} from "../src/api/index.js";
import type {
  ApiHistoryResponse,
  ApiPullRequestDetail,
  ApiPullRequestSummary,
  ApiRepositoryOverview,
} from "../src/api/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const SENSITIVE_REPO_PATH = "D:\\secrets\\perfbisect-mirrors\\private-secret.git";
const SENSITIVE_INSTALL_TOKEN = "ghs_LEAK_GUARD_INSTALL_TOKEN_9988";
const SENSITIVE_WEBHOOK_SECRET = "whsec_TOP_SECRET_DO_NOT_LEAK_777";
const TEST_ADMIN_TOKEN = "admin_secret_token_for_api_tests_1234";

function makeFixtureStore(): ApiReadStore {
  const repos: ApiRepositoryOverview[] = [
    {
      owner: "public",
      name: "demo",
      fullName: "public/demo",
      defaultBranch: "main",
      isPublicDemo: true,
      prCount: 1,
      latestVerdict: "regression",
      latestPrNumber: 1,
      updatedAt: "2026-12-03T00:00:00.000Z",
    },
    {
      owner: "private",
      name: "secret-repo",
      fullName: "private/secret-repo",
      defaultBranch: "main",
      isPublicDemo: false,
      prCount: 2,
      latestVerdict: "no_change",
      latestPrNumber: 4,
      updatedAt: "2026-12-03T01:00:00.000Z",
    },
  ];

  const makePrList = (fullName: string): ApiPullRequestSummary[] => [
    {
      prNumber: 1,
      baseBranch: "main",
      headBranch: "feat/slowdown",
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      shortBaseSha: "1111111",
      shortHeadSha: "2222222",
      isFork: false,
      state: "open",
      latestVerdict: fullName === "public/demo" ? "regression" : "no_change",
      benchmarkCount: 1,
      bisectStatus: fullName === "public/demo" ? "culprit_found" : null,
      culpritShortSha: fullName === "public/demo" ? "2222222" : null,
      jobStatus: "completed",
      updatedAt: "2026-12-03T00:00:00.000Z",
    },
  ];

  const makeDetail = (owner: string, name: string, prNumber: number): ApiPullRequestDetail => ({
    repository: {
      owner,
      name,
      fullName: `${owner}/${name}`,
      defaultBranch: "main",
      isPublicDemo: owner === "public",
    },
    pullRequest: {
      prNumber,
      baseBranch: "main",
      headBranch: "feat/slowdown",
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      shortBaseSha: "1111111",
      shortHeadSha: "2222222",
      isFork: false,
      state: "open",
      updatedAt: "2026-12-03T00:00:00.000Z",
    },
    comparisons: [
      {
        benchmarkName: "sort_seeded_array",
        unit: "ms",
        direction: "lower_is_better",
        baseMedian: 20.0,
        headMedian: 26.0,
        changePct: 30.0,
        ciLowerPct: 24.5,
        ciUpperPct: 35.5,
        pValue: 0.0001,
        adjustedPValue: 0.0001,
        verdict: "regression",
        alpha: 0.01,
        thresholdPct: 5,
        createdAt: "2026-12-03T00:00:00.000Z",
      },
    ],
    samples: [
      {
        benchmarkName: "sort_seeded_array",
        unit: "ms",
        direction: "lower_is_better",
        baseSamples: [19.8, 20.0, 20.1, 20.2, 19.9],
        headSamples: [25.7, 26.0, 26.2, 26.1, 25.9],
        baseMedian: 20.0,
        headMedian: 26.0,
      },
    ],
    fingerprint: {
      os: "linux",
      arch: "x64",
      cpuModel: "Fixture CPU",
      cpuCores: 4,
      runnerType: "docker",
      image: "node:20-bookworm-slim",
      containerLimits: { cpus: 1, memoryMb: 512, pidsLimit: 64 },
    },
    bisect: {
      status: "culprit_found",
      inconclusiveReason: null,
      totalCommitsInRange: 4,
      bisectedCommitsCount: 4,
      truncatedToNewest: false,
      probesUsed: 3,
      probeBudget: 5,
      culpritSha: "2222222222222222222222222222222222222222",
      shortCulpritSha: "2222222",
      culpritAuthorName: "Demo Dev",
      culpritMessage: "feat: slowdown",
      culpritBenchmarkName: "sort_seeded_array",
      culpritUnit: "ms",
      culpritBaseMedian: 20.0,
      culpritHeadMedian: 26.0,
      culpritChangePct: 30.0,
      culpritCiLowerPct: 24.5,
      culpritCiUpperPct: 35.5,
      culpritAdjustedPValue: 0.0001,
      confidenceNote: "Interleaved fixture result",
      createdAt: "2026-12-03T00:05:00.000Z",
      probes: [
        {
          probeOrder: 1,
          commitIndex: 3,
          candidateSha: "2222222222222222222222222222222222222222",
          shortSha: "2222222",
          authorName: "Demo Dev",
          message: "feat: slowdown",
          benchmarkName: "sort_seeded_array",
          unit: "ms",
          baseMedian: 20.0,
          candidateMedian: 26.0,
          changePct: 30.0,
          ciLowerPct: 24.5,
          ciUpperPct: 35.5,
          adjustedPValue: 0.0001,
          verdict: "regression",
          borderline: false,
          extraRounds: 0,
          fromCache: false,
        },
      ],
    },
    jobs: [
      {
        id: "1",
        jobType: "compare",
        status: "completed",
        attempts: 1,
        maxAttempts: 3,
        lastError: sanitizePublicErrorText(
          `git error at ${SENSITIVE_REPO_PATH} token=${SENSITIVE_INSTALL_TOKEN}`,
        ),
        createdAt: "2026-12-03T00:00:00.000Z",
        startedAt: "2026-12-03T00:00:01.000Z",
        completedAt: "2026-12-03T00:01:00.000Z",
        updatedAt: "2026-12-03T00:01:00.000Z",
      },
    ],
  });

  const makeHistory = (owner: string, name: string, benchmark?: string): ApiHistoryResponse => ({
    repository: { owner, name, fullName: `${owner}/${name}` },
    benchmark: benchmark ?? "sort_seeded_array",
    availableBenchmarks: ["sort_seeded_array"],
    points: [
      {
        sha: "1111111111111111111111111111111111111111",
        shortSha: "1111111",
        message: "baseline",
        authorName: "Demo Dev",
        committedAt: "2026-12-03T00:00:00.000Z",
        benchmarkName: "sort_seeded_array",
        unit: "ms",
        direction: "lower_is_better",
        median: 20.0,
        baseMedian: null,
        changePct: null,
        ciLowerPct: null,
        ciUpperPct: null,
        adjustedPValue: null,
        verdict: null,
      },
      {
        sha: "2222222222222222222222222222222222222222",
        shortSha: "2222222",
        message: "slowdown",
        authorName: "Demo Dev",
        committedAt: "2026-12-03T00:05:00.000Z",
        benchmarkName: "sort_seeded_array",
        unit: "ms",
        direction: "lower_is_better",
        median: 26.0,
        baseMedian: 20.0,
        changePct: 30.0,
        ciLowerPct: 24.5,
        ciUpperPct: 35.5,
        adjustedPValue: 0.0001,
        verdict: "regression",
      },
    ],
  });

  const isAllowed = (fullName: string, visibility: Visibility): boolean => {
    if (!repos.some((r) => r.fullName === fullName)) return false;
    if (visibility.kind === "all") return true;
    const set = new Set(visibility.names.map((n) => n.toLowerCase()));
    return set.has(fullName.toLowerCase());
  };

  return {
    listRepositories: async (visibility) => {
      await Promise.resolve();
      if (visibility.kind === "all") return repos;
      const set = new Set(visibility.names.map((n) => n.toLowerCase()));
      return repos.filter((r) => set.has(r.fullName.toLowerCase()));
    },
    listPullRequests: async (owner, name, visibility) => {
      await Promise.resolve();
      const fullName = `${owner}/${name}`;
      if (!isAllowed(fullName, visibility)) return null;
      return makePrList(fullName);
    },
    getPullRequestDetail: async (owner, name, prNumber, visibility) => {
      await Promise.resolve();
      const fullName = `${owner}/${name}`;
      if (!isAllowed(fullName, visibility) || prNumber !== 1) return null;
      return makeDetail(owner, name, prNumber);
    },
    getRepoHistory: async (owner, name, visibility, benchmark) => {
      await Promise.resolve();
      const fullName = `${owner}/${name}`;
      if (!isAllowed(fullName, visibility)) return null;
      return makeHistory(owner, name, benchmark);
    },
  };
}

describe("Read-only API routes, auth, security headers, CORS, rate limiting, and redaction", () => {
  it("enforces fail-closed auth on private repos while allowing PUBLIC_DEMO_REPOS", async () => {
    const evalDir = await makeTempDir("pb-api-eval-empty-");
    const app = buildApiServer({
      store: makeFixtureStore(),
      adminToken: TEST_ADMIN_TOKEN,
      publicDemoRepos: ["public/demo"],
      dashboardBaseUrl: "http://localhost:5173",
      publishedEvalDir: evalDir,
    });

    // 1. /api/health returns security headers
    const healthRes = await app.inject({ method: "GET", url: "/api/health" });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(healthRes.headers["x-frame-options"]).toBe("DENY");
    expect(healthRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(healthRes.headers["content-security-policy"]).toContain("default-src 'self'");

    // 2. Unauthenticated /api/overview exposes only public/demo, never private/secret-repo
    const ovAnon = await app.inject({ method: "GET", url: "/api/overview" });
    expect(ovAnon.statusCode).toBe(200);
    const ovAnonJson = ovAnon.json<{
      repositories: ApiRepositoryOverview[];
      publicDemoOnly: boolean;
    }>();
    expect(ovAnonJson.publicDemoOnly).toBe(true);
    expect(ovAnonJson.repositories.map((r) => r.fullName)).toEqual(["public/demo"]);
    expect(ovAnon.payload).not.toContain("private/secret-repo");

    // 3. Authenticated /api/overview exposes all repos
    const ovAdmin = await app.inject({
      method: "GET",
      url: "/api/overview",
      headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    expect(ovAdmin.statusCode).toBe(200);
    expect(
      ovAdmin.json<{ repositories: ApiRepositoryOverview[] }>().repositories.map((r) => r.fullName),
    ).toEqual(["public/demo", "private/secret-repo"]);

    // 4. Private repo routes deny unauthenticated or wrong-token callers (401)
    for (const url of [
      "/api/repos/private/secret-repo/pulls",
      "/api/repos/private/secret-repo/pulls/1",
      "/api/repos/private/secret-repo/history?benchmark=sort_seeded_array",
    ]) {
      const denied = await app.inject({ method: "GET", url });
      expect(denied.statusCode).toBe(401);

      const badToken = await app.inject({
        method: "GET",
        url,
        headers: { authorization: "Bearer wrong-token" },
      });
      expect(badToken.statusCode).toBe(401);

      const allowed = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.payload).not.toContain(SENSITIVE_REPO_PATH);
      expect(allowed.payload).not.toContain(SENSITIVE_INSTALL_TOKEN);
      expect(allowed.payload).not.toContain(SENSITIVE_WEBHOOK_SECRET);
      expect(allowed.payload).not.toContain(TEST_ADMIN_TOKEN);
    }

    // 5. Public repo routes work without auth and never leak secrets/paths
    for (const url of [
      "/api/repos/public/demo/pulls",
      "/api/repos/public/demo/pulls/1",
      "/api/repos/public/demo/history",
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.payload).not.toContain(SENSITIVE_REPO_PATH);
      expect(res.payload).not.toContain(SENSITIVE_INSTALL_TOKEN);
      expect(res.payload).not.toContain(SENSITIVE_WEBHOOK_SECRET);
      expect(res.payload).not.toContain(TEST_ADMIN_TOKEN);
    }

    await app.close();
  });

  it("fails closed when ADMIN_TOKEN is unset and rejects invalid inputs and write methods", async () => {
    const evalDir = await makeTempDir("pb-api-eval-failclosed-");
    const app = buildApiServer({
      store: makeFixtureStore(),
      publicDemoRepos: [],
      dashboardBaseUrl: "http://localhost:5173",
      publishedEvalDir: evalDir,
    });

    // Even if client sends a Bearer token, unset ADMIN_TOKEN must fail closed
    const denied = await app.inject({
      method: "GET",
      url: "/api/repos/public/demo/pulls",
      headers: { authorization: "Bearer anything" },
    });
    expect(denied.statusCode).toBe(401);

    const ov = await app.inject({ method: "GET", url: "/api/overview" });
    expect(ov.statusCode).toBe(200);
    expect(ov.json<{ repositories: unknown[] }>().repositories).toEqual([]);

    // Parameter validation errors -> 400
    expect(
      (await app.inject({ method: "GET", url: "/api/repos/public/demo/pulls/abc" })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "GET", url: "/api/repos/public/demo/pulls/0" })).statusCode,
    ).toBe(400);
    expect([400, 404]).toContain(
      (await app.inject({ method: "GET", url: "/api/repos/%2e%2e/demo/pulls" })).statusCode,
    );
    expect(
      (await app.inject({ method: "GET", url: "/api/repos/bad$owner/demo/pulls" })).statusCode,
    ).toBe(400);

    // Non-GET/HEAD -> 405
    expect((await app.inject({ method: "POST", url: "/api/health" })).statusCode).toBe(405);

    await app.close();
  });

  it("reads /api/evaluation directly from JSONL files (not REPORT.md), and enforces CORS, rate limit, size limit, and SPA serving", async () => {
    const evalDir = await makeTempDir("pb-api-eval-pub-");
    const runDir = path.join(evalDir, "docker-pub-1");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(runDir, "metadata.json"),
      JSON.stringify({
        runId: "docker-pub-1",
        mode: "docker",
        seed: 2026,
        createdAt: "2026-12-03T00:00:00.000Z",
        updatedAt: "2026-12-03T01:00:00.000Z",
        gitCommit: "8493cb60c842",
        nodeVersion: "v20.20.2",
        dockerImage: "node:20-bookworm-slim",
        dockerImageDigest: "sha256:abc",
        fingerprint: {
          os: "linux",
          arch: "x64",
          cpuModel: "Test CPU",
          cpuCores: 4,
          runnerType: "docker",
          image: "node:20-bookworm-slim",
          containerLimits: { cpus: 1, memoryMb: 512, pidsLimit: 64 },
        },
        config: {
          alpha: 0.01,
          thresholdPct: 5,
          samples: 20,
          warmup: 3,
          simulatedNoiseSource: "real Docker container execution",
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(runDir, "aa.jsonl"),
      `${JSON.stringify({
        trialKey: "aa:0",
        rawPRejected: false,
        decisionRejected: false,
        baseSamples: [10, 10.2, 9.9, 10.1, 9.8],
        headSamples: [10.1, 10.0, 9.9, 10.2, 9.8],
        cvBasePct: 1.58,
        cvHeadPct: 1.41,
      })}\n`,
      "utf8",
    );
    // Intentionally misleading REPORT.md to prove /api/evaluation reads JSONL, not markdown
    await writeFile(path.join(runDir, "REPORT.md"), "# Fake 99.9% report\n", "utf8");

    const webDist = await makeTempDir("pb-web-dist-");
    await mkdir(path.join(webDist, "assets"), { recursive: true });
    await writeFile(
      path.join(webDist, "index.html"),
      "<!doctype html><html><body>SPA</body></html>",
      "utf8",
    );
    await writeFile(path.join(webDist, "assets", "main.js"), "console.log('ok');", "utf8");

    const app = buildApiServer({
      store: makeFixtureStore(),
      publicDemoRepos: ["public/demo"],
      dashboardBaseUrl: "http://localhost:5173",
      publishedEvalDir: evalDir,
      webDistDir: webDist,
      rateLimitMaxRequests: 8,
      maxResponseBytes: 8192,
    });

    // 1. /api/evaluation returns parsed JSONL metrics
    const evalRes = await app.inject({ method: "GET", url: "/api/evaluation" });
    expect(evalRes.statusCode).toBe(200);
    const evalJson = evalRes.json<{
      available: boolean;
      runId: string;
      summary: { aa: { trials: number; decisionRejections: number }; seed: number };
    }>();
    expect(evalJson.available).toBe(true);
    expect(evalJson.runId).toBe("docker-pub-1");
    expect(evalJson.summary.seed).toBe(2026);
    expect(evalJson.summary.aa.trials).toBe(1);
    expect(evalJson.summary.aa.decisionRejections).toBe(0);
    expect(evalRes.payload).not.toContain("99.9%");

    // 2. Strict CORS checks
    const corsAllowed = await app.inject({
      method: "OPTIONS",
      url: "/api/health",
      headers: { origin: "http://localhost:5173" },
    });
    expect(corsAllowed.statusCode).toBe(204);
    expect(corsAllowed.headers["access-control-allow-origin"]).toBe("http://localhost:5173");

    const corsDenied = await app.inject({
      method: "OPTIONS",
      url: "/api/health",
      headers: { origin: "https://evil.example.com" },
    });
    expect(corsDenied.statusCode).toBe(403);
    expect(corsDenied.headers["access-control-allow-origin"]).toBeUndefined();

    // 3. Static asset + SPA fallback (never intercepting /api/*)
    const spaRes = await app.inject({ method: "GET", url: "/repos/public/demo/pulls/1" });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.headers["cache-control"]).toBe("no-cache");
    expect(spaRes.payload).toContain("SPA");

    const assetRes = await app.inject({ method: "GET", url: "/assets/main.js" });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.headers["cache-control"]).toContain("immutable");

    const apiMissing = await app.inject({ method: "GET", url: "/api/nonexistent" });
    expect(apiMissing.statusCode).toBe(404);
    expect(apiMissing.headers["content-type"]).toContain("application/json");

    // 4. Rate limit kicks in after 8 requests
    for (let i = 0; i < 6; i++) {
      await app.inject({ method: "GET", url: "/api/health" });
    }
    const limited = await app.inject({ method: "GET", url: "/api/health" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();

    await app.close();

    // 5. Response size limit returns 413
    const tinyApp = buildApiServer({
      store: makeFixtureStore(),
      publicDemoRepos: ["public/demo"],
      publishedEvalDir: evalDir,
      maxResponseBytes: 64,
    });
    const oversized = await tinyApp.inject({
      method: "GET",
      url: "/api/repos/public/demo/pulls/1",
    });
    expect(oversized.statusCode).toBe(413);
    await tinyApp.close();
  });

  it("reads a full temp published evaluation fixture, resolves EVAL_PUBLISHED_DIR independent of cwd, and reports missing files", async () => {
    const repoRoot = findRepoRoot();
    expect(path.basename(repoRoot)).toBe("perfbisect");

    // 1. Path resolution is independent of process.cwd()
    expect(resolvePublishedEvalDir(undefined, repoRoot)).toBe(
      path.resolve(repoRoot, "eval-results", "published"),
    );
    expect(resolvePublishedEvalDir("custom-eval/published", repoRoot)).toBe(
      path.resolve(repoRoot, "custom-eval", "published"),
    );
    const absOverride = path.join(os.tmpdir(), "abs-eval-published");
    expect(resolvePublishedEvalDir(absOverride, repoRoot)).toBe(path.normalize(absOverride));

    // 2. Full fixture published directory returns parsed run + searchedDir
    const evalDir = await makeTempDir("pb-eval-fixture-");
    const runDir = path.join(evalDir, "fixture-docker-v2");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(runDir, "metadata.json"),
      JSON.stringify({
        runId: "fixture-docker-v2",
        mode: "docker",
        seed: 4242,
        createdAt: "2026-12-03T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z",
        gitCommit: "abcdef123456",
        nodeVersion: "v24.13.1",
        dockerImage: "node:20-bookworm-slim",
        dockerImageDigest: "sha256:fixture",
        fingerprint: {
          os: "linux",
          arch: "x64",
          cpuModel: "Fixture CPU",
          cpuCores: 4,
          runnerType: "docker",
          image: "node:20-bookworm-slim",
          containerLimits: { cpus: 1, memoryMb: 512, pidsLimit: 64 },
        },
        config: {
          alpha: 0.01,
          thresholdPct: 5,
          samples: 20,
          warmup: 3,
          simulatedNoiseSource: "real Docker container execution",
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(runDir, "calibration.jsonl"),
      `${JSON.stringify({
        trialKey: "cal:10",
        nominalEffectPct: 10,
        measuredEffectPct: 10.4,
        baseSamples: [10, 10.1, 9.9, 10, 10.2],
        cvBasePct: 1.1,
      })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(runDir, "noise.jsonl"),
      `${JSON.stringify({
        trialKey: "noise:0",
        samples: [10.0, 10.1, 9.9, 10.0, 10.1],
        cvPct: 0.89,
      })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(runDir, "aa.jsonl"),
      `${JSON.stringify({
        trialKey: "aa:0",
        rawPRejected: false,
        decisionRejected: false,
        baseSamples: [10.0, 10.1, 9.9, 10.2, 10.0],
        headSamples: [10.1, 10.0, 9.9, 10.1, 10.0],
        cvBasePct: 1.1,
        cvHeadPct: 0.9,
      })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(runDir, "power.jsonl"),
      `${JSON.stringify({
        trialKey: "power:10:0",
        nominalEffectPct: 10,
        measuredEffectPct: 10.4,
        detected: true,
        changePct: 10.5,
        baseSamples: [10.0, 10.2, 9.9, 10.1, 10.0],
        cvBasePct: 1.1,
      })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(runDir, "bisect.jsonl"),
      `${JSON.stringify({
        trialKey: "bisect:8:0",
        length: 8,
        ceilLog2N: 3,
        outcome: "exact",
        probesUsed: 4,
      })}\n`,
      "utf8",
    );

    const loaded = await readLatestPublishedEvaluation(evalDir);
    expect(loaded.available).toBe(true);
    expect(loaded.runId).toBe("fixture-docker-v2");
    expect(loaded.searchedDir).toBe(evalDir);
    expect(loaded.emptyReason).toBeNull();
    expect(loaded.summary?.seed).toBe(4242);
    expect(loaded.summary?.aa?.trials).toBe(1);
    expect(loaded.summary?.power[0]?.measuredEffectPct).toBe(10.4);
    expect(loaded.summary?.minimumDetectableEffectPct).toBe(10.4);
    expect(loaded.summary?.bisect[0]?.exactCount).toBe(1);

    // 3. Missing metadata.json produces explicit searchedDir + missing-file diagnostics
    const missingMetaDir = await makeTempDir("pb-eval-missing-meta-");
    const partialRunDir = path.join(missingMetaDir, "docker-eval-v1");
    await mkdir(partialRunDir, { recursive: true });
    await writeFile(
      path.join(partialRunDir, "aa.jsonl"),
      `${JSON.stringify({
        trialKey: "aa:0",
        rawPRejected: false,
        decisionRejected: false,
        baseSamples: [10, 10.1],
        headSamples: [10, 10.2],
        cvBasePct: 0.7,
        cvHeadPct: 1.4,
      })}\n`,
      "utf8",
    );

    const app = buildApiServer({
      store: makeFixtureStore(),
      publicDemoRepos: ["public/demo"],
      publishedEvalDir: missingMetaDir,
    });
    const missingRes = await app.inject({ method: "GET", url: "/api/evaluation" });
    expect(missingRes.statusCode).toBe(200);
    const missingJson = missingRes.json<{
      available: boolean;
      searchedDir?: string;
      emptyReason?: string | null;
      runDiagnostics?: Array<{ runId: string; missingFiles: string[]; invalidFiles: string[] }>;
    }>();
    expect(missingJson.available).toBe(false);
    expect(missingJson.searchedDir).toBe(missingMetaDir);
    expect(missingJson.emptyReason).toContain(missingMetaDir);
    expect(missingJson.emptyReason).toContain("docker-eval-v1");
    expect(missingJson.emptyReason).toContain("metadata.json");
    expect(missingJson.runDiagnostics).toEqual([
      { runId: "docker-eval-v1", missingFiles: ["metadata.json"], invalidFiles: [] },
    ]);
    await app.close();

    // 4. Missing JSONL files when metadata.json exists reports which JSONL files were missing
    const noJsonlDir = await makeTempDir("pb-eval-no-jsonl-");
    const noJsonlRun = path.join(noJsonlDir, "empty-run");
    await mkdir(noJsonlRun, { recursive: true });
    await writeFile(
      path.join(noJsonlRun, "metadata.json"),
      JSON.stringify({
        runId: "empty-run",
        mode: "simulated",
        seed: 7,
        createdAt: "2026-12-04T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z",
        gitCommit: "abcdef",
        nodeVersion: "v24.0.0",
        dockerImage: "node:20-bookworm-slim",
        dockerImageDigest: "sha256:empty",
        fingerprint: {
          os: "linux",
          arch: "x64",
          cpuModel: "CPU",
          cpuCores: 2,
          runnerType: "fake",
        },
        config: {
          alpha: 0.01,
          thresholdPct: 5,
          samples: 10,
          warmup: 1,
          simulatedNoiseSource: "fixture",
        },
      }),
      "utf8",
    );
    const noJsonlRes = await readLatestPublishedEvaluation(noJsonlDir);
    expect(noJsonlRes.available).toBe(false);
    expect(noJsonlRes.searchedDir).toBe(noJsonlDir);
    expect(noJsonlRes.emptyReason).toContain("aa.jsonl");
    expect(noJsonlRes.runDiagnostics?.[0]?.missingFiles).toContain("aa.jsonl");

    // 5. Nonexistent directory states searched path clearly
    const missingRoot = path.join(missingMetaDir, "does-not-exist");
    const missingRootRes = await readLatestPublishedEvaluation(missingRoot);
    expect(missingRootRes.available).toBe(false);
    expect(missingRootRes.searchedDir).toBe(missingRoot);
    expect(missingRootRes.emptyReason).toContain(missingRoot);
  });
});
