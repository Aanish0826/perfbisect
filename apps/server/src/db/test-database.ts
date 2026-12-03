import { Pool } from "pg";
import { createDbConnection } from "./client.js";
import { runMigrations } from "./migrate.js";

export const TEST_DATABASE_SUFFIX = "_test";
export const MAINTENANCE_DATABASE_NAME = "postgres";

const VALID_PG_IDENTIFIER_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface ResolvedTestDatabase {
  databaseName: string;
  testDatabaseUrl: string;
  maintenanceDatabaseUrl: string;
}

export interface ResolveTestDatabaseOptions {
  databaseUrl?: string | undefined;
  testDatabaseUrl?: string | undefined;
}

function parsePgUrl(rawUrl: string, envVarName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${envVarName} is not a valid URL`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${envVarName} must use postgres:// or postgresql:// protocol`);
  }
  return parsed;
}

function replaceDatabaseInUrl(base: URL, databaseName: string): string {
  const next = new URL(base.toString());
  next.pathname = `/${encodeURIComponent(databaseName)}`;
  return next.toString();
}

/**
 * Validates that a database name is a safe Postgres identifier ending with `_test`,
 * refusing to touch any non-test database (such as a running dev database).
 */
export function assertTestDatabaseName(databaseName: string): string {
  if (!databaseName || !VALID_PG_IDENTIFIER_REGEX.test(databaseName)) {
    throw new Error(
      `Invalid test database name "${databaseName}": must contain only letters, digits, underscores, or hyphens`,
    );
  }
  if (!databaseName.endsWith(TEST_DATABASE_SUFFIX)) {
    throw new Error(
      `Refusing to run DB tests against non-test database "${databaseName}": resolved database name must end with "${TEST_DATABASE_SUFFIX}"`,
    );
  }
  return databaseName;
}

/**
 * Resolves the dedicated `_test` database URL and `postgres` maintenance URL from
 * `TEST_DATABASE_URL` (explicit, must already end in `_test`) or `DATABASE_URL`
 * (derives `<db>_test` if it does not already end in `_test`).
 */
export function resolveTestDatabaseUrls(options: ResolveTestDatabaseOptions): ResolvedTestDatabase {
  const explicitTestUrl = options.testDatabaseUrl?.trim();
  const baseUrl = options.databaseUrl?.trim();

  if (explicitTestUrl) {
    const parsed = parsePgUrl(explicitTestUrl, "TEST_DATABASE_URL");
    const rawDbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    if (!rawDbName) {
      throw new Error("TEST_DATABASE_URL must specify a database name");
    }
    const databaseName = assertTestDatabaseName(rawDbName);
    return {
      databaseName,
      testDatabaseUrl: replaceDatabaseInUrl(parsed, databaseName),
      maintenanceDatabaseUrl: replaceDatabaseInUrl(parsed, MAINTENANCE_DATABASE_NAME),
    };
  }

  if (baseUrl) {
    const parsed = parsePgUrl(baseUrl, "DATABASE_URL");
    const rawDbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    if (!rawDbName) {
      throw new Error("DATABASE_URL must specify a database name");
    }
    if (!VALID_PG_IDENTIFIER_REGEX.test(rawDbName)) {
      throw new Error(`Invalid database name "${rawDbName}" in DATABASE_URL`);
    }
    const derivedName = rawDbName.endsWith(TEST_DATABASE_SUFFIX)
      ? rawDbName
      : `${rawDbName}${TEST_DATABASE_SUFFIX}`;
    const databaseName = assertTestDatabaseName(derivedName);
    return {
      databaseName,
      testDatabaseUrl: replaceDatabaseInUrl(parsed, databaseName),
      maintenanceDatabaseUrl: replaceDatabaseInUrl(parsed, MAINTENANCE_DATABASE_NAME),
    };
  }

  throw new Error(
    "DATABASE_URL (or TEST_DATABASE_URL ending in _test) is required to run Postgres DB tests",
  );
}

/** Ensures the connected database itself ends with `_test` before running DDL/TRUNCATE. */
export async function assertCurrentDatabaseIsTest(pool: Pool): Promise<string> {
  const res = await pool.query<{ db_name: string }>("SELECT current_database() AS db_name");
  const dbName = res.rows[0]?.db_name;
  if (!dbName) {
    throw new Error("Could not determine current PostgreSQL database name");
  }
  return assertTestDatabaseName(dbName);
}

/** Creates the dedicated `_test` database via the `postgres` maintenance DB if missing. */
export async function ensureTestDatabaseExists(
  resolved: ResolvedTestDatabase,
): Promise<{ created: boolean }> {
  const safeDbName = assertTestDatabaseName(resolved.databaseName);
  const maintenancePool = new Pool({
    connectionString: resolved.maintenanceDatabaseUrl,
    max: 2,
  });

  try {
    const exists = await maintenancePool.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      safeDbName,
    ]);
    if ((exists.rowCount ?? 0) > 0) {
      return { created: false };
    }

    try {
      await maintenancePool.query(`CREATE DATABASE "${safeDbName}"`);
      return { created: true };
    } catch (error) {
      // Handle concurrent test creation (`duplicate_database` 42P04) idempotently.
      const rawCode =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      const code =
        typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : undefined;
      if (code === "42P04") {
        return { created: false };
      }
      throw error;
    }
  } finally {
    await maintenancePool.end();
  }
}

/** Truncates all public application tables (preserving `schema_migrations`) inside a `_test` DB. */
export async function truncateTestTables(pool: Pool): Promise<void> {
  await assertCurrentDatabaseIsTest(pool);
  const tables = await pool.query<{ tablename: string }>(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = 'public'
       AND tablename <> 'schema_migrations'
     ORDER BY tablename ASC`,
  );
  if (tables.rows.length === 0) {
    return;
  }
  const quoted = tables.rows.map((row) => `"${row.tablename.replace(/"/g, '""')}"`).join(", ");
  await pool.query(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
}

/**
 * Resolves the dedicated `_test` database, creates it if missing via `postgres`,
 * runs SQL migrations, and truncates its tables at the start of the test run.
 */
export async function prepareTestDatabase(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedTestDatabase> {
  const resolved = resolveTestDatabaseUrls({
    databaseUrl: env["DATABASE_URL"],
    testDatabaseUrl: env["TEST_DATABASE_URL"],
  });
  assertTestDatabaseName(resolved.databaseName);

  await ensureTestDatabaseExists(resolved);

  const conn = createDbConnection(resolved.testDatabaseUrl, 5);
  try {
    await assertCurrentDatabaseIsTest(conn.pool);
    await runMigrations(conn.pool);
    await truncateTestTables(conn.pool);
  } finally {
    await conn.close();
  }

  return resolved;
}
