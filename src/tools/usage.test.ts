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
