import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../state/events.js";
import { readState } from "../state/state.js";

const run = promisify(execFile);
const ARGS = ["--import", "./scripts/register-ts.mjs", "src/demo/cli.ts"];
const TERMINAL = new Set(["pr_opened", "item_skipped", "item_failed"]);

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "nightshift-demo-crash-"));
  dir = join(root, "demo");
  env = { PATH: process.env["PATH"], HOME: root, NO_COLOR: "1", DEMO_DIR: dir, DEMO_STEP_MS: "100" };
});
afterEach(() => {
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

/** Starts `pnpm demo -- --fresh` and SIGKILLs it as soon as it prints `marker`; resolves with what it printed. */
function killAt(marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...ARGS, "--fresh"], { cwd: process.cwd(), env });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes(marker)) {
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (_code, signal) => (signal === "SIGKILL" ? resolve(out) : reject(new Error(`demo ended before "${marker}":\n${out}`))));
  });
}

function count(values: readonly string[]): Record<string, number> {
  return Object.fromEntries([...new Set(values)].map((value) => [value, values.filter((other) => other === value).length]));
}

describe("pnpm demo survives kill -9", () => {
  it("resumes at item 3/5 with its Tirion session, never redoes items 1-2, one result per item", async () => {
    const first = await killAt("repairing axios");
    expect(first).toContain("[2/5] chalk");
    expect(first).not.toContain("pr        axios");

    const { stdout } = await run(process.execPath, ARGS, { cwd: process.cwd(), env, timeout: 60_000 });
    expect(stdout).toMatch(/RESUMED run demo-\S+ from item 3\/5, continuing Tirion session ns-demo-\S+-axios-0\.21\.4-1\.7\.9/);
    expect(stdout).toContain("tirion    continuing axios");
    expect(stdout).not.toMatch(/\[1\/5\]|\[2\/5\]|lodash@|chalk@/);
    expect(stdout).toContain("summary: 4 PRs, 1 needs you, 0 failed, 5 packages");

    const { events } = await readEvents(join(dir, "events.jsonl"));
    const started = count(events.flatMap((event) => (event.type === "item_started" ? [event.pkg] : [])));
    expect(started).toEqual({ lodash: 1, chalk: 1, axios: 2, express: 1, zod: 1 });
    const results = count(events.flatMap((event) => (TERMINAL.has(event.type) && "pkg" in event && event.pkg !== undefined ? [event.pkg] : [])));
    expect(results).toEqual({ lodash: 1, chalk: 1, axios: 1, express: 1, zod: 1 });
    const state = await readState(dir);
    expect(state?.status).toBe("finished");
    expect(state?.items.map((item) => [item.pkg, item.status, item.restartAttempts])).toEqual([
      ["lodash", "done", 0],
      ["chalk", "done", 0],
      ["axios", "done", 1],
      ["express", "skipped", 0],
      ["zod", "done", 0],
    ]);
  }, 90_000);
});
