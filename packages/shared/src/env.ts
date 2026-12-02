import { z } from "zod";

const booleanFlagSchema = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((val) => val === "1" || val === "true");

const optionalNonEmptyString = z.preprocess(
  (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
  z.string().min(1).optional(),
);

const postgresUrlSchema = z
  .string()
  .min(1)
  .refine((val) => val.startsWith("postgres://") || val.startsWith("postgresql://"), {
    message: "must be a postgres:// or postgresql:// connection string",
  });

const commonEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  DATABASE_URL: optionalNonEmptyString.pipe(postgresUrlSchema.optional()),

  GITHUB_APP_ID: optionalNonEmptyString.pipe(z.coerce.number().int().positive().optional()),
  GITHUB_PRIVATE_KEY_PATH: optionalNonEmptyString,
  GITHUB_WEBHOOK_SECRET: optionalNonEmptyString,

  ADMIN_TOKEN: optionalNonEmptyString,
  PUBLIC_DEMO_REPOS: z
    .string()
    .optional()
    .transform((val) =>
      val === undefined
        ? []
        : val
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
    ),

  PERFBISECT_UNSAFE_LOCAL: booleanFlagSchema,
  DOCKER_BIN: z.string().min(1).default("docker"),
  RUNNER_MEMORY_MB: z.coerce.number().int().min(64).max(65536).default(512),
  RUNNER_CPUS: z.coerce.number().positive().max(64).default(1),
  RUNNER_PIDS_LIMIT: z.coerce.number().int().min(16).max(4096).default(64),
  RUNNER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  RUNNER_MAX_OUTPUT_BYTES: z.coerce.number().int().min(1024).max(67108864).default(1048576),

  WORKTREE_ROOT: z.string().min(1).default("./.perfbisect-worktrees"),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  MAX_CONCURRENT_JOBS_PER_INSTALL: z.coerce.number().int().min(1).max(32).default(2),
  DASHBOARD_BASE_URL: z.string().url().default("http://localhost:5173"),
});

export type BaseEnvConfig = z.infer<typeof commonEnvSchema>;

export interface ServerEnvConfig extends Omit<
  BaseEnvConfig,
  | "DATABASE_URL"
  | "GITHUB_APP_ID"
  | "GITHUB_PRIVATE_KEY_PATH"
  | "GITHUB_WEBHOOK_SECRET"
  | "ADMIN_TOKEN"
> {
  DATABASE_URL: string;
  GITHUB_APP_ID: number;
  GITHUB_PRIVATE_KEY_PATH: string;
  GITHUB_WEBHOOK_SECRET: string;
  ADMIN_TOKEN: string;
}

const serverRequiredEnvSchema = commonEnvSchema.extend({
  DATABASE_URL: postgresUrlSchema,
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  GITHUB_PRIVATE_KEY_PATH: z.string().min(1),
  GITHUB_WEBHOOK_SECRET: z.string().min(16, {
    message: "must be at least 16 characters",
  }),
  ADMIN_TOKEN: z.string().min(16, {
    message: "must be at least 16 characters",
  }),
});

/** Error thrown when environment configuration fails validation. Never includes secret values. */
export class EnvConfigError extends Error {
  public readonly issues: readonly string[];

  public constructor(issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "EnvConfigError";
    this.issues = issues;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const key = issue.path.length > 0 ? issue.path.join(".") : "env";
    return `${key}: ${issue.message}`;
  });
}

/**
 * Validates environment variables for local/CLI contexts where GitHub App secrets
 * and dashboard admin tokens are not required.
 */
export function loadBaseEnvConfig(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): BaseEnvConfig {
  const parsed = commonEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    throw new EnvConfigError(formatZodIssues(parsed.error));
  }
  return parsed.data;
}

/**
 * Validates environment variables for server/worker execution.
 * Fails closed if database, GitHub App credentials, webhook secret, or admin token are missing.
 */
export function loadServerEnvConfig(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): ServerEnvConfig {
  const parsed = serverRequiredEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    throw new EnvConfigError(formatZodIssues(parsed.error));
  }
  return parsed.data;
}
