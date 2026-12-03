import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import type { Logger } from "pino";

const ThrottledOctokit = Octokit.plugin(retry, throttling);

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Generates a short-lived RS256 GitHub App JWT (valid up to 10 minutes per GitHub spec).
 * Never logs or exposes the private key.
 */
export function createAppJwt(params: {
  appId: number;
  privateKeyPem: string;
  nowSeconds?: number;
}): string {
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: now - 60,
      exp: now + 540,
      iss: String(params.appId),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(params.privateKeyPem));
  return `${signingInput}.${signature}`;
}

export interface InstallationTokenEntry {
  token: string;
  expiresAtMs: number;
}

export interface TokenExchangeFn {
  (installationId: string, appJwt: string): Promise<InstallationTokenEntry>;
}

export interface InstallationTokenManagerOptions {
  appId: number;
  privateKeyPath?: string;
  privateKeyPem?: string;
  refreshMarginMs?: number;
  nowMs?: () => number;
  exchangeToken?: TokenExchangeFn;
  logger?: Logger;
}

export function createOctokitClient(auth: string, logger?: Logger): Octokit {
  return new ThrottledOctokit({
    auth,
    throttle: {
      onRateLimit: (
        retryAfter: number,
        options: { method: string; url: string },
        _octokit,
        retryCount: number,
      ) => {
        logger?.warn(
          { retryAfter, method: options.method, url: options.url, retryCount },
          "GitHub API rate limit hit",
        );
        return retryCount < 2;
      },
      onSecondaryRateLimit: (
        retryAfter: number,
        options: { method: string; url: string },
        _octokit,
        retryCount: number,
      ) => {
        logger?.warn(
          { retryAfter, method: options.method, url: options.url, retryCount },
          "GitHub API secondary rate limit hit",
        );
        return retryCount < 2;
      },
    },
  });
}

/**
 * Generates GitHub App JWTs and caches short-lived installation access tokens
 * until `refreshMarginMs` (default 2 minutes) before expiry.
 * Never logs private keys or access tokens.
 */
export class InstallationTokenManager {
  private readonly appId: number;
  private readonly privateKeyPath: string | undefined;
  private cachedPem: string | undefined;
  private readonly refreshMarginMs: number;
  private readonly nowMs: () => number;
  private readonly exchangeToken: TokenExchangeFn;
  private readonly cache = new Map<string, InstallationTokenEntry>();
  private readonly inflight = new Map<string, Promise<string>>();

  public constructor(options: InstallationTokenManagerOptions) {
    if (options.privateKeyPem === undefined && options.privateKeyPath === undefined) {
      throw new Error("Either privateKeyPem or privateKeyPath is required");
    }
    this.appId = options.appId;
    this.privateKeyPath = options.privateKeyPath;
    this.cachedPem = options.privateKeyPem;
    this.refreshMarginMs = options.refreshMarginMs ?? 120_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.exchangeToken =
      options.exchangeToken ??
      (async (installationId: string, appJwt: string) => {
        const octokit = createOctokitClient(appJwt, options.logger);
        const res = await octokit.apps.createInstallationAccessToken({
          installation_id: Number(installationId),
        });
        return {
          token: res.data.token,
          expiresAtMs: Date.parse(res.data.expires_at),
        };
      });
  }

  public async getToken(installationId: string): Promise<string> {
    const now = this.nowMs();
    const existing = this.cache.get(installationId);
    if (existing !== undefined && existing.expiresAtMs - this.refreshMarginMs > now) {
      return existing.token;
    }

    const pending = this.inflight.get(installationId);
    if (pending !== undefined) {
      return await pending;
    }

    const refreshPromise = (async () => {
      try {
        const pem = await this.loadPrivateKeyPem();
        const jwt = createAppJwt({
          appId: this.appId,
          privateKeyPem: pem,
          nowSeconds: Math.floor(this.nowMs() / 1000),
        });
        const entry = await this.exchangeToken(installationId, jwt);
        this.cache.set(installationId, entry);
        return entry.token;
      } finally {
        this.inflight.delete(installationId);
      }
    })();

    this.inflight.set(installationId, refreshPromise);
    return await refreshPromise;
  }

  private async loadPrivateKeyPem(): Promise<string> {
    if (this.cachedPem !== undefined) {
      return this.cachedPem;
    }
    if (this.privateKeyPath === undefined) {
      throw new Error("GITHUB_APP_PRIVATE_KEY_PATH is not configured");
    }
    const pem = await readFile(this.privateKeyPath, "utf8");
    if (!pem.includes("PRIVATE KEY")) {
      throw new Error("Configured GitHub App private key file does not contain a PEM private key");
    }
    this.cachedPem = pem;
    return pem;
  }
}
