import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const MIGRATION_LOCK_KEY = 74839201;

function resolveMigrationsDir(customDir?: string): string {
  if (customDir !== undefined) {
    return customDir;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const localDir = path.join(currentDir, "migrations");
  if (existsSync(localDir)) {
    return localDir;
  }
  // When running from compiled dist/db/, fall back to src/db/migrations.
  const srcFallback = path.resolve(currentDir, "..", "..", "src", "db", "migrations");
  if (existsSync(srcFallback)) {
    return srcFallback;
  }
  throw new Error(
    `Unable to locate SQL migrations directory (checked ${localDir} and ${srcFallback})`,
  );
}

/**
 * Applies plain SQL migrations in lexicographical order inside a transaction-locked
 * migration runner. Safe to call repeatedly across restarts and concurrent startups.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir?: string,
): Promise<{ applied: string[]; skipped: string[] }> {
  const dir = resolveMigrationsDir(migrationsDir);
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const applied: string[] = [];
  const skipped: string[] = [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existingRes = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations",
    );
    const existing = new Set(existingRes.rows.map((r) => r.version));

    for (const file of files) {
      if (existing.has(file)) {
        skipped.push(file);
        continue;
      }
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
      applied.push(file);
    }

    await client.query("COMMIT");
    return { applied, skipped };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
