import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "web/lib/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["lcov", "text"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts", "web/lib/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/test-support.ts", "web/lib/**/*.test.ts"],
    },
  },
});
