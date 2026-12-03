import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Parses simple KEY=VALUE lines from a `.env` file without logging values.
 */
export function parseDotEnv(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * Validates that `SMEE_URL` is a valid `https://smee.io/<channel>` URL.
 * Does not include the URL value in error messages.
 */
export function validateSmeeUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (trimmed.length === 0) {
    throw new Error(
      "SMEE_URL is required in .env or environment variables (https://smee.io/<channel>).",
    );
  }
  if (/\s/.test(trimmed)) {
    throw new Error("SMEE_URL must not contain whitespace.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("SMEE_URL must be a valid https://smee.io/<channel> URL.");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "smee.io") {
    throw new Error("SMEE_URL must use https://smee.io/<channel>.");
  }
  if (parsed.pathname.length <= 1) {
    throw new Error("SMEE_URL must include a non-empty channel path (https://smee.io/<channel>).");
  }
  return parsed.toString();
}

/**
 * Validates that `PORT` is an integer between 1 and 65535 (defaults to 3000 when blank).
 */
export function validatePort(rawPort) {
  const trimmed = typeof rawPort === "string" ? rawPort.trim() : "";
  if (trimmed.length === 0) {
    return 3000;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`PORT must be an integer between 1 and 65535, received "${trimmed}".`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, received "${trimmed}".`);
  }
  return port;
}

export function resolveLocalSmeeBin() {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("smee-client/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const binRel =
      typeof pkg.bin === "string"
        ? pkg.bin
        : typeof pkg.bin === "object" && pkg.bin !== null
          ? (pkg.bin["smee-client"] ?? Object.values(pkg.bin)[0])
          : undefined;
    if (typeof binRel === "string" && binRel.length > 0) {
      const resolved = path.resolve(path.dirname(pkgPath), binRel);
      if (existsSync(resolved)) {
        return resolved;
      }
    }
  } catch {
    // smee-client is not installed locally; caller can fall back to npx-cli.js.
  }
  return undefined;
}

export function resolveNpxCliPath(execPath = process.execPath, platform = process.platform) {
  const execDir = path.dirname(execPath);
  const candidates =
    platform === "win32"
      ? [path.join(execDir, "node_modules", "npm", "bin", "npx-cli.js")]
      : [
          path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
          path.join(execDir, "node_modules", "npm", "bin", "npx-cli.js"),
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Builds the `process.execPath` spawn specification for `smee-client` using `--url=` and
 * `--target=http://127.0.0.1:<PORT>/webhook` (avoiding `.cmd` spawns on Windows Node 24
 * and avoiding `localhost` IPv6 `::1` resolution).
 */
export function buildSmeeLaunchSpec(options = {}) {
  const fileEnv = options.envFileContent !== undefined ? parseDotEnv(options.envFileContent) : {};
  const procEnv = options.env ?? process.env;

  const rawSmeeUrl =
    procEnv["SMEE_URL"] !== undefined && procEnv["SMEE_URL"].trim().length > 0
      ? procEnv["SMEE_URL"]
      : fileEnv["SMEE_URL"];
  const rawPort =
    procEnv["PORT"] !== undefined && procEnv["PORT"].trim().length > 0
      ? procEnv["PORT"]
      : fileEnv["PORT"];

  const smeeUrl = validateSmeeUrl(rawSmeeUrl);
  const port = validatePort(rawPort);
  const targetUrl = `http://127.0.0.1:${port}/webhook`;

  const execPath = options.execPath ?? process.execPath;
  const smeeBinPath = "smeeBinPath" in options ? options.smeeBinPath : resolveLocalSmeeBin();

  if (smeeBinPath !== undefined) {
    return {
      command: execPath,
      args: [smeeBinPath, `--url=${smeeUrl}`, `--target=${targetUrl}`],
      targetUrl,
      port,
    };
  }

  const npxCliPath = "npxCliPath" in options ? options.npxCliPath : resolveNpxCliPath(execPath);
  if (npxCliPath !== undefined) {
    return {
      command: execPath,
      args: [npxCliPath, "--yes", "smee-client", `--url=${smeeUrl}`, `--target=${targetUrl}`],
      targetUrl,
      port,
    };
  }

  throw new Error(
    "Could not locate smee-client binary or Node's npx-cli.js; install smee-client or run npx smee-client directly.",
  );
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = path.join(repoRoot, ".env");
  const envFileContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : undefined;

  let spec;
  try {
    spec = buildSmeeLaunchSpec({ envFileContent });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  console.log(`Forwarding smee channel to ${spec.targetUrl}`);
  const child = spawn(spec.command, spec.args, {
    stdio: "inherit",
    shell: false,
  });

  child.on("exit", (code) => {
    process.exit(code ?? 0);
  });
}
