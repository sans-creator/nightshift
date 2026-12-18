import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureLocalExcludes } from "./exclude.js";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const file = (): string => join(dir, ".git", "info", "exclude");

describe("ensureLocalExcludes", () => {
  it("adds the entries once and does not duplicate them on a second run", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-excl-"));
    mkdirSync(join(dir, ".git"));
    expect(await ensureLocalExcludes(dir)).toEqual({ ok: true, added: [".scannerwork/", "coverage/"] });
    expect(await ensureLocalExcludes(dir)).toEqual({ ok: true, added: [] });
    expect(readFileSync(file(), "utf8")).toBe(".scannerwork/\ncoverage/\n");
  });

  it("appends only the missing lines and keeps existing content", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-excl-"));
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(file(), "# mine\ncoverage/");
    expect(await ensureLocalExcludes(dir)).toEqual({ ok: true, added: [".scannerwork/"] });
    expect(readFileSync(file(), "utf8")).toBe("# mine\ncoverage/\n.scannerwork/\n");
  });

  it("reports a failure instead of throwing", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-excl-"));
    writeFileSync(join(dir, ".git"), "not a dir");
    expect(await ensureLocalExcludes(dir)).toMatchObject({ ok: false });
  });
});
