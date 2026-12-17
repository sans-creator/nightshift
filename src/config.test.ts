import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const valid: Record<string, string> = {
  TARGET_REPO_PATH: "/tmp/target",
  TARGET_REPO_SLUG: "owner/name",
  SONAR_TOKEN: "token",
  SONAR_ORG: "sans-creator",
  SONAR_REGION: "eu",
  SONAR_PROJECT_KEY: "sans-creator_nightshift",
  TARGET_SONAR_PROJECT_KEY: "owner_name",
  TIRION_TIMEOUT_SEC: "600",
  MAX_TIRION_CALLS_PER_RUN: "20",
  MAX_TIRION_ATTEMPTS_PER_PKG: "2",
  RUN_BUDGET_USD: "5.5",
  HEARTBEAT_INTERVAL_SEC: "300",
  WORKER_IDLE_TIMEOUT_SEC: "25200",
};

describe("loadConfig", () => {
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

  it("rejects non-numeric numbers and reports all problems", () => {
    const env = { ...valid, TIRION_TIMEOUT_SEC: "abc", RUN_BUDGET_USD: "lots" };
    expect(() => loadConfig(env)).toThrow(/TIRION_TIMEOUT_SEC[\s\S]*RUN_BUDGET_USD/);
  });
});
