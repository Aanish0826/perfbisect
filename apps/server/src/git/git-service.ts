import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Logger } from "pino";

const execFileAsync = promisify(execFile);

const HEX_SHA_REGEX = /^[0-9a-fA-F]{7,40}$/;
const MAX_GIT_BUFFER_BYTES = 16 * 1024 * 1024;

export interface GitServiceOptions {
  gitBin?: string;
  worktreeRoot?: string;
  logger?: Logger;
  commandTimeoutMs?: number;
  onCommand?: (bin: string, args: readonly string[]) => void;
}

export interface CloneOrFetchOptions {
  repoUrl: string;
  mirrorDir: string;
  token?: string;
  pullNumber?: number;
  fetchRefs?: readonly string[];
}

export interface WorktreeHandle {
  readonly commitSha: string;
  readonly path: string;
  cleanup(): Promise<void>;
}

export class GitValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GitValidationError";
  }
}

export class GitCommandError extends Error {
  public readonly exitCode: number | null;

  public constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = "GitCommandError";
    this.exitCode = exitCode;
  }
}

function validateCommitSha(sha: string, label = "commitSha"): string {
  if (!HEX_SHA_REGEX.test(sha)) {
    throw new GitValidationError(`${label} must be a 7-40 char hex SHA, received "${sha}"`);
  }
  return sha;
}

function validateRepoUrl(repoUrl: string): string {
  const trimmed = repoUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.includes("\0") ||
    trimmed.includes("\n") ||
    trimmed.includes("\r")
  ) {
    throw new GitValidationError("Invalid repository URL");
  }
  // Reject git remote helper protocols such as ext:: or fd::
  if (/^[a-zA-Z0-9+.-]+::/.test(trimmed)) {
    throw new GitValidationError("Unsupported git remote helper protocol");
  }
  // Reject URLs with embedded credentials (e.g. https://token@github.com/...) so tokens
  // never appear in CLI args, logs, or .git/config.
  if (/^https?:\/\/[^@/]+@/i.test(trimmed)) {
    throw new GitValidationError("Repository URL must not contain embedded credentials");
  }
  return trimmed;
}

function validateRepoFilePath(filePath: string): string {
  if (
    filePath.length === 0 ||
    filePath.startsWith("-") ||
    filePath.startsWith("/") ||
    filePath.includes("\0") ||
    filePath.includes(":") ||
    filePath.split(/[\\/]/).includes("..")
  ) {
    throw new GitValidationError(`Invalid repository file path: "${filePath}"`);
  }
  return filePath;
}

