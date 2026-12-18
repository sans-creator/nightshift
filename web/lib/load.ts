import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Summary } from "../../src/agents/summary.js";

export const DEMO_PATH = "demo/summary.json";

/** SUMMARY_PATH (default ../data/summary.json), else the committed demo snapshot. */
export function pickSummaryPath(env: NodeJS.ProcessEnv, cwd: string, exists: (path: string) => boolean = existsSync): string {
  const wanted = resolve(cwd, env["SUMMARY_PATH"] ?? "../data/summary.json");
  return exists(wanted) ? wanted : resolve(cwd, DEMO_PATH);
}

export function loadSummary(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Summary {
  // summary.json is validated against summarySchema when it is written, so the UI only renders it.
  return JSON.parse(readFileSync(pickSummaryPath(env, cwd), "utf8")) as Summary;
}
