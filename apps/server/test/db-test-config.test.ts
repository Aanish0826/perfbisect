import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  assertCurrentDatabaseIsTest,
  assertTestDatabaseName,
  resolveTestDatabaseUrls,
  truncateTestTables,
} from "../src/db/test-database.js";

describe("DB test database isolation guardrails", () => {
  it("derives a _test database and postgres maintenance URL from dev DATABASE_URL", () => {
    const resolved = resolveTestDatabaseUrls({
      databaseUrl: "postgres://perfbisect:pw@localhost:5432/perfbisect?sslmode=disable",
    });

    expect(resolved.databaseName).toBe("perfbisect_test");
    expect(resolved.testDatabaseUrl).toBe(
      "postgres://perfbisect:pw@localhost:5432/perfbisect_test?sslmode=disable",
    );
    expect(resolved.maintenanceDatabaseUrl).toBe(
      "postgres://perfbisect:pw@localhost:5432/postgres?sslmode=disable",
    );
  });

  it("keeps an existing _test suffix without doubling it (CI mode)", () => {
    const resolved = resolveTestDatabaseUrls({
      databaseUrl: "postgres://perfbisect:pw@localhost:5432/perfbisect_test",
    });

    expect(resolved.databaseName).toBe("perfbisect_test");
    expect(resolved.testDatabaseUrl).toBe(
      "postgres://perfbisect:pw@localhost:5432/perfbisect_test",
    );
    expect(resolved.maintenanceDatabaseUrl).toBe(
      "postgres://perfbisect:pw@localhost:5432/postgres",
    );
  });

  it("refuses non-_test databases in TEST_DATABASE_URL or assertTestDatabaseName", () => {
    expect(() =>
      resolveTestDatabaseUrls({
        databaseUrl: "postgres://perfbisect:pw@localhost:5432/perfbisect",
        testDatabaseUrl: "postgres://perfbisect:pw@localhost:5432/perfbisect",
      }),
    ).toThrow(/must end with "_test"/);

    expect(() => assertTestDatabaseName("perfbisect")).toThrow(/must end with "_test"/);
    expect(() => assertTestDatabaseName("postgres")).toThrow(/must end with "_test"/);
    expect(() => assertTestDatabaseName('bad_test"; DROP DATABASE perfbisect;--')).toThrow(
      /Invalid test database name/,
    );
    expect(assertTestDatabaseName("perfbisect_test")).toBe("perfbisect_test");
  });

  it("rejects missing URLs, empty DB names, and non-postgres protocols", () => {
    expect(() => resolveTestDatabaseUrls({})).toThrow(/DATABASE_URL/);
    expect(() =>
      resolveTestDatabaseUrls({ databaseUrl: "postgres://user:pw@localhost:5432/" }),
    ).toThrow(/database name/);
    expect(() =>
      resolveTestDatabaseUrls({ databaseUrl: "http://localhost:5432/perfbisect" }),
    ).toThrow(/postgres:\/\//);
  });

  it("refuses table truncation when current_database() does not end with _test", async () => {
    const querySpy = vi.fn().mockResolvedValue({ rows: [{ db_name: "perfbisect" }] });
    const fakePool = { query: querySpy } as unknown as Pool;

    await expect(assertCurrentDatabaseIsTest(fakePool)).rejects.toThrow(/must end with "_test"/);
    await expect(truncateTestTables(fakePool)).rejects.toThrow(/must end with "_test"/);
    expect(querySpy).toHaveBeenCalledTimes(2);
  });

  it("truncates public non-migration tables when connected to a _test database", async () => {
    const querySpy = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ db_name: "perfbisect_test" }] })
      .mockResolvedValueOnce({ rows: [{ tablename: "jobs" }, { tablename: "repositories" }] })
      .mockResolvedValueOnce({ rows: [] });
    const fakePool = { query: querySpy } as unknown as Pool;

    await truncateTestTables(fakePool);

    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(querySpy).toHaveBeenNthCalledWith(
      3,
      'TRUNCATE TABLE "jobs", "repositories" RESTART IDENTITY CASCADE',
    );
  });
});
