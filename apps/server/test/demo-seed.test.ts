import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DemoSeedError,
  assertSeedDatabaseName,
  parseDemoSeedArgs,
  resolveExternalDemoRepoDir,
  resolveSeedDatabaseUrl,
} from "../src/demo-seed.js";

describe("demo:seed safety guards and argument parsing", () => {
  it("allows perfbisect dev DB and *_demo DBs while refusing _test and unrelated DBs", () => {
    expect(assertSeedDatabaseName("perfbisect")).toBe("perfbisect");
    expect(assertSeedDatabaseName("perfbisect_demo")).toBe("perfbisect_demo");

    expect(() => assertSeedDatabaseName("perfbisect_test")).toThrowError(DemoSeedError);
    expect(() => assertSeedDatabaseName("custom_test")).toThrowError(DemoSeedError);
    expect(() => assertSeedDatabaseName("production")).toThrowError(DemoSeedError);
    expect(() => assertSeedDatabaseName("")).toThrowError(DemoSeedError);

    expect(
      resolveSeedDatabaseUrl("postgres://perfbisect:perfbisect@localhost:5432/perfbisect"),
    ).toMatchObject({ databaseName: "perfbisect" });
    expect(
      resolveSeedDatabaseUrl("postgresql://user:pass@localhost:5432/local_demo"),
    ).toMatchObject({ databaseName: "local_demo" });

    expect(() =>
      resolveSeedDatabaseUrl("postgres://perfbisect:perfbisect@localhost:5432/perfbisect_test"),
    ).toThrowError(/must never touch \*_test/);
    expect(() => resolveSeedDatabaseUrl(undefined)).toThrowError(/DATABASE_URL is required/);
  });

  it("places demo repo outside project folder by default and rejects inside-project dirs", () => {
    const fakeRoot = path.resolve(path.sep, "workspace", "perfbisect");
    const defaultParsed = parseDemoSeedArgs([], fakeRoot);
    expect(defaultParsed.runner).toBe("docker");
    expect(defaultParsed.repoFullName).toBe("demo/perfbisect-demo");
    expect(defaultParsed.repoDir).toBe(path.resolve(fakeRoot, "..", "perfbisect-demo-repo"));

    const fakeFlagParsed = parseDemoSeedArgs(
      ["--runner", "fake", "--repo", "Aanish0826/perfbisect-demo"],
      fakeRoot,
    );
    expect(fakeFlagParsed.runner).toBe("fake");
    expect(fakeFlagParsed.repoFullName).toBe("Aanish0826/perfbisect-demo");

    expect(() =>
      resolveExternalDemoRepoDir(fakeRoot, path.join(fakeRoot, "tmp-demo")),
    ).toThrowError(/must be outside/);
    expect(() => parseDemoSeedArgs(["--runner=bad"], fakeRoot)).toThrowError(DemoSeedError);
  });
});
