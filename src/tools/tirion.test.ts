import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildSonarPrompt,
  buildFixPrompt,
  buildTrainPrompt,
  extractJson,
  isTerminalForRun,
  MAX_RAW_TEXT_CHARS,
  TIRION_FAILURE_PATTERNS,
  resumeFix,
  sessionIdFor,
  startFix,
  truncateLog,
  type FixOptions,
} from "./tirion.js";

describe("buildTrainPrompt", () => {
  it("names the PR, the train, the conflict files and the guard rails", () => {
    const prompt = buildTrainPrompt({ pr: "#7 bump b", onTrain: ["#3 bump a"], conflicts: ["src/x.js"], output: "" });
    expect(prompt).toContain("It already holds: #3 bump a.");
    expect(prompt).toContain("Adding #7 bump b on top of them fails.");
    expect(prompt).toContain("conflict markers in: src/x.js");
    expect(prompt).toContain("no NOSONAR, no eslint-disable");
    expect(prompt).toContain("Do not edit package.json or any lockfile");
  });

  it("carries the failing output when the change applied", () => {
    const prompt = buildTrainPrompt({ pr: "#7 x", onTrain: [], conflicts: [], output: "● suite › breaks" });
    expect(prompt).toContain("(none)");
    expect(prompt).toContain("● suite › breaks");
    expect(prompt).not.toContain("conflict markers");
  });
});

