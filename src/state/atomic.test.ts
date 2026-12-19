import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeJsonAtomic } from "./atomic.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("writeJsonAtomic", () => {
  it("leaves no .tmp behind, and removes one an interrupted write left", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-atomic-"));
    writeFileSync(join(dir, "summary.json.4242.tmp"), "half");
    await writeJsonAtomic(join(dir, "summary.json"), { a: 1 });
    expect(readdirSync(dir)).toEqual(["summary.json"]);
  });

  it("cleans up its temp file when the write fails", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-atomic-"));
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    await expect(writeJsonAtomic(join(dir, "x.json"), circular)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});
