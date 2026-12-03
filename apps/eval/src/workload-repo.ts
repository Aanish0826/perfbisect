import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const BASE_WORKLOAD_PASSES = 10;
const BASE_ARRAY_LENGTH = 20_000;

async function execGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

/**
 * Produces deterministic `src/workload.mjs` source for a nominal slowdown percentage `effectPct`
 * (`0` = baseline, `2` = +2% extra work, `30` = +30% extra work) while preserving exact output contract.
 */
export function buildWorkloadSourceForEffect(effectPct: number, markerComment = ""): string {
  const totalPasses = BASE_WORKLOAD_PASSES * (1 + effectPct / 100);
  const fullPasses = Math.floor(totalPasses);
  const fractionalPass = totalPasses - fullPasses;
  const fractionalLength = Math.round(fractionalPass * BASE_ARRAY_LENGTH);

  return `${markerComment ? `// ${markerComment}\n` : ""}export const WORKLOAD_PASSES = ${fullPasses};
export const FRACTIONAL_SORT_LENGTH = ${fractionalLength};
const ARRAY_LENGTH = ${BASE_ARRAY_LENGTH};

function nextSeededInt(state) {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

function buildSeededArray(length) {
  const arr = new Int32Array(length);
  let seed = 0x12345678;
  for (let i = 0; i < length; i++) {
    seed = nextSeededInt(seed);
    arr[i] = seed;
  }
  return arr;
}

export function runWorkload() {
  const template = buildSeededArray(ARRAY_LENGTH);
  let checksum = 0;

  for (let pass = 0; pass < WORKLOAD_PASSES; pass++) {
    const copy = new Int32Array(template);
    copy.sort();
    checksum = (checksum + (copy[0] ?? 0) + (copy[copy.length - 1] ?? 0)) | 0;
  }

  if (FRACTIONAL_SORT_LENGTH > 0) {
    const partial = buildSeededArray(FRACTIONAL_SORT_LENGTH);
    partial.sort();
    checksum = (checksum + (partial[0] ?? 0) + (partial[partial.length - 1] ?? 0)) | 0;
  }

  return checksum;
}
`;
}

export interface GeneratedEvalRepo {
  repoDir: string;
  cleanup: () => Promise<void>;
}

/** Resolves the workspace `examples/demo-bench` template path. */
export function resolveDemoBenchTemplateDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "..", "..", "examples", "demo-bench");
}

/** Creates a temp git repo initialized from `examples/demo-bench` with custom `perfbisect.yml` overrides. */
export async function createEvalCompareRepo(params: {
  effectPct: number;
  samples: number;
  warmup: number;
  alpha: number;
  thresholdPct: number;
  image: string;
}): Promise<GeneratedEvalRepo & { baseSha: string; headSha: string }> {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), "perfbisect-eval-cmp-"));
  try {
    await cp(resolveDemoBenchTemplateDir(), repoDir, { recursive: true });
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      [
        "run: node bench.mjs",
        `samples: ${params.samples}`,
        `warmup: ${params.warmup}`,
        `threshold_pct: ${params.thresholdPct}`,
        `alpha: ${params.alpha}`,
        `image: ${params.image}`,
        "fail_on_regression: true",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "src", "workload.mjs"),
      buildWorkloadSourceForEffect(0, "eval baseline"),
      "utf8",
    );

    await execGit(repoDir, ["init", "-b", "main"]);
    await execGit(repoDir, ["config", "user.email", "eval@perfbisect.local"]);
    await execGit(repoDir, ["config", "user.name", "PerfBisect Eval"]);
    await execGit(repoDir, ["add", "."]);
    await execGit(repoDir, ["commit", "-m", "eval: baseline commit"]);
    const baseSha = await execGit(repoDir, ["rev-parse", "HEAD"]);

    await writeFile(
      path.join(repoDir, "src", "workload.mjs"),
      buildWorkloadSourceForEffect(params.effectPct, `eval head nominal=${params.effectPct}%`),
      "utf8",
    );
    await execGit(repoDir, ["add", "."]);
    await execGit(repoDir, ["commit", "-m", `eval: head commit (+${params.effectPct}%)`]);
    const headSha = await execGit(repoDir, ["rev-parse", "HEAD"]);

    return {
      repoDir,
      baseSha,
      headSha,
      cleanup: async () => {
        await rm(repoDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(repoDir, { recursive: true, force: true });
    throw error;
  }
}

/** Creates a temp git repo of `length` linear commits where commits `[culpritIndex .. length-1]` carry `effectPct`. */
export async function createEvalBisectRepo(params: {
  length: number;
  culpritIndex: number;
  effectPct: number;
  samples: number;
  warmup: number;
  alpha: number;
  thresholdPct: number;
  image: string;
}): Promise<GeneratedEvalRepo & { baseSha: string; headSha: string; commits: string[] }> {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), `perfbisect-eval-bs-${params.length}-`));
  try {
    await cp(resolveDemoBenchTemplateDir(), repoDir, { recursive: true });
    await writeFile(
      path.join(repoDir, "perfbisect.yml"),
      [
        "run: node bench.mjs",
        `samples: ${params.samples}`,
        `warmup: ${params.warmup}`,
        `threshold_pct: ${params.thresholdPct}`,
        `alpha: ${params.alpha}`,
        `image: ${params.image}`,
        "fail_on_regression: true",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "src", "workload.mjs"),
      buildWorkloadSourceForEffect(0, "eval bisect baseline"),
      "utf8",
    );

    await execGit(repoDir, ["init", "-b", "main"]);
    await execGit(repoDir, ["config", "user.email", "eval@perfbisect.local"]);
    await execGit(repoDir, ["config", "user.name", "PerfBisect Eval"]);
    await execGit(repoDir, ["add", "."]);
    await execGit(repoDir, ["commit", "-m", "eval: bisect baseline"]);
    const baseSha = await execGit(repoDir, ["rev-parse", "HEAD"]);

    const commits: string[] = [];
    for (let i = 0; i < params.length; i++) {
      const injected = i >= params.culpritIndex ? params.effectPct : 0;
      await writeFile(
        path.join(repoDir, "src", "workload.mjs"),
        buildWorkloadSourceForEffect(injected, `eval bisect step ${i + 1}/${params.length}`),
        "utf8",
      );
      await execGit(repoDir, ["add", "."]);
      await execGit(repoDir, [
        "commit",
        "-m",
        `eval: commit ${i + 1}/${params.length}${i === params.culpritIndex ? " (culprit)" : ""}`,
      ]);
      commits.push(await execGit(repoDir, ["rev-parse", "HEAD"]));
    }

    const headSha = commits[commits.length - 1];
    if (headSha === undefined) {
      throw new Error("Expected at least one commit in bisect repo");
    }

    return {
      repoDir,
      baseSha,
      headSha,
      commits,
      cleanup: async () => {
        await rm(repoDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(repoDir, { recursive: true, force: true });
    throw error;
  }
}

/** Reads `examples/demo-bench/perfbisect.yml` for metadata checks. */
export async function readDemoConfigRaw(): Promise<string> {
  return await readFile(path.join(resolveDemoBenchTemplateDir(), "perfbisect.yml"), "utf8");
}