interface Fake {
  stdout?: string;
  stderr?: string;
  code?: number;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-tirion-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a fake `tirion` that logs its argv and replays responses (the last one repeats). */
function fakeTirion(responses: Fake[]): string {
  const path = join(dir, "tirion");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
const responses = ${JSON.stringify(responses)};
fs.appendFileSync(dir + "/argv.jsonl", JSON.stringify(process.argv.slice(2)) + "\\n");
const n = fs.readFileSync(dir + "/argv.jsonl", "utf8").trim().split("\\n").length;
const r = responses[Math.min(n, responses.length) - 1];
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
process.exitCode = r.code || 0;
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

function calls(): string[][] {
  const log = join(dir, "argv.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
}

const okBody = {
  outcome: { status: "success" },
  exit_code: 0,
  exit_classification: "success",
  final_text: "fixed it",
  session_id: "ns-night-1-axios-0.27.2-1.7.9",
  tools: { calls: 3 },
  usage: { session: { estimated_usd_micros: 12_000, subscription_covered_usd_micros: 5_000 } },
  future_field: { anything: true },
};
const okRun: Fake = { stdout: JSON.stringify(okBody) };

function options(over: Partial<FixOptions> = {}): FixOptions {
  return {
    runId: "night-1",
    pkg: "axios",
    from: "0.27.2",
    to: "1.7.9",
    repoPath: dir,
    prompt: "fix --it \"now\" $(rm -rf /)",
    timeoutSec: 60,
    callsRemaining: 5,
    executable: join(dir, "tirion"),
    backoffMs: 1,
    ...over,
  };
}

const sessionId = "ns-night-1-axios-0.27.2-1.7.9";

describe("sessionIdFor", () => {
  const valid = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

  it("is stable and slug-safe for scoped names and dotted versions", () => {
    const id = sessionIdFor("night-2026-12-19", "@types/node", "22.1.0", "22.20.8");
    expect(id).toBe("ns-night-2026-12-19-_types_node-22.1.0-22.20.8");
    expect(id).toMatch(valid);
    expect(sessionIdFor("night-2026-12-19", "@types/node", "22.1.0", "22.20.8")).toBe(id);
  });

  it("replaces unsafe characters in every part", () => {
    expect(sessionIdFor("a b", "p/q", "1.0.0+build", "2.0.0-rc.1")).toMatch(valid);
  });

  it("truncates to 128 chars, stays distinct, and never starts with sess_", () => {
    const a = sessionIdFor("r", "x".repeat(300), "1.0.0", "2.0.0");
    const b = sessionIdFor("r", "x".repeat(300), "1.0.0", "3.0.0");
    expect(a).toHaveLength(128);
    expect(a).toMatch(valid);
    expect(a).not.toBe(b);
    expect(sessionIdFor("sess_", "sess_", "1", "2").startsWith("sess_")).toBe(false);
  });
});

describe("argv", () => {
  it("startFix passes --session-id and not --resume-existing, with every fixed flag", async () => {
    const fake = fakeTirion([okRun]);
    const opts = options({ executable: fake });
    await startFix(opts);
    expect(calls()).toEqual([
      [
        "--cd",
        dir,
        "--format",
        "result-json",
        "--timeout",
        "60",
        "--prompt-permission-mode",
        "allow-and-record",
        "--allow-network=registry.npmjs.org",
        "--session-id",
        sessionId,
        "--prompt",
        opts.prompt,
      ],
    ]);
  });

  it("resumeFix passes both --session-id and --resume-existing", async () => {
    const fake = fakeTirion([okRun]);
    await resumeFix(options({ executable: fake }));
    const [argv] = calls();
    expect(argv).toContain("--resume-existing");
    expect(argv?.slice(argv.indexOf("--session-id"), argv.indexOf("--session-id") + 3)).toEqual([
      "--session-id",
      sessionId,
      "--resume-existing",
    ]);
  });
});

describe("results", () => {
  it("parses success, cost, tool calls and permission lines, tolerating extra fields", async () => {
    const stdout = `permission: allow npm install axios\nRunning...\n${JSON.stringify(okBody)}\npermission: allow write src/a.ts\n`;
    const result = await startFix(options({ executable: fakeTirion([{ stdout }]) }));
    expect(result).toMatchObject({
      ok: true,
      reason: "ok",
      sessionId,
      finalText: "fixed it",
      exitCode: 0,
      exitClassification: "success",
      toolCalls: 3,
      estimatedUsd: 0.012,
      subscriptionCoveredUsd: 0.005,
      callsUsed: 1,
    });
    expect(result.permissionLines).toEqual([
      "permission: allow npm install axios",
      "permission: allow write src/a.ts",
    ]);
    expect(result.raw).toMatchObject({ future_field: { anything: true } });
  });

  it("handles a preamble containing braces and an array of tool calls", async () => {
    const body = { ...okBody, tools: { calls: [{}, {}] } };
    const stdout = `starting {not json}\n${JSON.stringify(body, null, 2)}\n`;
    expect(await startFix(options({ executable: fakeTirion([{ stdout }]) }))).toMatchObject({
      ok: true,
      toolCalls: 2,
    });
  });

  it("extractJson returns undefined when no object parses", () => {
    expect(extractJson("nothing here")).toBeUndefined();
    expect(extractJson("{broken\n}")).toBeUndefined();
  });

  it.each([
    [
      "rate-limited",
      { code: 1, stdout: JSON.stringify({ exit_code: 1, exit_classification: "error", final_text: "Usage limit reached for your plan" }) },
    ],
    ["provider-stream", { code: 75, stderr: "provider stream dropped after 5 reconnect attempts" }],
    ["timeout", { code: 143, stdout: JSON.stringify({ exit_code: 143, exit_classification: "timeout" }) }],
    ["nonzero-exit", { code: 1, stdout: JSON.stringify({ exit_code: 1, exit_classification: "failed" }) }],
    ["parse-failed", { code: 0, stdout: "just text" }],
    ["rate-limited", { code: 1, stdout: JSON.stringify({ exit_code: 1, exit_classification: "failed", final_text: "429 Too Many Requests" }) }],
  ] as Array<[string, Fake]>)("classifies %s", async (reason, fake) => {
    const result = await startFix(options({ executable: fakeTirion([fake]) }));
    expect(result).toMatchObject({ ok: false, reason });
  });

  it.each([
    ["failed", "nonzero-exit"],
    ["timeout", "timeout"],
    ["interrupted", "nonzero-exit"],
    ["canceled", "nonzero-exit"],
    ["denied", "nonzero-exit"],
    ["refused", "nonzero-exit"],
    ["budget", "budget-exhausted"],
  ])("maps exit_classification %s to %s", async (classification, reason) => {
    const stdout = JSON.stringify({ exit_code: 1, exit_classification: classification });
    const result = await startFix(options({ executable: fakeTirion([{ code: 1, stdout }]) }));
    expect(result).toMatchObject({ ok: false, reason });
  });

  it("returns unknown with the raw result for an unrecognised failure", async () => {
    const body = { exit_code: 7, exit_classification: "mystery", final_text: "odd" };
    const stdout = JSON.stringify(body);
    const result = await startFix(options({ executable: fakeTirion([{ code: 7, stdout, stderr: "weird" }]) }));
    expect(result).toMatchObject({ ok: false, reason: "unknown", raw: body });
    expect(result.rawText).toContain("mystery");
    expect(result.rawText).toContain("weird");
    expect(result.message).toContain("mystery");
  });

  it("returns unknown for a non-zero exit with no output at all", async () => {
    const result = await startFix(options({ executable: fakeTirion([{ code: 1, stderr: "boom" }]) }));
    expect(result).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("caps the raw text and leaves it empty on success", async () => {
    const big = "x".repeat(MAX_RAW_TEXT_CHARS * 2);
    const failed = await startFix(options({ executable: fakeTirion([{ code: 1, stderr: big }]) }));
    expect(failed.rawText.length).toBe(MAX_RAW_TEXT_CHARS);
    const good = await startFix(options({ executable: fakeTirion([okRun]) }));
    expect(good.rawText).toBe("");
  });

  it("treats a non-success classification on exit 0 as a failure", async () => {
    const stdout = JSON.stringify({ exit_code: 0, exit_classification: "denied" });
    expect(await startFix(options({ executable: fakeTirion([{ stdout }]) }))).toMatchObject({ ok: false, reason: "nonzero-exit" });
  });

  it("maps exit_classification \"failure\" and a session collision to known kinds", async () => {
    const failure = JSON.stringify({ exit_code: 1, exit_classification: "failure" });
    expect(await startFix(options({ executable: fakeTirion([{ code: 1, stdout: failure }]) }))).toMatchObject({ reason: "nonzero-exit" });
    const text = "--session-id: session id s already names session x; resume it with --resume-existing";
    const stdout = JSON.stringify({ exit_code: 1, exit_classification: "failure", final_text: text });
    expect(await startFix(options({ executable: fakeTirion([{ code: 1, stdout }]) }))).toMatchObject({ reason: "session-collision" });
  });

  it("maps \"incomplete\" to its own reason and resumes the same session exactly once", async () => {
    const incomplete = { code: 1, stdout: JSON.stringify({ exit_code: 1, exit_classification: "incomplete" }) };
    const result = await startFix(options({ executable: fakeTirion([incomplete]), sleep: async () => {} }));
    expect(result).toMatchObject({ ok: false, reason: "incomplete", callsUsed: 2 });
    expect(calls().map((argv) => argv.includes("--resume-existing"))).toEqual([false, true]);
    const recovered = await startFix(options({ executable: fakeTirion([incomplete, okRun]), sleep: async () => {} }));
    expect(recovered).toMatchObject({ ok: true });
  });

  it("has every pattern in the exported table", () => {
    expect(TIRION_FAILURE_PATTERNS.map((entry) => entry.reason)).toEqual(["session-collision", "rate-limited", "provider-stream"]);
  });

  it.each([
    ["rate-limited", true],
    ["budget-exhausted", true],
    ["provider-stream", false],
    ["timeout", false],
    ["nonzero-exit", false],
    ["parse-failed", false],
    ["unknown", false],
    ["ok", false],
  ] as const)("isTerminalForRun(%s) is %s", (reason, expected) => {
    expect(isTerminalForRun(reason)).toBe(expected);
  });

  it("classifies a spawn failure as nonzero-exit without throwing", async () => {
    const result = await startFix(options({ executable: join(dir, "missing") }));
    expect(result).toMatchObject({ ok: false, reason: "nonzero-exit", exitCode: null });
  });

  it("does not retry rate limits or timeouts", async () => {
    await startFix(options({ executable: fakeTirion([{ code: 1, stderr: "rate limit" }]) }));
    expect(calls()).toHaveLength(1);
  });
});

describe("provider-stream retry", () => {
  const dropped: Fake = { code: 75, stderr: "stream failed" };

  it("retries exactly twice with --resume-existing and backoff, then gives up", async () => {
    const sleeps: number[] = [];
    const result = await startFix(
      options({ executable: fakeTirion([dropped]), backoffMs: 100, sleep: async (ms) => void sleeps.push(ms) }),
    );
    expect(result).toMatchObject({ ok: false, reason: "provider-stream", callsUsed: 3 });
    const all = calls();
    expect(all).toHaveLength(3);
    expect(all.map((argv) => argv.includes("--resume-existing"))).toEqual([false, true, true]);
    expect(all.every((argv) => argv.includes(sessionId))).toBe(true);
    expect(sleeps).toEqual([100, 200]);
  });

  it("returns success when a retry recovers, summing cost", async () => {
    const costly = { code: 75, stdout: JSON.stringify({ exit_code: 75, exit_classification: "failed", final_text: "provider stream dropped", usage: { session: { estimated_usd_micros: 1_000_000 } } }) };
    const result = await startFix(options({ executable: fakeTirion([costly, okRun]), sleep: async () => {} }));
    expect(result).toMatchObject({ ok: true, callsUsed: 2, estimatedUsd: 1.012 });
  });

  it("retries a dropped stream even with one call left: retries never spend budget", async () => {
    const result = await startFix(options({ executable: fakeTirion([dropped, okRun]), callsRemaining: 1, sleep: async () => {} }));
    expect(result).toMatchObject({ ok: true, callsUsed: 2 });
    expect(calls()).toHaveLength(2);
  });

  it("resumeFix keeps --resume-existing on every attempt", async () => {
    await resumeFix(options({ executable: fakeTirion([dropped]), sleep: async () => {} }));
    expect(calls().every((argv) => argv.includes("--resume-existing"))).toBe(true);
  });

  it("uses the real timer when no sleep is injected", async () => {
    const result = await startFix(options({ executable: fakeTirion([dropped, okRun]), backoffMs: 1 }));
    expect(result.ok).toBe(true);
  });
});

describe("budget gate", () => {
  it.each([startFix, resumeFix])("spawns nothing when the allowance is zero", async (entry) => {
    const fake = fakeTirion([okRun]);
    const result = await entry(options({ executable: fake, callsRemaining: 0 }));
    expect(result).toMatchObject({ ok: false, reason: "budget-exhausted", callsUsed: 0, sessionId });
    expect(calls()).toEqual([]);
  });
});

describe("buildFixPrompt", () => {
  const base = { pkg: "axios", from: "0.27.2", to: "1.7.9", testOutput: "FAIL client.test.ts" };

  it("states the change, includes the log and carries the instructions", () => {
    const prompt = buildFixPrompt({ ...base, changelogHint: "default export removed" });
    expect(prompt).toContain("axios from 0.27.2 to 1.7.9");
    expect(prompt).toContain("FAIL client.test.ts");
    expect(prompt).toContain("default export removed");
    expect(prompt).toMatch(/not the tests/);
    expect(prompt).toMatch(/minimal/);
    expect(prompt).toMatch(/Do not upgrade, add or remove any other dependency/);
  });

  it("omits the hint when none is given", () => {
    expect(buildFixPrompt(base)).not.toContain("Changelog hint");
  });

  it("keeps the end of a long log and says how much was dropped", () => {
    const log = `${"a".repeat(100)}THE-END`;
    const prompt = buildFixPrompt({ ...base, testOutput: log, maxOutputChars: 20 });
    expect(prompt).toContain("87 characters dropped from the start");
    expect(prompt).toContain("THE-END");
    expect(prompt).not.toContain("a".repeat(30));
  });

  it("truncateLog leaves short logs alone", () => {
    expect(truncateLog("short", 10)).toBe("short");
  });
});

describe("buildSonarPrompt", () => {
  it("lists each finding and forbids touching tests", () => {
    const prompt = buildSonarPrompt({ pkg: "glob", from: "8.1.0", to: "15.0.0", findings: ["js:S1 src/a.js:3 m"] });
    expect(prompt).toContain("js:S1 src/a.js:3 m");
    expect(prompt).toContain("Fix these without changing behaviour or tests; all scripts must still pass.");
    expect(prompt).not.toContain("more");
    const long = buildSonarPrompt({ pkg: "g", from: "1", to: "2", findings: Array.from({ length: 60 }, (_, i) => `r f:${i} m`) });
    expect(long).toContain("... and 10 more");
  });
});
