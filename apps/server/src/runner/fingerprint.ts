import os from "node:os";
import type { ContainerLimits, EnvironmentFingerprint } from "@perfbisect/shared";

/**
 * Collects the host CPU/OS environment fingerprint combined with runner metadata.
 */
export function collectEnvironmentFingerprint(options: {
  runnerType: "docker" | "local" | "fake";
  image?: string;
  containerLimits?: ContainerLimits;
}): EnvironmentFingerprint {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model.trim() || "unknown";
  const cpuCores = Math.max(1, cpus.length);

  return {
    os: options.runnerType === "docker" ? "linux" : os.platform(),
    arch: os.arch(),
    cpuModel,
    cpuCores,
    runnerType: options.runnerType,
    ...(options.image !== undefined ? { image: options.image } : {}),
    ...(options.containerLimits !== undefined ? { containerLimits: options.containerLimits } : {}),
  };
}
