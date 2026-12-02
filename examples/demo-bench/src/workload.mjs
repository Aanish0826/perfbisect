// PERFBISECT_DEMO_SLOWDOWN_KNOB: change 10 -> 13 to inject ~30% CPU slowdown
export const WORKLOAD_PASSES = 10;
const ARRAY_LENGTH = 20_000;

function nextSeededInt(state) {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

function buildSeededArray(length) {
  const arr = new Int32Array(length);
  let seed = 0x12345678;
  for (let i = 0; i < length; i++) {
    seed = nextSeededInt(seed);
    arr[i] = seed;
  }
  return arr;
}

/**
 * Deterministic CPU workload: copies and sorts a fixed-seed Int32Array `WORKLOAD_PASSES` times.
 * Returns a checksum so V8 cannot dead-code-eliminate the work.
 */
export function runWorkload() {
  const template = buildSeededArray(ARRAY_LENGTH);
  let checksum = 0;

  for (let pass = 0; pass < WORKLOAD_PASSES; pass++) {
    const copy = new Int32Array(template);
    copy.sort();
    checksum = (checksum + (copy[0] ?? 0) + (copy[copy.length - 1] ?? 0)) | 0;
  }

  return checksum;
}
