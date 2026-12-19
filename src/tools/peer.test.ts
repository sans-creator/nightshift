import { describe, expect, it } from "vitest";
import { conflictExcerpt, conflictingPackages, isPeerConflict } from "./peer.js";

const NPM = [
  "npm error code ERESOLVE",
  "npm error While resolving: eslint-plugin-jest@29.18.2",
  "npm error Found: eslint@8.57.0",
  "npm error   dev eslint@\"10.17.0\" from the root project",
  "npm error Could not resolve dependency:",
  "npm error   dev eslint-config-airbnb-base@\"^14.0.0\" from the root project",
  "npm error   peer eslint@\"^5.16.0 || ^6.1.0\" from eslint-config-airbnb-base@14.2.1",
  "npm error Fix the upstream dependency conflict, or retry",
].join("\n");

describe("peer conflicts", () => {
  it("recognises npm's ERESOLVE output and nothing else", () => {
    expect(isPeerConflict(NPM)).toBe(true);
    expect(isPeerConflict("npm error code E404")).toBe(false);
  });

  it("names the root dependencies in the conflict, scoped ones included", () => {
    expect(conflictingPackages(NPM).sort()).toEqual(["eslint", "eslint-config-airbnb-base", "eslint-plugin-jest"]);
    expect(conflictingPackages('npm error   dev @scope/x@"^1" from the root project')).toEqual(["@scope/x"]);
    expect(conflictingPackages("nothing here\nbare from the root project")).toEqual([]);
  });

  it("is fast on adversarial input", () => {
    const started = performance.now();
    conflictingPackages(`${" ".repeat(50_000)} from the root project`);
    conflictExcerpt("x".repeat(50_000));
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("excerpts the explaining lines, or falls back to everything", () => {
    expect(conflictExcerpt(NPM)).toContain('Found: eslint@8.57.0; dev eslint@"10.17.0" from the root project');
    expect(conflictExcerpt(NPM)).not.toContain("npm error");
    expect(conflictExcerpt("plain\nlines")).toBe("plain; lines");
  });
});

import { installDetail, tailAtLine, tidyInstallReason } from "./peer.js";

describe("install detail", () => {
  it("cuts at a line boundary and keeps conflict lines", () => {
    expect(tailAtLine("short", 50)).toBe("short");
    expect(tailAtLine("first line\nsecond line", 14)).toBe("second line");
    expect(tailAtLine("abcdefghij", 4)).toBe("ghij");
    expect(installDetail("npm error code ERESOLVE\nnpm error Found: eslint@8\nnpm error noise")).toContain("Found: eslint@8");
    expect(installDetail("a\nb")).toBe("a\nb");
  });
  it("tidies stored reasons", () => {
    expect(tidyInstallReason("other")).toBe("other");
    expect(tidyInstallReason("Installing x failed: one line")).toBe("Installing x failed: one line");
    expect(tidyInstallReason("Installing x failed: or   dev y\nnpm error Found: z")).toBe("Installing x failed: Found: z");
  });
});
