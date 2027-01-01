import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["shared/**/*.test.ts", "server/**/*.test.ts", "client/**/*.test.ts", "tools/**/*.test.mjs"],
    exclude: ["node_modules/**", "dist/**", ".cache/**"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