function validateRefspec(refspec: string): string {
  if (
    refspec.length === 0 ||
    refspec.startsWith("-") ||
    /\s/.test(refspec) ||
    refspec.includes("\0")
  ) {
    throw new GitValidationError(`Invalid git refspec: "${refspec}"`);
  }
  return refspec;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeUrlForLogs(repoUrl: string): string {
  return repoUrl.replace(/\/\/[^@/]+@/g, "//[REDACTED]@");
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Git checkout and history service.
 * Invokes `git` exclusively via argument arrays (`shell: false`), passes tokens only
 * via process environment config (never URLs or CLI args, never logged), and
 * guarantees worktree cleanup.
 */
export class GitService {
  private readonly gitBin: string;
  private readonly worktreeRoot: string | undefined;
  private readonly logger: Logger | undefined;
  private readonly commandTimeoutMs: number;
  private readonly onCommand: ((bin: string, args: readonly string[]) => void) | undefined;

  public constructor(options: GitServiceOptions = {}) {
    this.gitBin = options.gitBin ?? "git";
    this.worktreeRoot =
      options.worktreeRoot !== undefined ? path.resolve(options.worktreeRoot) : undefined;
    this.logger = options.logger;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 120_000;
    this.onCommand = options.onCommand;
  }

  /** Clones a bare mirror if absent, or fetches updates (including fork PR refs). */
  public async cloneOrFetch(options: CloneOrFetchOptions): Promise<void> {
    const repoUrl = validateRepoUrl(options.repoUrl);
    const mirrorExists = await exists(path.join(options.mirrorDir, "HEAD"));

    this.logger?.debug(
      {
        repoUrl: sanitizeUrlForLogs(repoUrl),
        mirrorDir: options.mirrorDir,
        pullNumber: options.pullNumber,
      },
      mirrorExists ? "Fetching git repository" : "Cloning bare git repository",
    );

    if (!mirrorExists) {
      await mkdir(path.dirname(options.mirrorDir), { recursive: true });
      await this.execGit(["clone", "--bare", "--", repoUrl, options.mirrorDir], options.token);
    } else {
      await this.execGit(
        ["-C", options.mirrorDir, "remote", "set-url", "origin", repoUrl],
        options.token,
      );
      await this.execGit(["-C", options.mirrorDir, "fetch", "--prune", "origin"], options.token);
    }

    const extraRefs: string[] = [];
    if (options.pullNumber !== undefined) {
      if (!Number.isInteger(options.pullNumber) || options.pullNumber <= 0) {
        throw new GitValidationError(`Invalid pullNumber: ${options.pullNumber}`);
      }
      extraRefs.push(
        `+refs/pull/${options.pullNumber}/head:refs/remotes/origin/pr/${options.pullNumber}`,
      );
    }
    if (options.fetchRefs !== undefined) {
      for (const ref of options.fetchRefs) {
        extraRefs.push(validateRefspec(ref));
      }
    }

    if (extraRefs.length > 0) {
      await this.execGit(["-C", options.mirrorDir, "fetch", "origin", ...extraRefs], options.token);
    }
  }

  /** Resolves a branch/tag/PR ref to a full 40-char commit SHA. */
  public async resolveRef(repoDir: string, ref: string): Promise<string> {
    if (ref.length === 0 || ref.startsWith("-") || /\s/.test(ref) || ref.includes("\0")) {
      throw new GitValidationError(`Invalid git ref: "${ref}"`);
    }
    const stdout = await this.execGit([
      "-C",
      repoDir,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
    return validateCommitSha(stdout.trim(), "resolvedSha");
  }

  /** Reads author, email, date, and subject for a validated commit SHA. */
  public async getCommitMetadata(
    repoDir: string,
    commitSha: string,
  ): Promise<{
    sha: string;
    authorName?: string;
    authorEmail?: string;
    committedAt?: Date;
    message?: string;
  }> {
    const sha = validateCommitSha(commitSha);
    const stdout = await this.execGit([
      "-C",
      repoDir,
      "show",
      "-s",
      "--format=%an%n%ae%n%aI%n%s",
      sha,
    ]);
    const [authorName, authorEmail, isoDate, ...subjectLines] = stdout.split(/\r?\n/);
    const message = subjectLines.join("\n").trim();
    const parsedDate = isoDate ? new Date(isoDate.trim()) : undefined;
    return {
      sha,
      ...(authorName !== undefined && authorName.length > 0 ? { authorName } : {}),
      ...(authorEmail !== undefined && authorEmail.length > 0 ? { authorEmail } : {}),
      ...(parsedDate !== undefined && !Number.isNaN(parsedDate.getTime())
        ? { committedAt: parsedDate }
        : {}),
      ...(message.length > 0 ? { message } : {}),
    };
  }

  /**
   * Reads a file strictly at a specific commit SHA (used to read `perfbisect.yml`
   * from the BASE commit, never the untrusted PR head).
   */
  public async readFileAtCommit(
    repoDir: string,
    commitSha: string,
    filePath: string,
  ): Promise<string> {
    const sha = validateCommitSha(commitSha);
    const cleanPath = validateRepoFilePath(filePath);
    return await this.execGit(["-C", repoDir, "show", `${sha}:${cleanPath}`]);
  }

  /** Computes the git merge-base SHA between `baseSha` and `headSha`. */
  public async mergeBase(repoDir: string, baseSha: string, headSha: string): Promise<string> {
    const base = validateCommitSha(baseSha, "baseSha");
    const head = validateCommitSha(headSha, "headSha");
    const stdout = await this.execGit(["-C", repoDir, "merge-base", base, head]);
    return validateCommitSha(stdout.trim(), "mergeBaseSha");
  }

  /**
   * Linearizes commit history between `baseSha` (exclusive) and `headSha` (inclusive)
   * following `--first-parent` in chronological order (oldest -> newest).
   */
  public async linearizeFirstParent(
    repoDir: string,
    baseSha: string,
    headSha: string,
  ): Promise<string[]> {
    const base = validateCommitSha(baseSha, "baseSha");
    const head = validateCommitSha(headSha, "headSha");
    const stdout = await this.execGit([
      "-C",
      repoDir,
      "rev-list",
      "--first-parent",
      "--reverse",
      `${base}..${head}`,
    ]);
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /** Creates a detached worktree for a validated commit SHA with a cleanup handle. */
  public async createWorktree(repoDir: string, commitSha: string): Promise<WorktreeHandle> {
    const sha = validateCommitSha(commitSha);
    const resolvedRepoDir = path.resolve(repoDir);
    // Always resolve to an absolute path: `git -C <repoDir> worktree add <path>`
    // resolves relative paths relative to <repoDir> rather than process.cwd().
    const parentRoot = path.resolve(this.worktreeRoot ?? os.tmpdir());
    await mkdir(parentRoot, { recursive: true });
    const targetDir = path.resolve(await mkdtemp(path.join(parentRoot, "perfbisect-wt-")));

    try {
      await this.execGit(["-C", resolvedRepoDir, "worktree", "add", "--detach", targetDir, sha]);
    } catch (error) {
      await rm(targetDir, { recursive: true, force: true });
      throw error;
    }

    let cleaned = false;
    return {
      commitSha: sha,
      path: targetDir,
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        try {
          await this.execGit(["-C", resolvedRepoDir, "worktree", "remove", "--force", targetDir]);
        } catch {
          // Directory may already be gone; ensure filesystem cleanup and prune below.
        }
        await rm(targetDir, { recursive: true, force: true });
        try {
          await this.execGit(["-C", resolvedRepoDir, "worktree", "prune"]);
        } catch {
          // Best-effort prune.
        }
      },
    };
  }

  /** Runs a callback with a detached worktree, guaranteeing removal even on failure. */
  public async withWorktree<T>(
    repoDir: string,
    commitSha: string,
    fn: (worktreePath: string) => Promise<T>,
  ): Promise<T> {
    const handle = await this.createWorktree(repoDir, commitSha);
    try {
      return await fn(handle.path);
    } finally {
      await handle.cleanup();
    }
  }

  private async execGit(args: readonly string[], token?: string): Promise<string> {
    this.onCommand?.(this.gitBin, args);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    };

    const secretsToRedact: string[] = [];
    if (token !== undefined && token.length > 0) {
      const basicAuth = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
      secretsToRedact.push(token, basicAuth);
      env["GIT_CONFIG_COUNT"] = "1";
      env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader";
      env["GIT_CONFIG_VALUE_0"] = `AUTHORIZATION: basic ${basicAuth}`;
    }

    try {
      const { stdout } = await execFileAsync(this.gitBin, args, {
        env,
        timeout: this.commandTimeoutMs,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
      });
      return stdout;
    } catch (error) {
      const errObj = error as { message?: string; stderr?: string; code?: number | string | null };
      const rawMsg =
        errObj.stderr && errObj.stderr.length > 0
          ? errObj.stderr
          : (errObj.message ?? "git failed");
      const safeMsg = redactSecrets(rawMsg.trim(), secretsToRedact);
      const exitCode = typeof errObj.code === "number" ? errObj.code : null;
      throw new GitCommandError(`git command failed: ${safeMsg}`, exitCode);
    }
  }
}
