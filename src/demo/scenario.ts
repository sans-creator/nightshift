import { join } from "node:path";
import type { Bump } from "../tools/npm.js";

/** One package of the fake night: what its tests do after the bump, and what Tirion manages. */
export interface DemoPackage {
  name: string;
  current: string;
  latest: string;
  bump: Bump;
  tests: "green" | "red";
  /** Only for red tests: whether Tirion's repair makes them green or it changes nothing. */
  tirion?: "fixes" | "gives-up";
}

/** The scout queues patch, then minor, then major (by name): axios lands on item 3/5. */
export const DEMO_PACKAGES: readonly DemoPackage[] = [
  { name: "lodash", current: "4.17.20", latest: "4.17.21", bump: "patch", tests: "green" },
  { name: "chalk", current: "5.0.1", latest: "5.4.1", bump: "minor", tests: "green" },
  { name: "axios", current: "0.21.4", latest: "1.7.9", bump: "major", tests: "red", tirion: "fixes" },
  { name: "express", current: "4.21.2", latest: "5.1.0", bump: "major", tests: "red", tirion: "gives-up" },
  { name: "zod", current: "3.23.8", latest: "4.1.5", bump: "major", tests: "green" },
];

export function findDemoPackage(name: string): DemoPackage | undefined {
  return DEMO_PACKAGES.find((entry) => entry.name === name);
}

export const DEMO_REPO_SLUG = "demo/orders-api";

/**
 * The configuration the real loader validates, for a target that never exists: every tool is
 * faked, so the path and project keys are only labels. No patrol, no merge train, no janitor.
 */
export function demoEnv(dir: string, storeKey: string, idleSec: number): NodeJS.ProcessEnv {
  return {
    TARGET_REPO_PATH: join(dir, "target"),
    TARGET_REPO_SLUG: DEMO_REPO_SLUG,
    TARGET_BASE_BRANCH: "main",
    SONAR_TOKEN: "offline-demo",
    SONAR_ORG: "demo",
    SONAR_REGION: "offline",
    SONAR_PROJECT_KEY: "demo_nightshift",
    TARGET_SONAR_PROJECT_KEY: "demo_orders-api",
    STAGING_SONAR_PROJECT_KEY: "demo_orders-api-staging",
    JANITOR_MAX_ISSUES_PER_RUN: "0",
    NIGHT_WINDOW_HOURS: "0",
    MERGE_TRAIN: "off",
    TIRION_TIMEOUT_SEC: "600",
    MAX_TIRION_CALLS_PER_RUN: "20",
    MAX_TIRION_ATTEMPTS_PER_PKG: "2",
    RUN_BUDGET_USD: "1",
    HEARTBEAT_INTERVAL_SEC: "3600",
    WORKER_IDLE_TIMEOUT_SEC: String(idleSec),
    OMEGA_STORE_KEY: storeKey,
  };
}
