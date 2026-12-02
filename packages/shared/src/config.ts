import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const DEFAULT_BENCHMARK_IMAGE = "node:20-bookworm-slim";
export const MIN_CONFIG_SAMPLES = 10;
export const MAX_CONFIG_SAMPLES = 1000;
export const MAX_CONFIG_BYTES = 64 * 1024;
export const MAX_OUTPUT_RECORDS = 10_000;

const DOCKER_IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

const safeCommandString = z
  .string()
  .trim()
  .min(1, { message: "must be a non-empty command string" })
  .max(4096, { message: "must not exceed 4096 characters" })
  .refine((val) => !val.includes("\0"), {
    message: "must not contain NUL bytes",
  });

const dockerImageSchema = z
  .string()
  .trim()
  .min(1, { message: "image must be non-empty" })
  .max(255, { message: "image reference exceeds 255 characters" })
  .refine((val) => DOCKER_IMAGE_REGEX.test(val) && !val.includes("..") && !val.includes("//"), {
    message:
      "image must be a valid OCI image reference (alphanumeric start, no whitespace, flags, or path traversal)",
  });

export const perfBisectConfigSchema = z
  .object({
    setup: safeCommandString.optional(),
    run: safeCommandString,
    samples: z
      .number()
      .int({ message: "samples must be an integer" })
      .min(MIN_CONFIG_SAMPLES, {
        message: `samples must be >= ${MIN_CONFIG_SAMPLES} (normal approximation accuracy degrades for smaller samples)`,
      })
      .max(MAX_CONFIG_SAMPLES, {
        message: `samples must be <= ${MAX_CONFIG_SAMPLES}`,
      })
      .default(30),
    warmup: z
      .number()
      .int({ message: "warmup must be an integer" })
      .min(0, { message: "warmup must be >= 0" })
      .max(100, { message: "warmup must be <= 100" })
      .default(5),
    threshold_pct: z
      .number()
      .finite({ message: "threshold_pct must be a finite number" })
      .min(0, { message: "threshold_pct must be >= 0" })
      .max(1000, { message: "threshold_pct must be <= 1000" })
      .default(5),
    alpha: z
      .number()
      .finite({ message: "alpha must be a finite number" })
      .gt(0, { message: "alpha must be > 0" })
      .lt(1, { message: "alpha must be < 1" })
      .default(0.01),
    image: dockerImageSchema.default(DEFAULT_BENCHMARK_IMAGE),
    fail_on_regression: z.boolean().default(false),
  })
  .strict();

export type PerfBisectConfig = z.infer<typeof perfBisectConfigSchema>;

const labelStringSchema = z
  .string()
  .trim()
  .min(1, { message: "must be a non-empty string" })
  .max(128, { message: "must not exceed 128 characters" })
  .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
    message: "must not contain control characters",
  });

export const benchmarkSampleSchema = z
  .object({
    name: labelStringSchema,
    unit: z
      .string()
      .trim()
      .min(1, { message: "unit must be non-empty" })
      .max(32, { message: "unit must not exceed 32 characters" })
      .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
        message: "unit must not contain control characters",
      }),
    value: z
      .number({ invalid_type_error: "value must be a number" })
      .finite({ message: "value must be a finite number (NaN/Infinity rejected)" })
      .positive({ message: "value must be > 0" }),
    direction: z.enum(["lower_is_better", "higher_is_better"]),
  })
  .strict();

export type BenchmarkSampleRecord = z.infer<typeof benchmarkSampleSchema>;

export const benchmarkOutputSchema = z
  .array(benchmarkSampleSchema)
  .min(1, { message: "benchmark output JSON must contain at least 1 record" })
  .max(MAX_OUTPUT_RECORDS, {
    message: `benchmark output JSON exceeds ${MAX_OUTPUT_RECORDS} records`,
  });

/** Error raised when perfbisect.yml or benchmark output JSON fails validation. */
export class PerfBisectContractError extends Error {
  public readonly issues: readonly string[];

  public constructor(prefix: string, issues: readonly string[]) {
    super(`${prefix}:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "PerfBisectContractError";
    this.issues = issues;
  }
}

function formatZodError(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "root";
    return `${path}: ${issue.message}`;
  });
}

/**
 * Parses and validates raw `perfbisect.yml` YAML text.
 */
export function parsePerfBisectConfig(yamlText: string): PerfBisectConfig {
  if (Buffer.byteLength(yamlText, "utf8") > MAX_CONFIG_BYTES) {
    throw new PerfBisectContractError("Invalid perfbisect.yml", [
      `file exceeds maximum allowed size of ${MAX_CONFIG_BYTES} bytes`,
    ]);
  }

  let raw: unknown;
  try {
    raw = parseYaml(yamlText, { maxAliasCount: 25 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new PerfBisectContractError("Invalid perfbisect.yml syntax", [msg]);
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PerfBisectContractError("Invalid perfbisect.yml", [
      "top-level YAML document must be a mapping/object",
    ]);
  }

  const parsed = perfBisectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PerfBisectContractError("Invalid perfbisect.yml", formatZodError(parsed.error));
  }
  return parsed.data;
}

/**
 * Parses and validates raw JSON written to `$PERFBISECT_OUT`.
 * Rejects non-JSON, empty arrays, NaN/Infinity/non-positive values, and inconsistent unit/direction metadata.
 */
export function parseBenchmarkOutput(jsonText: string): BenchmarkSampleRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new PerfBisectContractError("Invalid benchmark output JSON", [msg]);
  }

  const parsed = benchmarkOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PerfBisectContractError(
      "Invalid benchmark output JSON",
      formatZodError(parsed.error),
    );
  }

  const seen = new Map<string, { unit: string; direction: string }>();
  for (let i = 0; i < parsed.data.length; i++) {
    const rec = parsed.data[i];
    if (rec === undefined) continue;
    const prev = seen.get(rec.name);
    if (prev === undefined) {
      seen.set(rec.name, { unit: rec.unit, direction: rec.direction });
    } else if (prev.unit !== rec.unit || prev.direction !== rec.direction) {
      throw new PerfBisectContractError("Invalid benchmark output JSON", [
        `record[${i}] for benchmark "${rec.name}" has inconsistent metadata (expected unit="${prev.unit}", direction="${prev.direction}", received unit="${rec.unit}", direction="${rec.direction}")`,
      ]);
    }
  }

  return parsed.data;
}
