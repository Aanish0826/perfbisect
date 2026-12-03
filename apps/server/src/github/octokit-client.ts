import type { Logger } from "pino";
import { createOctokitClient, type InstallationTokenManager } from "./auth.js";
import type {
  CollaboratorPermission,
  CreateCheckRunParams,
  GitHubClient,
  IssueComment,
  RepoRef,
  UpdateCheckRunParams,
} from "./types.js";

/** Production GitHub REST client backed by `@octokit/rest` with throttling & retry plugins. */
export class OctokitGitHubClient implements GitHubClient {
  private readonly tokenManager: InstallationTokenManager;
  private readonly logger: Logger | undefined;

  public constructor(tokenManager: InstallationTokenManager, logger?: Logger) {
    this.tokenManager = tokenManager;
    this.logger = logger;
  }

  public async getInstallationToken(installationId: string): Promise<string> {
    return await this.tokenManager.getToken(installationId);
  }

  public async createCheckRun(params: CreateCheckRunParams): Promise<{ id: number }> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    const res = await octokit.checks.create({
      owner: params.owner,
      repo: params.repo,
      name: params.name,
      head_sha: params.headSha,
      status: params.status,
      ...(params.conclusion !== undefined ? { conclusion: params.conclusion } : {}),
      ...(params.detailsUrl !== undefined ? { details_url: params.detailsUrl } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
    });
    return { id: res.data.id };
  }

  public async updateCheckRun(params: UpdateCheckRunParams): Promise<void> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    await octokit.checks.update({
      owner: params.owner,
      repo: params.repo,
      check_run_id: params.checkRunId,
      status: params.status,
      ...(params.conclusion !== undefined ? { conclusion: params.conclusion } : {}),
      ...(params.detailsUrl !== undefined ? { details_url: params.detailsUrl } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
    });
  }

  public async listPullRequestComments(
    params: RepoRef & { prNumber: number },
  ): Promise<IssueComment[]> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    const comments: IssueComment[] = [];
    for await (const page of octokit.paginate.iterator(octokit.issues.listComments, {
      owner: params.owner,
      repo: params.repo,
      issue_number: params.prNumber,
      per_page: 100,
    })) {
      for (const item of page.data) {
        comments.push({ id: item.id, body: item.body ?? "" });
      }
    }
    return comments;
  }

  public async createPullRequestComment(
    params: RepoRef & { prNumber: number; body: string },
  ): Promise<{ id: number }> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    const res = await octokit.issues.createComment({
      owner: params.owner,
      repo: params.repo,
      issue_number: params.prNumber,
      body: params.body,
    });
    return { id: res.data.id };
  }

  public async updatePullRequestComment(
    params: RepoRef & { commentId: number; body: string },
  ): Promise<void> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    await octokit.issues.updateComment({
      owner: params.owner,
      repo: params.repo,
      comment_id: params.commentId,
      body: params.body,
    });
  }

  public async getCollaboratorPermission(
    params: RepoRef & { username: string },
  ): Promise<CollaboratorPermission> {
    const token = await this.getInstallationToken(params.installationId);
    const octokit = createOctokitClient(token, this.logger);
    const res = await octokit.repos.getCollaboratorPermissionLevel({
      owner: params.owner,
      repo: params.repo,
      username: params.username,
    });
    const perm = res.data.permission;
    if (
      perm === "admin" ||
      perm === "maintain" ||
      perm === "write" ||
      perm === "triage" ||
      perm === "read"
    ) {
      return perm;
    }
    return "none";
  }
}

export interface RecordedCheckRun {
  id: number;
  owner: string;
  repo: string;
  name: string;
  headSha: string;
  history: Array<{
    status: CreateCheckRunParams["status"];
    conclusion?: CreateCheckRunParams["conclusion"];
    output?: CreateCheckRunParams["output"];
  }>;
}

/** Deterministic in-memory fake GitHub client for offline tests. */
export class FakeGitHubClient implements GitHubClient {
  private nextCheckId = 100;
  private nextCommentId = 500;
  public readonly checkRuns = new Map<number, RecordedCheckRun>();
  public readonly comments = new Map<string, IssueComment[]>();
  public readonly collaboratorPermissions = new Map<string, CollaboratorPermission>();
  public readonly tokensByInstall = new Map<string, string>();

  public setCollaboratorPermission(
    owner: string,
    repo: string,
    username: string,
    permission: CollaboratorPermission,
  ): void {
    this.collaboratorPermissions.set(`${owner}/${repo}:${username}`, permission);
  }

  public async getInstallationToken(installationId: string): Promise<string> {
    await Promise.resolve();
    const existing = this.tokensByInstall.get(installationId);
    if (existing !== undefined) return existing;
    const token = `ghs_fake_install_token_${installationId}`;
    this.tokensByInstall.set(installationId, token);
    return token;
  }

  public async createCheckRun(params: CreateCheckRunParams): Promise<{ id: number }> {
    await Promise.resolve();
    const id = this.nextCheckId++;
    this.checkRuns.set(id, {
      id,
      owner: params.owner,
      repo: params.repo,
      name: params.name,
      headSha: params.headSha,
      history: [
        {
          status: params.status,
          ...(params.conclusion !== undefined ? { conclusion: params.conclusion } : {}),
          ...(params.output !== undefined ? { output: params.output } : {}),
        },
      ],
    });
    return { id };
  }

  public async updateCheckRun(params: UpdateCheckRunParams): Promise<void> {
    await Promise.resolve();
    const existing = this.checkRuns.get(params.checkRunId);
    if (existing === undefined) {
      throw new Error(`FakeGitHubClient: unknown checkRunId ${params.checkRunId}`);
    }
    existing.history.push({
      status: params.status,
      ...(params.conclusion !== undefined ? { conclusion: params.conclusion } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
    });
  }

  public async listPullRequestComments(
    params: RepoRef & { prNumber: number },
  ): Promise<IssueComment[]> {
    await Promise.resolve();
    const key = `${params.owner}/${params.repo}#${params.prNumber}`;
    return [...(this.comments.get(key) ?? [])];
  }

  public async createPullRequestComment(
    params: RepoRef & { prNumber: number; body: string },
  ): Promise<{ id: number }> {
    await Promise.resolve();
    const key = `${params.owner}/${params.repo}#${params.prNumber}`;
    const list = this.comments.get(key) ?? [];
    const id = this.nextCommentId++;
    list.push({ id, body: params.body });
    this.comments.set(key, list);
    return { id };
  }

  public async updatePullRequestComment(
    params: RepoRef & { commentId: number; body: string },
  ): Promise<void> {
    await Promise.resolve();
    for (const list of this.comments.values()) {
      const target = list.find((c) => c.id === params.commentId);
      if (target !== undefined) {
        target.body = params.body;
        return;
      }
    }
    throw new Error(`FakeGitHubClient: unknown commentId ${params.commentId}`);
  }

  public async getCollaboratorPermission(
    params: RepoRef & { username: string },
  ): Promise<CollaboratorPermission> {
    await Promise.resolve();
    return (
      this.collaboratorPermissions.get(`${params.owner}/${params.repo}:${params.username}`) ??
      "none"
    );
  }
}
