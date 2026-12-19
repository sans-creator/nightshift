import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importPattern, packageInUse } from "./usage.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function repo(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), "ns-usage-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe("importPattern", () => {
  it.each([
    "const c = require('chalk');",
    'const c = require("chalk")',
    "import c from 'chalk';",
    "import { x } from \"chalk/source\";",
    "const c = await import('chalk');",
    "import 'chalk';",
  ])("matches %s", (code) => expect(importPattern("chalk").test(code)).toBe(true));

  it("does not match look-alikes", () => {
    expect(importPattern("chalk").test("require('chalk-template')")).toBe(false);
    expect(importPattern("uuid").test("const uuid = 1")).toBe(false);
    expect(importPattern("a.b").test("require('axb')")).toBe(false);
  });
});

describe("packageInUse", () => {
  it("finds an import in sources or tests, ignoring node_modules", async () => {
    const r = repo({
      "package.json": "{}",
      "src/a.js": "const x = require('uuid/v4');",
      "src/b.txt": "x",
      "node_modules/chalk/index.js": "require('chalk')",
    });
    expect(await packageInUse(r, "uuid", ["src", "test"])).toBe(true);
    expect(await packageInUse(r, "chalk", ["src", "test"])).toBe(false);
  });

  it("is false when nothing imports it, even with a missing dir", async () => {
    const r = repo({ "package.json": "{}", "src/a.js": "console.log(1)" });
    expect(await packageInUse(r, "chalk", ["src", "nope"])).toBe(false);
  });

  it("keeps @types packages and tools that package.json scripts run", async () => {
    const r = repo({ "package.json": '{"scripts":{"lint":"eslint ."}}', "src/a.js": "1" });
    expect(await packageInUse(r, "@types/node", ["src"])).toBe(true);
    expect(await packageInUse(r, "eslint", ["src"])).toBe(true);
    const broken = repo({ "src/a.js": "1" });
    expect(await packageInUse(broken, "eslint", ["src"])).toBe(false);
  });
});

describe("config references keep a package (eslint-plugin-security case)", () => {
  it("derives shorthand names", async () => {
    const { shorthandNames } = await import("./usage.js");
    expect(shorthandNames("eslint-plugin-security")).toEqual(["security"]);
    expect(shorthandNames("eslint-config-airbnb-base")).toEqual(["airbnb-base"]);
    expect(shorthandNames("eslint-config-prettier")).toEqual(["prettier"]);
    expect(shorthandNames("@scope/eslint-plugin")).toEqual(["@scope"]);
    expect(shorthandNames("@scope/eslint-plugin-x")).toEqual(["@scope/x"]);
    expect(shorthandNames("lodash")).toEqual([]);
  });

  it("keeps a plugin named in .eslintrc.json as plugins, extends or plugin:x/ config", async () => {
    for (const config of ['{"plugins":["security"]}', '{"extends":["plugin:security/recommended-legacy"]}', '{"extends":["airbnb-base"]}']) {
      const pkg = config.includes("airbnb") ? "eslint-config-airbnb-base" : "eslint-plugin-security";
      const r = repo({ "package.json": '{"devDependencies":{"x":"1"}}', ".eslintrc.json": config, "src/a.js": "1" });
      expect(await packageInUse(r, pkg, ["src"])).toBe(true);
      rmSync(r, { recursive: true, force: true });
    }
  });

  it("keeps packages used by jest, babel, prettier, lint-staged, husky and package.json config", async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["babel-preset-env", { ".babelrc": '{"presets":["env"]}' }],
      ["eslint-config-prettier", { ".eslintrc.json": '{"extends":["prettier"]}' }],
      ["lint-staged", { ".husky/pre-commit": "npx lint-staged" }],
      ["ts-jest", { "jest.config.js": "module.exports={preset:'ts-jest'}" }],
      ["prettier-plugin-x", { ".prettierrc": '{"plugins":["prettier-plugin-x"]}' }],
      ["eslint-plugin-jest", { "package.json": '{"eslintConfig":{"plugins":["jest"]}}' }],
    ];
    for (const [pkg, files] of cases) {
      const r = repo({ "package.json": "{}", "src/a.js": "1", ...files });
      expect(await packageInUse(r, pkg, ["src"])).toBe(true);
      rmSync(r, { recursive: true, force: true });
    }
  });

  it("does not count the dependency list itself, and still prunes a truly unused package", async () => {
    const r = repo({ "package.json": '{"devDependencies":{"eslint-plugin-security":"1.0.0"},"scripts":{"t":"jest"}}', ".eslintrc.json": '{"extends":["plugin:other/x"]}', "src/a.js": "1" });
    expect(await packageInUse(r, "eslint-plugin-security", ["src"])).toBe(false);
  });

  it("keeps a package a just-changed file references, but not its lockfile entry", async () => {
    const r = repo({ "package.json": "{}", "src/a.js": "1", "notes.txt": "uses eslint-plugin-security", "package-lock.json": "eslint-plugin-security" });
    expect(await packageInUse(r, "eslint-plugin-security", ["src"], ["notes.txt"])).toBe(true);
    expect(await packageInUse(r, "eslint-plugin-security", ["src"], ["package-lock.json", "gone.txt"])).toBe(false);
  });

  it("copes with a missing repo and a bare word that is not a quoted shorthand", async () => {
    expect(await packageInUse("/nonexistent/x", "eslint-plugin-security", [])).toBe(false);
    const r = repo({ "package.json": '{"scripts":{"a":"echo security"}}', "src/a.js": "1" });
    expect(await packageInUse(r, "eslint-plugin-security", ["src"])).toBe(false);
  });
});
