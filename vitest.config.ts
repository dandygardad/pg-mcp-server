import { defineConfig } from "vitest/config";

// Each file works in a schema named after its process, so files can run side by side.
// maxWorkers and maxConcurrency keep the number of database connections low.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], pool: "forks", maxWorkers: 4, minWorkers: 1, maxConcurrency: 4, testTimeout: 30000, hookTimeout: 30000 },
});
