import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSmeeLaunchSpec,
  parseDotEnv,
  resolveNpxCliPath,
  validatePort,
  validateSmeeUrl,
} from "../../../scripts/dev-smee.mjs";

describe("dev-smee helpers", () => {
  it("parses .env key/value pairs and strips matching quotes", () => {
    const parsed = parseDotEnv(`
# comment
PORT=3005
SMEE_URL="https://smee.io/testChannel123"
SINGLE='hello'
EMPTY=
`);
    expect(parsed).toEqual({
      PORT: "3005",
      SMEE_URL: "https://smee.io/testChannel123",
      SINGLE: "hello",
      EMPTY: "",
    });
  });

  it("validates SMEE_URL strictly as https://smee.io/<channel> without echoing the URL", () => {
    expect(validateSmeeUrl("https://smee.io/abc123")).toBe("https://smee.io/abc123");

    const badUrls = [
      undefined,
      "",
      "http://smee.io/abc123",
      "https://example.com/abc123",
      "https://smee.io/",
      "https://smee.io/abc 123",
      "not a url",
    ];

    for (const bad of badUrls) {
      expect(() => validateSmeeUrl(bad)).toThrowError();
    }

    let errMsg = "";
    try {
      validateSmeeUrl("https://evil.example/secret-channel");
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).not.toContain("secret-channel");
  });

  it("validates PORT and defaults blank values to 3000", () => {
    expect(validatePort(undefined)).toBe(3000);
    expect(validatePort("")).toBe(3000);
    expect(validatePort("8080")).toBe(8080);

    for (const bad of ["0", "65536", "-1", "3000abc", "abc"]) {
      expect(() => validatePort(bad)).toThrowError();
    }
  });

  it("builds process.execPath launch args with --url=, --target=127.0.0.1, and .env fallback", () => {
    const envContent = "PORT=4100\nSMEE_URL=https://smee.io/myChan99\n";

    // When local smee-client bin is resolved
    const directSpec = buildSmeeLaunchSpec({
      env: {},
      envFileContent: envContent,
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      smeeBinPath: "D:\\repo\\node_modules\\smee-client\\bin\\smee-client.js",
    });
    expect(directSpec.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(directSpec.args).toEqual([
      "D:\\repo\\node_modules\\smee-client\\bin\\smee-client.js",
      "--url=https://smee.io/myChan99",
      "--target=http://127.0.0.1:4100/webhook",
    ]);
    expect(directSpec.targetUrl).toBe("http://127.0.0.1:4100/webhook");

    // When falling back to npx-cli.js (no .cmd binary)
    const npxSpec = buildSmeeLaunchSpec({
      env: { PORT: "3000" },
      envFileContent: envContent,
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      smeeBinPath: undefined,
      npxCliPath: "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    });
    expect(npxSpec.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(npxSpec.args).toEqual([
      "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
      "--yes",
      "smee-client",
      "--url=https://smee.io/myChan99",
      "--target=http://127.0.0.1:3000/webhook",
    ]);
    expect(npxSpec.args.join(" ")).not.toContain(".cmd");
    expect(npxSpec.targetUrl).not.toContain("localhost");
  });

  it("resolves npx-cli.js relative to the running Node executable", () => {
    const resolved = resolveNpxCliPath();
    if (resolved !== undefined) {
      expect(path.basename(resolved)).toBe("npx-cli.js");
    }
  });
});
