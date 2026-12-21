import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDependencyChanges, dependencyChanges, withDependencyChanges } from "./manifest.js";

const before = JSON.stringify({ name: "t", dependencies: { axios: "0.27.2", left: "1.0.0" }, devDependencies: { jest: "29.0.0" } }, null, 2);
const after = JSON.stringify({ name: "t", dependencies: { axios: "1.7.9", added: "2.0.0" }, devDependencies: { jest: "29.0.0" } }, null, 2);

describe("dependencyChanges", () => {
  it("lists changed, added and removed specs per section", () => {
    expect(dependencyChanges(before, after)).toEqual([
      { section: "dependencies", pkg: "added", to: "2.0.0" },
      { section: "dependencies", pkg: "axios", from: "0.27.2", to: "1.7.9" },
      { section: "dependencies", pkg: "left", from: "1.0.0" },
    ]);
  });

  it("is undefined for text that is not a manifest", () => {
    expect(dependencyChanges("nope", after)).toBeUndefined();
    expect(dependencyChanges(before, JSON.stringify({ dependencies: [] }))).toBeUndefined();
  });
});

describe("withDependencyChanges", () => {
  it("sets and removes specs, keeping the indentation, other fields and the final newline", () => {
    const text = `${JSON.stringify({ name: "t", dependencies: { axios: "0.27.2", left: "1.0.0" } }, null, 4)}\n`;
    const next = withDependencyChanges(text, [
      { section: "dependencies", pkg: "axios", from: "0.27.2", to: "1.7.9" },
      { section: "dependencies", pkg: "left", from: "1.0.0" },
      { section: "devDependencies", pkg: "vitest", to: "5.0.0" },
    ]);
    expect(next).toBe(`${JSON.stringify({ name: "t", dependencies: { axios: "1.7.9" }, devDependencies: { vitest: "5.0.0" } }, null, 4)}\n`);
    expect(withDependencyChanges("[]", [])).toBeUndefined();
  });
});

describe("applyDependencyChanges", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes package.json in place, and reports a broken or missing manifest", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-manifest-"));
    writeFileSync(join(dir, "package.json"), before);
    expect(await applyDependencyChanges(dir, [{ section: "dependencies", pkg: "axios", to: "1.7.9" }])).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies.axios).toBe("1.7.9");
    writeFileSync(join(dir, "package.json"), "{oops");
    expect(await applyDependencyChanges(dir, [])).toEqual({ ok: false, message: "package.json is not a valid manifest" });
    rmSync(join(dir, "package.json"));
    expect((await applyDependencyChanges(dir, [])).ok).toBe(false);
  });
});
