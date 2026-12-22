import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { DEFAULT_DEMO_DIR, DEFAULT_STEP_MS, DEMO_MARKER, demoStoreKey, parseDemoArgs, prepareDir } from "./demo.js";
import { createPrinter } from "./printer.js";

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "nightshift-demo-")), "demo");
  // runDemo sets both for Omega; stubbing them first makes unstubAllEnvs restore the originals.
  vi.stubEnv("OMEGA_STORE_KEY", "");
  vi.stubEnv("OMEGA_HOME", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

const quiet = createPrinter(() => undefined, false);

describe("arguments", () => {
  it("defaults to ./.demo and 1200 ms steps, and reads --fresh, DEMO_DIR and DEMO_STEP_MS", () => {
    expect(parseDemoArgs([], {})).toEqual({ dir: DEFAULT_DEMO_DIR, fresh: false, stepMs: DEFAULT_STEP_MS });
    expect(parseDemoArgs(["--", "--fresh"], { DEMO_DIR: " /tmp/x ", DEMO_STEP_MS: "5" })).toEqual({ dir: "/tmp/x", fresh: true, stepMs: 5 });
    expect(parseDemoArgs([], { DEMO_DIR: " ", DEMO_STEP_MS: "-1" })).toMatchObject({ dir: DEFAULT_DEMO_DIR, stepMs: DEFAULT_STEP_MS });
    expect(parseDemoArgs([], { DEMO_STEP_MS: "soon" })).toMatchObject({ stepMs: DEFAULT_STEP_MS });
    expect(parseDemoArgs(["--wipe"], {})).toEqual({ error: "unknown argument --wipe; usage: pnpm demo [-- --fresh]" });
  });

  it("exits 2 on a usage error", async () => {
    const out: string[] = [];
    expect(await runCli({ argv: ["--nope"], env: {}, write: (text) => out.push(text), isTty: false })).toBe(2);
    expect(out.join("")).toContain("usage: pnpm demo");
  });
});

describe("the demo directory", () => {
  it("refuses a non-empty directory that is not a demo directory, and leaves it alone", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), "{}");
    expect(await prepareDir(dir, true, quiet)).toMatch(/refusing to use/);
    expect(existsSync(join(dir, "state.json"))).toBe(true);
  });

  it("wipes on --fresh and after a finished demo, keeps an unfinished one", async () => {
    expect(await prepareDir(dir, false, quiet)).toBeUndefined();
    writeFileSync(join(dir, "keep"), "x");
    await prepareDir(dir, false, quiet);
    expect(existsSync(join(dir, "keep"))).toBe(true);
    await prepareDir(dir, true, quiet);
    expect(existsSync(join(dir, "keep"))).toBe(false);
    writeFileSync(join(dir, "state.json"), JSON.stringify({ runId: "demo-1", startedAt: "x", status: "finished", items: [] }));
    await prepareDir(dir, false, quiet);
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    expect(existsSync(join(dir, DEMO_MARKER))).toBe(true);
  });

  it("makes its own store key once and reuses it", () => {
    mkdirSync(dir, { recursive: true });
    const key = demoStoreKey(dir);
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(demoStoreKey(dir)).toBe(key);
  });
});

describe("a whole fake night, in process", () => {
  it("runs five packages through the real crew and writes summary.json", async () => {
    const out: string[] = [];
    const code = await runCli({ argv: ["--fresh"], env: { DEMO_DIR: dir, DEMO_STEP_MS: "0" }, write: (text) => out.push(text), isTty: false, idleSec: 5 });
    const text = out.join("");
    expect(code).toBe(0);
    expect(text).toContain("scout     found 5 outdated packages");
    expect(text).toContain("upgrade   axios 0.21.4 -> 1.7.9  tests red");
    expect(text).toContain("sonar     gate passed -> PR");
    expect(text).toMatch(/needs-you express 4\.21\.2 -> 5\.1\.0/);
    expect(text).toContain("summary: 4 PRs, 1 needs you, 0 failed, 5 packages");
    expect(text).toContain(`summary.json: ${join(dir, "summary.json")}`);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")) as { night: { runId: string }; hero: Record<string, number> };
    expect(summary.night.runId).toMatch(/^demo-/);
    expect(summary.hero).toMatchObject({ packagesChecked: 5, prsOpened: 4, fixedByTirion: 1, needsYou: 1 });
  }, 30_000);
});
