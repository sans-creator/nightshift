import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findVersion, isLockfile, managerFromTracked, parseNpmLock, parsePnpmLock, parseYarnLock, readLocked } from "./lockfile.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("lockfile parsing", () => {
  it("decides the manager from tracked files, pnpm then yarn then npm", () => {
    expect(managerFromTracked(["package-lock.json", "yarn.lock"])).toBe("yarn");
    expect(managerFromTracked(["package-lock.json"])).toBe("npm");
    expect(managerFromTracked(["pnpm-lock.yaml", "yarn.lock"])).toBe("pnpm");
    expect(managerFromTracked(["src"])).toBeUndefined();
    expect(isLockfile("a/yarn.lock")).toBe(true);
    expect(isLockfile("package.json")).toBe(false);
  });

  it("reads npm lock v1 and v2/3", () => {
    const text = JSON.stringify({
      dependencies: { old: { version: "1.0.0" }, bare: {} },
      packages: { "": {}, "node_modules/jest": { version: "26.6.3" }, "node_modules/a/node_modules/b": { version: "9.9.9" } },
    });
    expect(parseNpmLock(text)).toEqual({ old: "1.0.0", jest: "26.6.3" });
  });

  it("reads pnpm importers (v9 and flat forms)", () => {
    const v9 = "importers:\n  .:\n    dependencies:\n      zod:\n        specifier: ^4\n        version: 4.6.7\n      '@a/b':\n        specifier: 1\n        version: 1.2.3(peer@1)\n  web:\n    dependencies:\n      next:\n        version: 16.0.0\n";
    expect(parsePnpmLock(v9)).toEqual({ zod: "4.6.7", "@a/b": "1.2.3" });
    const flat = "# c\n\ndependencies:\n  lodash: 4.17.21\n  nover:\ndevDependencies:\n  jest: 26.6.3\npackages:\n  x: 1.0.0\n";
    expect(parsePnpmLock(flat)).toEqual({ lodash: "4.17.21", jest: "26.6.3" });
  });

  it("reads yarn classic blocks by name@spec", () => {
    const text = '# yarn\n\n"@a/b@^1.0.0", "@a/b@^1.1.0":\n  version "1.2.0"\n\njest@^26.0.0:\n  version "26.6.3"\n';
    expect(parseYarnLock(text, { jest: "^26.0.0", "@a/b": "^1.1.0", missing: "1" })).toEqual({ jest: "26.6.3", "@a/b": "1.2.0" });
  });

  it("readLocked reads the manager's file and reports failures", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-lock-"));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/x": { version: "1.0.0" } } }));
    expect(await readLocked(dir, "npm", {})).toEqual({ ok: true, versions: { x: "1.0.0" } });
    writeFileSync(join(dir, "yarn.lock"), 'x@1:\n  version "1.0.1"\n');
    expect(await readLocked(dir, "yarn", { x: "1" })).toEqual({ ok: true, versions: { x: "1.0.1" } });
    writeFileSync(join(dir, "pnpm-lock.yaml"), "dependencies:\n  x: 1.0.2\n");
    expect(await readLocked(dir, "pnpm", {})).toEqual({ ok: true, versions: { x: "1.0.2" } });
    expect(await readLocked(dir, "pnpm", {})).toMatchObject({ ok: true });
    rmSync(join(dir, "package-lock.json"));
    expect(await readLocked(dir, "npm", {})).toMatchObject({ ok: false });
    writeFileSync(join(dir, "package-lock.json"), "{bad");
    expect(await readLocked(dir, "npm", {})).toMatchObject({ ok: false });
  });
});

describe("findVersion", () => {
  it.each([
    ["1.2.3", "1.2.3"],
    ["1.2.3-beta.1", "1.2.3-beta.1"],
    ["1.2.3-", "1.2.3"],
    ["v10.20.30(react@18.0.0)", "10.20.30"],
    ["1.2 then 4.5.6-rc.1)", "4.5.6-rc.1"],
    ["1.2.x", undefined],
    ["1..2.3", undefined],
    ["", undefined],
  ])("finds %j -> %j", (input, expected) => {
    expect(findVersion(input)).toBe(expected);
  });

  it("stays fast on long adversarial input", () => {
    const started = Date.now();
    expect(findVersion("1.".repeat(50_000))).toBe("1.1.1");
    expect(findVersion("1.1".repeat(50_000).replaceAll("1.1", "1."))).toBe("1.1.1");
    expect(findVersion("1.".repeat(1) + "x1.".repeat(50_000))).toBeUndefined();
    expect(findVersion("1".repeat(100_000) + ".1")).toBeUndefined();
    expect(findVersion("1.1.1-" + "-".repeat(100_000))).toBe("1.1.1-" + "-".repeat(100_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("installedMismatches", () => {
  it("names direct dependencies whose installed version differs from the lockfile", async () => {
    const { installedMismatches } = await import("./lockfile.js");
    const { mkdirSync } = await import("node:fs");
    dir = mkdtempSync(join(tmpdir(), "ns-inst-"));
    mkdirSync(join(dir, "node_modules/eslint"), { recursive: true });
    mkdirSync(join(dir, "node_modules/ok"), { recursive: true });
    mkdirSync(join(dir, "node_modules/nover"), { recursive: true });
    writeFileSync(join(dir, "node_modules/eslint/package.json"), '{"version":"10.17.0"}');
    writeFileSync(join(dir, "node_modules/ok/package.json"), '{"version":"1.0.0"}');
    writeFileSync(join(dir, "node_modules/nover/package.json"), "{}");
    const wrong = await installedMismatches(dir, { eslint: "7.30.0", ok: "1.0.0", gone: "2.0.0", nover: "1.0.0" }, ["eslint", "ok", "gone", "nover", "unpinned"]);
    expect(wrong).toEqual([
      "eslint: node_modules has 10.17.0, the lockfile pins 7.30.0",
      "gone: node_modules has not installed, the lockfile pins 2.0.0",
      "nover: node_modules has unknown, the lockfile pins 1.0.0",
    ]);
  });
});
