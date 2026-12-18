import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fingerprintTarget } from "./fingerprint.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function repo(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), "ns-fp-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const lock = (glob: string, other = "1"): string =>
  JSON.stringify({ packages: { "node_modules/glob": { version: glob }, "node_modules/other": { version: other } } });

const base = { "package-lock.json": lock("8.1.0"), "test/a.test.js": "t1", "src/x.js": "s1" };

describe("fingerprintTarget", () => {
  it("is stable, and changes with the tests or the package's lock entry only", async () => {
    const r = repo(base);
    const first = await fingerprintTarget(r, "glob", ["test"]);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprintTarget(r, "glob", ["test"])).toBe(first);
    writeFileSync(join(r, "src/x.js"), "changed source");
    writeFileSync(join(r, "package-lock.json"), lock("8.1.0", "2"));
    expect(await fingerprintTarget(r, "glob", ["test"])).toBe(first);
    writeFileSync(join(r, "test/a.test.js"), "t2");
    const afterTest = await fingerprintTarget(r, "glob", ["test"]);
    expect(afterTest).not.toBe(first);
    writeFileSync(join(r, "package-lock.json"), lock("9.0.0"));
    expect(await fingerprintTarget(r, "glob", ["test"])).not.toBe(afterTest);
  });

  it("sees test-named files outside the test dirs and skips node_modules", async () => {
    const r = repo({ ...base, "src/y.spec.js": "a", "node_modules/p/z.test.js": "n" });
    const first = await fingerprintTarget(r, "glob", ["test"]);
    writeFileSync(join(r, "node_modules/p/z.test.js"), "n2");
    expect(await fingerprintTarget(r, "glob", ["test"])).toBe(first);
    writeFileSync(join(r, "src/y.spec.js"), "b");
    expect(await fingerprintTarget(r, "glob", ["test"])).not.toBe(first);
  });

  it("falls back to lines of other lockfiles, a non-JSON npm lock, and no lock at all", async () => {
    const pnpm = repo({ "pnpm-lock.yaml": "glob@8.1.0:\nother@1:\n", "test/a.test.js": "t" });
    const a = await fingerprintTarget(pnpm, "glob", ["test"]);
    writeFileSync(join(pnpm, "pnpm-lock.yaml"), "glob@8.1.0:\nother@2:\n");
    expect(await fingerprintTarget(pnpm, "glob", ["test"])).toBe(a);
    writeFileSync(join(pnpm, "pnpm-lock.yaml"), "glob@9.0.0:\n");
    expect(await fingerprintTarget(pnpm, "glob", ["test"])).not.toBe(a);
    const broken = repo({ "package-lock.json": "{not json" });
    expect(await fingerprintTarget(broken, "glob", [])).toMatch(/^[0-9a-f]{64}$/);
    const none = repo({ "a.js": "1" });
    expect(await fingerprintTarget(none, "glob", [])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is undefined when the target cannot be read", async () => {
    expect(await fingerprintTarget("/nonexistent/nope", "glob", [])).toBeUndefined();
  });

  it("does not depend on file order", async () => {
    const r = repo({ ...base, "test/b.test.js": "t3" });
    const first = await fingerprintTarget(r, "glob", ["test"]);
    const r2 = repo({ "test/b.test.js": "t3", ...base });
    expect(await fingerprintTarget(r2, "glob", ["test"])).toBe(first);
  });
});
