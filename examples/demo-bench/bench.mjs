import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { runWorkload } from "./src/workload.mjs";

const outPath = process.env.PERFBISECT_OUT;
if (!outPath) {
  console.error("PERFBISECT_OUT environment variable is required");
  process.exit(1);
}

const startNs = performance.now();
const checksum = runWorkload();
const elapsedMs = performance.now() - startNs;

if (!Number.isFinite(checksum)) {
  throw new Error("Unexpected non-finite checksum");
}

const results = [
  {
    name: "sort_seeded_array",
    unit: "ms",
    value: Math.max(0.001, elapsedMs),
    direction: "lower_is_better",
  },
];

writeFileSync(outPath, JSON.stringify(results), "utf8");
