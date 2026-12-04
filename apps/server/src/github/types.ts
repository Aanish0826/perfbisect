export type CheckRunStatus = "queued" | "in_progress" | "completed";
export type CheckRunConclusion = "success" | "neutral" | "failure";
export type CollaboratorPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
}

export interface CreateCheckRunParams {
  owner: string;
  repo: string;
  installationId: string;
  name: string;
  headSha: string;
  status: CheckRunStatus;
  conclusion?: CheckRunConclusion;
  detailsUrl?: string;
  output?: CheckRunOutput;
}

export interface UpdateCheckRunParams {
  owner: string;
  repo: string;
  installationId: string;
  checkRunId: number;
  status: CheckRunStatus;
  conclusion?: CheckRunConclusion;
  detailsUrl?: string;
  output?: CheckRunOutput;
}

export interface IssueComment {
  id: number;
  body: string;
}

export interface RepoRef {
  owner: string;
  repo: string;
  installationId: string;
}

export interface GitHubClient {
  getInstallationToken(installationId: string): Promise<string>;
  createCheckRun(params: CreateCheckRunParams): Promise<{ id: number }>;
  updateCheckRun(params: UpdateCheckRunParams): Promise<void>;
  listPullRequestComments(params: RepoRef & { prNumber: number }): Promise<IssueComment[]>;
  createPullRequestComment(
    params: RepoRef & { prNumber: number; body: string },
  ): Promise<{ id: number }>;
  updatePullRequestComment(params: RepoRef & { commentId: number; body: string }): Promise<void>;
  getCollaboratorPermission(
    params: RepoRef & { username: string },
  ): Promise<CollaboratorPermission>;
}

export interface DeliveryStore {
  /** Optional read-only check used before enqueueing so failed deliveries can be retried on redelivery. */
  hasDelivery?(deliveryId: string): Promise<boolean>;
  /** Returns true if this deliveryId has not been seen before (and records it), false if duplicate. */
  tryRecordDelivery(deliveryId: string, eventName: string): Promise<boolean>;
}
