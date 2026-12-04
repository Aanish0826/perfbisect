import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Creates a fresh git repository with 3 commits:
 * - C1: baseline workload (WORKLOAD_PASSES = 10)
 * - C2: harmless refactor (variable rename + comment, no perf change)
 * - C3: injected ~30% CPU slowdown (WORKLOAD_PASSES = 13)
 */
export function createDemoRepo(targetDirArg) {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const templateDir = path.resolve(currentDir, "..", "examples", "demo-bench");

  let repoDir;
  if (targetDirArg !== undefined && targetDirArg.trim().length > 0) {
    repoDir = path.resolve(targetDirArg);
    if (existsSync(repoDir)) {
      const entries = readdirSync(repoDir);
      if (entries.length > 0) {
        throw new Error(`Target directory "${repoDir}" already exists and is not empty`);
      }
    } else {
      mkdirSync(repoDir, { recursive: true });
    }
  } else {
    repoDir = mkdtempSync(path.join(os.tmpdir(), "perfbisect-demo-"));
  }

  cpSync(templateDir, repoDir, { recursive: true });

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.email", "demo@perfbisect.local"]);
  runGit(repoDir, ["config", "user.name", "PerfBisect Demo"]);

  // C1: baseline
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "chore: initial baseline benchmark"]);
  const c1 = runGit(repoDir, ["rev-parse", "HEAD"]);

  // C2: harmless refactor (no performance change)
  const workloadPath = path.join(repoDir, "src", "workload.mjs");
  const baselineSource = readFileSync(workloadPath, "utf8");
  const refactoredSource = baselineSource.replace(
    "const copy = new Int32Array(template);\n    copy.sort();\n    checksum = (checksum + (copy[0] ?? 0) + (copy[copy.length - 1] ?? 0)) | 0;",
    "// Harmless refactor: rename local array copy\n    const sortedCopy = new Int32Array(template);\n    sortedCopy.sort();\n    checksum = (checksum + (sortedCopy[0] ?? 0) + (sortedCopy[sortedCopy.length - 1] ?? 0)) | 0;",
  );
  if (refactoredSource === baselineSource) {
    throw new Error("Failed to apply harmless refactor to src/workload.mjs");
  }
  writeFileSync(workloadPath, refactoredSource, "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "refactor: rename local copy variable"]);
  const c2 = runGit(repoDir, ["rev-parse", "HEAD"]);

  // C3: injected ~30% slowdown (10 -> 13 passes)
  const slowedSource = refactoredSource.replace(
    "export const WORKLOAD_PASSES = 10;",
    "export const WORKLOAD_PASSES = 13;",
  );
  if (slowedSource === refactoredSource) {
    throw new Error("Failed to apply slowdown edit to src/workload.mjs");
  }
  writeFileSync(workloadPath, slowedSource, "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "feat: add extra workload passes"]);
  const c3 = runGit(repoDir, ["rev-parse", "HEAD"]);

  // pr-multi branch: 8 commits branched from C1 where commit 5 introduces the ~30% slowdown
  runGit(repoDir, ["checkout", "-b", "pr-multi", c1]);
  const prMultiCommits = [];
  let currentWorkload = readFileSync(workloadPath, "utf8");

  for (let i = 1; i <= 8; i++) {
    if (i === 5) {
      const regressed = currentWorkload.replace(
        "export const WORKLOAD_PASSES = 10;",
        "export const WORKLOAD_PASSES = 13;",
      );
      if (regressed === currentWorkload) {
        throw new Error("Failed to inject slowdown at commit 5 on pr-multi");
      }
      currentWorkload = regressed;
      writeFileSync(workloadPath, currentWorkload, "utf8");
      runGit(repoDir, ["add", "."]);
      runGit(repoDir, ["commit", "-m", "feat: increase workload passes (5/8 regression)"]);
    } else {
      const marker = `\n// pr-multi harmless refactor step ${i}\n`;
      currentWorkload = `${currentWorkload.trimEnd()}${marker}`;
      writeFileSync(workloadPath, currentWorkload, "utf8");
      runGit(repoDir, ["add", "."]);
      runGit(repoDir, ["commit", "-m", `refactor: harmless cleanup ${i}/8`]);
    }
    prMultiCommits.push(runGit(repoDir, ["rev-parse", "HEAD"]));
  }

  const prMultiCulpritSha = prMultiCommits[4];
  const prMultiHeadSha = prMultiCommits[prMultiCommits.length - 1];
  runGit(repoDir, ["checkout", "main"]);

  return {
    repoDir,
    c1,
    c2,
    c3,
    prMultiBranch: "pr-multi",
    prMultiCommits,
    prMultiBaseSha: c1,
    prMultiCulpritSha,
    prMultiHeadSha,
  };
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  const jsonFlag = args.includes("--json");
  const targetDir = args.find((a) => a !== "--json");
  const created = createDemoRepo(targetDir);
  const { repoDir, c1, c2, c3, prMultiCulpritSha, prMultiHeadSha } = created;

  if (jsonFlag) {
    console.log(JSON.stringify(created));
  } else {
    console.log(`Created PerfBisect demo repo at: ${repoDir}`);
    console.log("");
    console.log(`C1 (baseline):          ${c1}`);
    console.log(`C2 (harmless refactor): ${c2}`);
    console.log(`C3 (~30% slowdown):     ${c3}`);
    console.log(`pr-multi culprit (5/8): ${prMultiCulpritSha}`);
    console.log(`pr-multi head (8/8):    ${prMultiHeadSha}`);
    console.log("");
    console.log("Run with DockerRunner (requires Docker):");
    console.log(`  npm run cli -- compare "${repoDir}" ${c1} ${c2} --runner docker`);
    console.log(`  npm run cli -- compare "${repoDir}" ${c1} ${c3} --runner docker`);
    console.log(`  npm run cli -- bisect "${repoDir}" ${c1} ${prMultiHeadSha} --runner docker`);
    console.log("");
    console.log("Run without Docker (FakeRunner):");
    console.log(`  npm run cli -- compare "${repoDir}" ${c1} ${c2} --runner fake`);
    console.log(`  npm run cli -- bisect "${repoDir}" ${c1} ${prMultiHeadSha} --runner fake`);
  }
}
