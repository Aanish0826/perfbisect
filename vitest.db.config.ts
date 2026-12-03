import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/*/test/**/*.db.test.ts"],
    globalSetup: ["apps/server/test/db-global-setup.ts"],
    testTimeout: 60000,
    fileParallelism: false,
  },
});
