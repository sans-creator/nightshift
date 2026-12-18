import { describe, expect, it } from "vitest";
import type { RunFailure } from "../tools/exec.js";
import {
  NO_TEST_SCRIPT_REASON,
  classifyFailure,
  describeFailure,
  isCodeFailure,
  type FailedResult,
} from "./failure-class.js";

const exit = (stdout: string, stderr = ""): RunFailure => ({
  ok: false,
  reason: "nonzero-exit",
  exitCode: 1,
  stdout,
  stderr,
  durationMs: 1,
  truncated: false,
});

const timeout: RunFailure = { ...exit(""), reason: "timeout", exitCode: null };
const spawnFailed: RunFailure = { ...exit(""), reason: "spawn-failed", exitCode: null };

describe("classifyFailure", () => {
  it("maps a plain non-zero exit to its phase", () => {
    expect(classifyFailure("install", exit("boom"))).toBe("install-failed");
    expect(classifyFailure("build", exit("tsc error"))).toBe("build-failed");
    expect(classifyFailure("test", exit("3 tests failed"))).toBe("tests-failed");
  });

  it.each([
    ["npm", 'npm error Missing script: "build"'],
    ["pnpm", " ERR_PNPM_NO_SCRIPT  Missing script: build"],
    ["yarn", 'error Command "build" not found.'],
    ["yarn v1", "error Couldn't find a script named \"build\"."],
  ])("recognises a missing script (%s)", (_manager, text) => {
    expect(classifyFailure("build", exit("", text))).toBe("script-missing");
    expect(classifyFailure("test", exit(text))).toBe("script-missing");
  });

  it("treats timeouts and spawn failures as environment problems", () => {
    for (const phase of ["install", "build", "test"] as const) {
      expect(classifyFailure(phase, timeout)).toBe("environment");
      expect(classifyFailure(phase, spawnFailed)).toBe("environment");
    }
  });

  it("treats network errors during install as environment problems", () => {
    expect(classifyFailure("install", exit("", "npm error code ENOTFOUND registry.npmjs.org"))).toBe("environment");
    expect(classifyFailure("install", exit("", "read ECONNRESET"))).toBe("environment");
  });

  it("does not mistake a missing-script wording during install for a missing script", () => {
    expect(classifyFailure("install", exit("Missing script: postinstall"))).toBe("install-failed");
  });

  it("handles argument and lockfile failures without output", () => {
    const noLockfile: FailedResult = { ok: false, reason: "no-lockfile", message: "none" };
    const invalid: FailedResult = { ok: false, reason: "invalid-argument", message: "bad" };
    expect(classifyFailure("install", noLockfile)).toBe("environment");
    expect(classifyFailure("install", invalid)).toBe("install-failed");
    expect(classifyFailure("test", invalid)).toBe("environment");
  });
});

describe("lint", () => {
  it("is classified, sent to Tirion and described honestly", () => {
    expect(classifyFailure("lint", exit("1 problem"))).toBe("lint-failed");
    expect(isCodeFailure("lint-failed")).toBe(true);
    expect(describeFailure("lint-failed", { pkg: "eslint", from: "8", to: "10" }, "")).toBe("eslint 8 -> 10 breaks the lint.");
  });
});

describe("isCodeFailure", () => {
  it("is true only for build and test failures", () => {
    expect(isCodeFailure("build-failed")).toBe(true);
    expect(isCodeFailure("tests-failed")).toBe(true);
    for (const other of ["install-failed", "script-missing", "environment"] as const) {
      expect(isCodeFailure(other)).toBe(false);
    }
  });
});

describe("describeFailure", () => {
  const item = { pkg: "cors", from: "2.8.5", to: "2.8.6" };

  it("names the actual failure class", () => {
    expect(describeFailure("install-failed", item, "x")).toBe("Installing cors@2.8.6 failed: x");
    expect(describeFailure("build-failed", item, "y")).toBe("cors 2.8.5 -> 2.8.6 breaks the build. y");
    expect(describeFailure("tests-failed", item, "")).toBe("cors 2.8.5 -> 2.8.6 breaks the tests.");
    expect(describeFailure("script-missing", item, "z")).toBe(
      "A script needed to verify cors 2.8.5 -> 2.8.6 is missing in the target: z",
    );
    expect(describeFailure("environment", item, "t")).toBe(
      "Environment problem (timeout, spawn failure or network) while verifying cors 2.8.5 -> 2.8.6: t",
    );
  });

  it("only the code classes claim a break", () => {
    for (const other of ["install-failed", "script-missing", "environment"] as const) {
      expect(describeFailure(other, item, "d")).not.toMatch(/breaks the/);
    }
    expect(NO_TEST_SCRIPT_REASON).not.toMatch(/breaks/);
  });
});
