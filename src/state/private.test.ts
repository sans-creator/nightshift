import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { secureDataDir } from "./private.js";

let root: string;
const mode = (path: string): number => statSync(path).mode & 0o777;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-private-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("secureDataDir", () => {
  it("creates a missing data dir 0700", async () => {
    const data = join(root, "data");
    await secureDataDir(data);
    expect(mode(data)).toBe(0o700);
  });

  it("tightens an existing dir to 0700 and every file in it to 0600", async () => {
    const data = join(root, "data");
    mkdirSync(data, { mode: 0o755 });
    chmodSync(data, 0o755);
    for (const name of ["state.json", "events.jsonl", "run.log", "nightshift.lock"]) {
      writeFileSync(join(data, name), "x");
      chmodSync(join(data, name), 0o644);
    }
    await secureDataDir(data);
    expect(mode(data)).toBe(0o700);
    for (const name of ["state.json", "events.jsonl", "run.log", "nightshift.lock"]) {
      expect([name, mode(join(data, name))]).toEqual([name, 0o600]);
    }
  });

  it("never follows a symlink or touches a subdirectory", async () => {
    const data = join(root, "data");
    mkdirSync(join(data, "sub"), { recursive: true });
    chmodSync(join(data, "sub"), 0o755);
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "not ours");
    chmodSync(outside, 0o644);
    symlinkSync(outside, join(data, "link"));
    await secureDataDir(data);
    expect(mode(outside)).toBe(0o644);
    expect(mode(join(data, "sub"))).toBe(0o755);
  });

  it("creates the files to ensure empty and 0600, and leaves an existing one's content alone", async () => {
    const data = join(root, "data");
    await secureDataDir(data, ["journal.jsonl"]);
    expect(readFileSync(join(data, "journal.jsonl"), "utf8")).toBe("");
    expect(mode(join(data, "journal.jsonl"))).toBe(0o600);
    writeFileSync(join(data, "journal.jsonl"), "{\"kept\":true}\n");
    chmodSync(join(data, "journal.jsonl"), 0o644);
    await secureDataDir(data, ["journal.jsonl"]);
    expect(readFileSync(join(data, "journal.jsonl"), "utf8")).toBe("{\"kept\":true}\n");
    expect(mode(join(data, "journal.jsonl"))).toBe(0o600);
  });
});
