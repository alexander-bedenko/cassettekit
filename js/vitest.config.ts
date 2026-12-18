import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./src/setup.ts", "./test/env.ts"],
    testTimeout: 30_000,
  },
});
