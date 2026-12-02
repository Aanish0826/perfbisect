import { describe, expect, it } from "vitest";
import {
  DEFAULT_BENCHMARK_IMAGE,
  EnvironmentMismatchError,
  PerfBisectContractError,
  assertFingerprintsCompatible,
  parseBenchmarkOutput,
  parsePerfBisectConfig,
  type EnvironmentFingerprint,
} from "../src/index.js";

describe("parsePerfBisectConfig", () => {
  it("applies documented defaults when minimal config is provided", () => {
    const cfg = parsePerfBisectConfig("run: node bench.js\n");
    expect(cfg).toEqual({
      run: "node bench.js",
      samples: 30,
      warmup: 5,
      threshold_pct: 5,
      alpha: 0.01,
      image: DEFAULT_BENCHMARK_IMAGE,
      fail_on_regression: false,
    });
  });

  it("accepts full valid config including setup and custom image", () => {
    const cfg = parsePerfBisectConfig(`
setup: npm ci --ignore-scripts
run: node dist/bench.js
samples: 15
warmup: 2
threshold_pct: 7.5
alpha: 0.05
image: node:22-alpine
fail_on_regression: true
`);
    expect(cfg.setup).toBe("npm ci --ignore-scripts");
    expect(cfg.samples).toBe(15);
    expect(cfg.warmup).toBe(2);
    expect(cfg.threshold_pct).toBe(7.5);
    expect(cfg.alpha).toBe(0.05);
    expect(cfg.image).toBe("node:22-alpine");
    expect(cfg.fail_on_regression).toBe(true);
  });

  it("rejects samples < 10 with a clear error message", () => {
    expect(() => parsePerfBisectConfig("run: node b.js\nsamples: 9\n")).toThrowError(
      PerfBisectContractError,
    );
    try {
      parsePerfBisectConfig("run: node b.js\nsamples: 9\n");
    } catch (err) {
      expect((err as Error).message).toContain("samples must be >= 10");
    }
  });

  it("rejects hostile image strings (flag injection, whitespace, path traversal, shell chars)", () => {
    const hostileImages = [
      "--privileged",
      "-v /var/run/docker.sock:/var/run/docker.sock",
      "node:20; rm -rf /",
      "node:20 && whoami",
      "node:20/../../etc/passwd",
      "node:20$(id)",
      "node:20`id`",
    ];

    for (const image of hostileImages) {
      expect(() => parsePerfBisectConfig(`run: node b.js\nimage: "${image}"\n`)).toThrowError(
        PerfBisectContractError,
      );
    }
  });

  it("rejects unknown fields, NUL bytes, non-object YAML, and oversized configs", () => {
    expect(() => parsePerfBisectConfig("run: node b.js\ndocker_privileged: true\n")).toThrowError(
      PerfBisectContractError,
    );

    expect(() => parsePerfBisectConfig('run: "node b.js\\u0000"')).toThrowError(
      PerfBisectContractError,
    );

    expect(() => parsePerfBisectConfig("- item1\n- item2\n")).toThrowError(PerfBisectContractError);

    const huge = `run: "${"a".repeat(70_000)}"\n`;
    expect(() => parsePerfBisectConfig(huge)).toThrowError(PerfBisectContractError);
  });
});

describe("parseBenchmarkOutput", () => {
  it("parses valid benchmark records", () => {
    const records = parseBenchmarkOutput(
      JSON.stringify([
        { name: "parse", unit: "ms", value: 12.4, direction: "lower_is_better" },
        { name: "throughput", unit: "ops/s", value: 5000, direction: "higher_is_better" },
      ]),
    );
    expect(records).toHaveLength(2);
    expect(records[0]?.name).toBe("parse");
  });

  it("rejects empty arrays, non-positive values, extra fields, and inconsistent metadata", () => {
    expect(() => parseBenchmarkOutput("[]")).toThrowError(PerfBisectContractError);
    expect(() =>
      parseBenchmarkOutput(
        JSON.stringify([{ name: "x", unit: "ms", value: 0, direction: "lower_is_better" }]),
      ),
    ).toThrowError(PerfBisectContractError);
    expect(() =>
      parseBenchmarkOutput(
        JSON.stringify([{ name: "x", unit: "ms", value: -5, direction: "lower_is_better" }]),
      ),
    ).toThrowError(PerfBisectContractError);
    expect(() =>
      parseBenchmarkOutput(
        JSON.stringify([
          { name: "x", unit: "ms", value: 10, direction: "lower_is_better", extra: 1 },
        ]),
      ),
    ).toThrowError(PerfBisectContractError);
    expect(() =>
      parseBenchmarkOutput(
        JSON.stringify([
          { name: "x", unit: "ms", value: 10, direction: "lower_is_better" },
          { name: "x", unit: "us", value: 10000, direction: "lower_is_better" },
        ]),
      ),
    ).toThrowError(PerfBisectContractError);
  });
});

describe("assertFingerprintsCompatible", () => {
  const baseFp: EnvironmentFingerprint = {
    os: "linux",
    arch: "x64",
    cpuModel: "AMD EPYC 7763",
    cpuCores: 4,
    runnerType: "docker",
    image: "node:20-bookworm-slim",
    containerLimits: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
  };

  it("passes when fingerprints match", () => {
    expect(() => {
      assertFingerprintsCompatible(baseFp, { ...baseFp });
    }).not.toThrow();
  });

  it("throws EnvironmentMismatchError on CPU, OS, image, or container limit differences", () => {
    expect(() => {
      assertFingerprintsCompatible(baseFp, {
        ...baseFp,
        cpuModel: "Intel Xeon",
        containerLimits: { memoryMb: 1024, cpus: 1, pidsLimit: 64 },
      });
    }).toThrowError(EnvironmentMismatchError);
  });
});
