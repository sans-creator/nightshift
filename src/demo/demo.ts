import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { main, type NightTiming } from "../index.js";
import { readState, type Item } from "../state/state.js";
import { createFakeTools, type Stage } from "./fake-tools.js";
import { showEvent } from "./lines.js";
import { createPrinter, type Printer } from "./printer.js";
import { demoEnv } from "./scenario.js";
import { createEventTail } from "./tail.js";

export const DEFAULT_DEMO_DIR = ".demo";
export const DEFAULT_STEP_MS = 1200;
/** Marks a directory as a throwaway demo directory: nothing else is ever wiped or written into. */
export const DEMO_MARKER = ".nightshift-demo";
const STORE_KEY_FILE = "store.key";
const TAIL_POLL_MS = 100;
const DEFAULT_IDLE_SEC = 30;

/** Short enough that a restart picks the crashed durable run up within two seconds. */
export const DEMO_TIMING: NightTiming = { pollIntervalMs: 100, staleRunMs: 1500, heartbeatMs: 500 };

export interface DemoOptions {
  dir: string;
  fresh: boolean;
  stepMs: number;
  write: (text: string) => void;
  color: boolean;
  /** How long the durable worker waits on an empty queue; must exceed DEMO_TIMING.staleRunMs. */
  idleSec?: number;
}

export type DemoArgs = Pick<DemoOptions, "dir" | "fresh" | "stepMs">;

/** `--fresh` (a bare `--` from `pnpm demo -- --fresh` is ignored), DEMO_DIR and DEMO_STEP_MS. */
export function parseDemoArgs(argv: readonly string[], env: NodeJS.ProcessEnv): DemoArgs | { error: string } {
  const unknown = argv.filter((arg) => arg !== "--" && arg !== "--fresh");
  if (unknown.length > 0) {
    return { error: `unknown argument ${unknown.join(" ")}; usage: pnpm demo [-- --fresh]` };
  }
  return { dir: dirOf(env["DEMO_DIR"]), fresh: argv.includes("--fresh"), stepMs: stepMsOf(env["DEMO_STEP_MS"]) };
}

function dirOf(raw: string | undefined): string {
  const dir = raw?.trim() ?? "";
  return dir === "" ? DEFAULT_DEMO_DIR : dir;
}

function stepMsOf(raw: string | undefined): number {
  const text = raw?.trim() ?? "";
  const value = Number(text);
  return text !== "" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_STEP_MS;
}

function isForeign(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, DEMO_MARKER));
}

/** Readies the demo directory: refuses a foreign one, wipes on --fresh or after a finished demo. */
export async function prepareDir(dir: string, fresh: boolean, printer: Printer): Promise<string | undefined> {
  if (isForeign(dir)) {
    return `refusing to use ${dir}: it is not empty and has no ${DEMO_MARKER} marker, so it is not a demo directory`;
  }
  if (fresh) {
    rmSync(dir, { recursive: true, force: true });
    printer.say("night", `--fresh: wiped ${dir}`);
  } else if ((await readState(dir))?.status === "finished") {
    rmSync(dir, { recursive: true, force: true });
    printer.say("night", "the previous demo finished; starting a new one");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, DEMO_MARKER), "Throwaway data of `pnpm demo`; safe to delete.\n", { mode: 0o600 });
  return undefined;
}

/** The demo's own store key, made once per demo directory: never the real OMEGA_STORE_KEY. */
export function demoStoreKey(dir: string): string {
  const path = join(dir, STORE_KEY_FILE);
  if (existsSync(path)) {
    return readFileSync(path, "utf8").trim();
  }
  const key = randomBytes(32).toString("base64");
  writeFileSync(path, key, { mode: 0o600 });
  return key;
}

function outcomeOf(item: Item): string {
  if (item.status === "done") {
    return `PR ${item.prUrl ?? ""}`.trim();
  }
  return item.status === "skipped" ? "needs you" : item.status;
}

async function printSummary(dir: string, printer: Printer): Promise<void> {
  const items = (await readState(dir))?.items ?? [];
  const count = (status: Item["status"]): number => items.filter((item) => item.status === status).length;
  printer.say("night", `summary: ${count("done")} PRs, ${count("skipped")} needs you, ${count("failed")} failed, ${items.length} packages`);
  for (const item of items) {
    printer.say("night", `  ${item.pkg} ${item.from} -> ${item.to}: ${outcomeOf(item)}`);
  }
  printer.say("night", `summary.json: ${join(dir, "summary.json")}`);
}

/** A short fake night through the real crew, durable run machinery, journal, lock and recovery. */
export async function runDemo(options: DemoOptions): Promise<number> {
  const { dir } = options;
  const printer = createPrinter(options.write, options.color);
  const problem = await prepareDir(dir, options.fresh, printer);
  if (problem !== undefined) {
    printer.say("failed", problem);
    return 1;
  }
  const key = demoStoreKey(dir);
  // Omega reads its store key (and home) from the process environment, like `pnpm start` with .env.
  process.env["OMEGA_STORE_KEY"] = key;
  process.env["OMEGA_HOME"] = join(dir, "omega-home");
  const tail = createEventTail(join(dir, "events.jsonl"), (event) => showEvent(printer, dir, event));
  // Events written before a tool prints are shown first, so the lines stay in order.
  const flushed: Printer = {
    say: (speaker, text) => {
      tail();
      printer.say(speaker, text);
    },
    banner: (text) => {
      tail();
      printer.banner(text);
    },
  };
  const stage: Stage = { printer: flushed, step: (steps = 1) => sleep(options.stepMs * steps) };
  const timer = setInterval(tail, TAIL_POLL_MS);
  try {
    const code = await main({
      env: demoEnv(dir, key, options.idleSec ?? DEFAULT_IDLE_SEC),
      dataDir: dir,
      tools: createFakeTools(stage),
      log: (message) => flushed.say("night", message),
      runPrefix: "demo",
      timing: DEMO_TIMING,
    });
    tail();
    if (code === 0) {
      await printSummary(dir, printer);
    }
    return code;
  } finally {
    clearInterval(timer);
  }
}
