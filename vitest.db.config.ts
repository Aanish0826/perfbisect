import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/*/test/**/*.db.test.ts"],
    testTimeout: 60000,
    fileParallelism: false,
  },
});
