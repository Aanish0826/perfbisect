import { describe, expect, it } from "vitest";
import {
  EnvConfigError,
  loadBaseEnvConfig,
  loadGitHubAppEnvConfig,
  loadServerEnvConfig,
} from "../src/env.js";

describe("loadBaseEnvConfig", () => {
  it("applies safe defaults when optional variables are omitted", () => {
    const config = loadBaseEnvConfig({});
    expect(config.NODE_ENV).toBe("development");
    expect(config.PORT).toBe(3000);
    expect(config.PERFBISECT_UNSAFE_LOCAL).toBe(false);
    expect(config.RUNNER_MEMORY_MB).toBe(512);
    expect(config.PUBLIC_DEMO_REPOS).toEqual([]);
  });

  it("parses PUBLIC_DEMO_REPOS and boolean flags", () => {
    const config = loadBaseEnvConfig({
      PERFBISECT_UNSAFE_LOCAL: "1",
      PUBLIC_DEMO_REPOS: "owner/repo-a, owner/repo-b ,",
      PORT: "8080",
    });
    expect(config.PERFBISECT_UNSAFE_LOCAL).toBe(true);
    expect(config.PUBLIC_DEMO_REPOS).toEqual(["owner/repo-a", "owner/repo-b"]);
    expect(config.PORT).toBe(8080);
  });

  it("rejects invalid ports and invalid postgres URLs", () => {
    expect(() =>
      loadBaseEnvConfig({
        PORT: "99999",
        DATABASE_URL: "mysql://localhost/db",
      }),
    ).toThrowError(EnvConfigError);
  });
});

describe("loadGitHubAppEnvConfig and loadServerEnvConfig", () => {
  const validGitHubEnv: Record<string, string> = {
    DATABASE_URL: "postgres://perfbisect:perfbisect@localhost:5432/perfbisect",
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY_PATH: "./private-key.pem",
    GITHUB_WEBHOOK_SECRET: "super-secret-webhook-token",
  };

  const validServerEnv: Record<string, string> = {
    ...validGitHubEnv,
    ADMIN_TOKEN: "super-secret-admin-token",
  };

  it("validates GitHub App startup config without ADMIN_TOKEN and fails fast when missing", () => {
    const cfg = loadGitHubAppEnvConfig(validGitHubEnv);
    expect(cfg.GITHUB_APP_ID).toBe(12345);
    expect(cfg.GITHUB_APP_PRIVATE_KEY_PATH).toBe("./private-key.pem");

    expect(() =>
      loadGitHubAppEnvConfig({
        ...validGitHubEnv,
        GITHUB_APP_PRIVATE_KEY_PATH: "",
      }),
    ).toThrowError(EnvConfigError);
  });

  it("succeeds when all required server secrets and database settings are valid", () => {
    const config = loadServerEnvConfig(validServerEnv);
    expect(config.GITHUB_APP_ID).toBe(12345);
    expect(config.DATABASE_URL).toBe(validServerEnv.DATABASE_URL);
  });

  it("fails closed when secrets are missing and does not echo secret values", () => {
    const secretValue = "short-secret";
    let caught: unknown;
    try {
      loadServerEnvConfig({
        ...validServerEnv,
        GITHUB_WEBHOOK_SECRET: secretValue,
        ADMIN_TOKEN: "",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EnvConfigError);
    const err = caught as EnvConfigError;
    expect(err.message).not.toContain(secretValue);
    expect(err.issues.some((i) => i.startsWith("GITHUB_WEBHOOK_SECRET:"))).toBe(true);
    expect(err.issues.some((i) => i.startsWith("ADMIN_TOKEN:"))).toBe(true);
  });
});
