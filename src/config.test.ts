import { describe, expect, it } from "vitest";
import { isStoreKey, loadConfig } from "./config.js";

const valid: Record<string, string> = {
  TARGET_REPO_PATH: "/tmp/target",
  TARGET_REPO_SLUG: "owner/name",
  SONAR_TOKEN: "token",
  SONAR_ORG: "sans-creator",
  SONAR_REGION: "eu",
  SONAR_PROJECT_KEY: "sans-creator_nightshift",
  TARGET_SONAR_PROJECT_KEY: "owner_name",
  STAGING_SONAR_PROJECT_KEY: "owner_name-staging",
  TIRION_TIMEOUT_SEC: "600",
  MAX_TIRION_CALLS_PER_RUN: "20",
  MAX_TIRION_ATTEMPTS_PER_PKG: "2",
  RUN_BUDGET_USD: "5.5",
  HEARTBEAT_INTERVAL_SEC: "300",
  WORKER_IDLE_TIMEOUT_SEC: "25200",
  OMEGA_STORE_KEY: Buffer.alloc(32, 1).toString("base64"),
};

describe("loadConfig", () => {
  it("defaults the night window, patrol interval and Tirion call budget", () => {
    const config = loadConfig(Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "MAX_TIRION_CALLS_PER_RUN")));
    expect(config).toMatchObject({ MAX_TIRION_CALLS_PER_RUN: 40, NIGHT_WINDOW_HOURS: 6, PATROL_INTERVAL_MIN: 30 });
    expect(loadConfig({ ...valid, NIGHT_WINDOW_HOURS: "0", PATROL_INTERVAL_MIN: "5" })).toMatchObject({ NIGHT_WINDOW_HOURS: 0, PATROL_INTERVAL_MIN: 5 });
    expect(() => loadConfig({ ...valid, PATROL_INTERVAL_MIN: "0" })).toThrow(/PATROL_INTERVAL_MIN/);
  });

  it("defaults MAX_ITEMS_PER_RUN to 50 and accepts an override", () => {
    expect(loadConfig(valid).MAX_ITEMS_PER_RUN).toBe(50);
    expect(loadConfig({ ...valid, MAX_ITEMS_PER_RUN: "7" }).MAX_ITEMS_PER_RUN).toBe(7);
    expect(() => loadConfig({ ...valid, MAX_ITEMS_PER_RUN: "0" })).toThrow(/MAX_ITEMS_PER_RUN/);
  });

  it("parses a valid environment", () => {
    const config = loadConfig(valid);
    expect(config.TARGET_REPO_SLUG).toBe("owner/name");
    expect(config.RUN_BUDGET_USD).toBe(5.5);
    expect(config.MAX_TIRION_CALLS_PER_RUN).toBe(20);
  });

  it("lists every missing variable at once", () => {
    const rest = { ...valid };
    delete rest.SONAR_TOKEN;
    delete rest.SONAR_ORG;
    expect(() => loadConfig(rest)).toThrow(/SONAR_TOKEN[\s\S]*SONAR_ORG/);
  });

  it("requires OMEGA_STORE_KEY and never generates one", () => {
    const rest = { ...valid };
    delete rest.OMEGA_STORE_KEY;
    expect(() => loadConfig(rest)).toThrow(/OMEGA_STORE_KEY/);
  });

  it.each(["short", Buffer.alloc(16).toString("base64"), "z".repeat(64), ""])(
    "rejects a store key that is not 32 bytes (%s) without echoing it",
    (key) => {
      expect(() => loadConfig({ ...valid, OMEGA_STORE_KEY: key })).toThrow(/OMEGA_STORE_KEY: must be 32/);
    },
  );

  it("accepts hex, base64 and base64url keys", () => {
    expect(isStoreKey("ab".repeat(32))).toBe(true);
    expect(isStoreKey(Buffer.alloc(32, 255).toString("base64"))).toBe(true);
    expect(isStoreKey(Buffer.alloc(32, 255).toString("base64url"))).toBe(true);
  });

  it("rejects non-numeric numbers and reports all problems", () => {
    const env = { ...valid, TIRION_TIMEOUT_SEC: "abc", RUN_BUDGET_USD: "lots" };
    expect(() => loadConfig(env)).toThrow(/TIRION_TIMEOUT_SEC[\s\S]*RUN_BUDGET_USD/);
  });
});

describe("TARGET_BASE_BRANCH", () => {
  it("is optional and must be a plain branch name", () => {
    expect(loadConfig(valid).TARGET_BASE_BRANCH).toBeUndefined();
    expect(loadConfig({ ...valid, TARGET_BASE_BRANCH: "release/1.x" }).TARGET_BASE_BRANCH).toBe("release/1.x");
    expect(() => loadConfig({ ...valid, TARGET_BASE_BRANCH: "--force" })).toThrow(/TARGET_BASE_BRANCH/);
  });
});
