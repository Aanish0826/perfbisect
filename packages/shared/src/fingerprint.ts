import { z } from "zod";

export const containerLimitsSchema = z.object({
  memoryMb: z.number().int().positive(),
  cpus: z.number().positive(),
  pidsLimit: z.number().int().positive(),
});

export type ContainerLimits = z.infer<typeof containerLimitsSchema>;

export const environmentFingerprintSchema = z.object({
  os: z.string().min(1),
  arch: z.string().min(1),
  cpuModel: z.string().min(1),
  cpuCores: z.number().int().positive(),
  runnerType: z.enum(["docker", "local", "fake"]),
  image: z.string().min(1).optional(),
  containerLimits: containerLimitsSchema.optional(),
});

export type EnvironmentFingerprint = z.infer<typeof environmentFingerprintSchema>;

/** Raised when attempting to compare samples collected under incompatible environments. */
export class EnvironmentMismatchError extends Error {
  public readonly differences: readonly string[];

  public constructor(differences: readonly string[]) {
    super(
      `Refusing to compare benchmarks across incompatible environment fingerprints:\n${differences.map((d) => `  - ${d}`).join("\n")}`,
    );
    this.name = "EnvironmentMismatchError";
    this.differences = differences;
  }
}

/**
 * Verifies that two environment fingerprints match on OS, architecture, CPU model/cores,
 * runner type, Docker image, and container resource limits.
 */
export function assertFingerprintsCompatible(
  base: EnvironmentFingerprint,
  head: EnvironmentFingerprint,
): void {
  const diffs: string[] = [];

  if (base.os !== head.os) {
    diffs.push(`os: "${base.os}" vs "${head.os}"`);
  }
  if (base.arch !== head.arch) {
    diffs.push(`arch: "${base.arch}" vs "${head.arch}"`);
  }
  if (base.cpuModel !== head.cpuModel) {
    diffs.push(`cpuModel: "${base.cpuModel}" vs "${head.cpuModel}"`);
  }
  if (base.cpuCores !== head.cpuCores) {
    diffs.push(`cpuCores: ${base.cpuCores} vs ${head.cpuCores}`);
  }
  if (base.runnerType !== head.runnerType) {
    diffs.push(`runnerType: "${base.runnerType}" vs "${head.runnerType}"`);
  }
  if (base.image !== head.image) {
    diffs.push(`image: "${base.image ?? "none"}" vs "${head.image ?? "none"}"`);
  }

  const baseLim = base.containerLimits;
  const headLim = head.containerLimits;
  if ((baseLim === undefined) !== (headLim === undefined)) {
    diffs.push("containerLimits: present on one side only");
  } else if (baseLim !== undefined && headLim !== undefined) {
    if (baseLim.memoryMb !== headLim.memoryMb) {
      diffs.push(`containerLimits.memoryMb: ${baseLim.memoryMb} vs ${headLim.memoryMb}`);
    }
    if (baseLim.cpus !== headLim.cpus) {
      diffs.push(`containerLimits.cpus: ${baseLim.cpus} vs ${headLim.cpus}`);
    }
    if (baseLim.pidsLimit !== headLim.pidsLimit) {
      diffs.push(`containerLimits.pidsLimit: ${baseLim.pidsLimit} vs ${headLim.pidsLimit}`);
    }
  }

  if (diffs.length > 0) {
    throw new EnvironmentMismatchError(diffs);
  }
}
