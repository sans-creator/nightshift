import { defineConfig } from "vitest/config";

/** Spawns real Node processes and SIGKILLs one: it runs alone, after the rest, so its load cannot skew their timings. */
const PROCESS_TESTS = ["src/demo/crash.test.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "web/lib/**/*.test.ts"],
          exclude: PROCESS_TESTS,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: { name: "process", include: PROCESS_TESTS, sequence: { groupOrder: 1 } },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["lcov", "text"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts", "web/lib/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/test-support.ts", "web/lib/**/*.test.ts"],
    },
  },
});
