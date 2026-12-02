import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/*/test/**/*.docker.test.ts"],
    testTimeout: 120000,
  },
});
