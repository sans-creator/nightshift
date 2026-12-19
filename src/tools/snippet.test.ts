import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSnippet } from "./snippet.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("readSnippet", () => {
  it("numbers the flagged lines with context and hashes the file", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-snip-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.js"), Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n"));
    const result = await readSnippet(dir, "src/a.js", 10, 11, 2);
    expect(result).toMatchObject({ ok: true, text: "8: l8\n9: l9\n10: l10\n11: l11\n12: l12\n13: l13" });
    expect(result.ok && result.hash).toMatch(/^[0-9a-f]{64}$/);
    const big = await readSnippet(dir, "src/a.js", 1, 500);
    expect(big.ok && big.text.split("\n").length).toBe(30);
  });

  it("refuses paths outside the repository and reports unreadable files", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-snip-"));
    expect(await readSnippet(dir, "../x", 1, 1)).toMatchObject({ ok: false });
    expect(await readSnippet(dir, "/etc/passwd", 1, 1)).toMatchObject({ ok: false });
    expect(await readSnippet(dir, "missing.js", 1, 1)).toMatchObject({ ok: false });
  });
});
