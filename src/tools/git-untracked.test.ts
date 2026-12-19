import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { treeSnapshot } from "./git.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const git = (...args: string[]): void => void execFileSync("git", args, { cwd: dir, stdio: "ignore" });

describe("treeSnapshot with a real repository", () => {
  it("changes when an already-untracked file is edited (the nodemailer jest.setup.js case)", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-git-"));
    git("init", "-q");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    writeFileSync(join(dir, "a.txt"), "1");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(dir, "jest.setup.js"), "one");
    const first = await treeSnapshot(dir, { timeoutMs: 20_000 });
    const again = await treeSnapshot(dir, { timeoutMs: 20_000 });
    expect(again.ok && first.ok && again.snapshot === first.snapshot).toBe(true);
    writeFileSync(join(dir, "jest.setup.js"), "two");
    const second = await treeSnapshot(dir, { timeoutMs: 20_000 });
    expect(first.ok && second.ok && first.snapshot !== second.snapshot).toBe(true);
    rmSync(join(dir, "jest.setup.js"));
    expect((await treeSnapshot(dir, { timeoutMs: 20_000 })).ok).toBe(true);
  });
});
