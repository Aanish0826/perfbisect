import { prepareTestDatabase } from "../src/db/test-database.js";

/**
 * Vitest global setup for `test:db`: provisions and migrates a dedicated `_test`
 * database derived from `DATABASE_URL` (or `TEST_DATABASE_URL`), truncates its
 * tables before tests start, and points worker processes at the `_test` URL.
 */
export async function setup(): Promise<void> {
  const resolved = await prepareTestDatabase(process.env);
  process.env["DATABASE_URL"] = resolved.testDatabaseUrl;
  process.env["TEST_DATABASE_URL"] = resolved.testDatabaseUrl;
  process.env["PERFBISECT_DB_SETUP_DONE"] = resolved.testDatabaseUrl;
}
