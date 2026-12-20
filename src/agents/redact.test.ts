import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenIssue } from "../tools/sonar.js";
import { redact } from "./context.js";
import { runGatekeeper } from "./gatekeeper.js";
import { sonarJanitorJob } from "./janitor.js";
import { report } from "./reporter.js";
import { BASE_MEASURES, failed, makeHarness, ok, tirionFailed, tirionOk, type Harness } from "./test-support.js";
import { runUpgrader } from "./upgrader.js";

/** A realistic-looking fake: the harness's default token ("tok") is too short to count as a secret. */
const TOKEN = "squ_FAKE0123456789abcdefFAKE0123456789abcd";

let h: Harness;
afterEach(() => h.cleanup());

async function harness(queue?: Parameters<typeof makeHarness>[0]): Promise<void> {
  h = await makeHarness(queue);
  h.ctx.config = { ...h.ctx.config, SONAR_TOKEN: TOKEN };
  h.ctx.sonar = { token: TOKEN };
}

/** Everything that left the process: events, state, prompts, PR titles and bodies, commit messages. */
function everythingWritten(): string {
  return [
    readFileSync(join(h.dir, "events.jsonl"), "utf8"),
    readFileSync(join(h.dir, "state.json"), "utf8"),
    JSON.stringify(h.tools.startFix.mock.calls),
    JSON.stringify(h.tools.resumeFix.mock.calls),
    JSON.stringify(h.tools.openPullRequest.mock.calls),
    JSON.stringify(h.tools.commitAll.mock.calls),
  ].join("\n");
}

const leakyTests = { ...failed, stdout: `FAIL test/api.test.js\n  Error: 401 for Authorization: Bearer ${TOKEN}` };

describe("secrets never leave in free text", () => {
  it("masks a token in test output and Tirion's raw output: tests_failed, tirion_unavailable, the prompt, the reason", async () => {
    await harness();
    h.tools.runScript.mockImplementation(async (_repo, script) => (script === "test" ? leakyTests : ok));
    h.tools.startFix.mockResolvedValue({ ...tirionFailed("timeout"), message: `gave up near ${TOKEN}`, rawText: `env SONAR_TOKEN=${TOKEN}` });
    h.tools.resumeFix.mockResolvedValue({ ...tirionFailed("timeout"), message: `gave up near ${TOKEN}`, rawText: `env SONAR_TOKEN=${TOKEN}` });
    await runUpgrader(h.ctx);
    const events = h.events();
    expect(events.find((e) => e.type === "tests_failed")?.message).toContain("Bearer ***");
    expect(events.find((e) => e.type === "tirion_unavailable")).toMatchObject({ reason: expect.stringContaining("SONAR_TOKEN=***") });
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("Bearer ***");
    expect(h.ctx.holder.state.items[0]?.status).toBe("skipped");
    expect(h.ctx.holder.state.items[0]?.reason).toContain("gave up near ***");
    expect(everythingWritten()).not.toContain(TOKEN);
  });

  it("masks a token in Tirion's notes: tirion_fix_done, the PR title and body, the commit message", async () => {
    await harness();
    let tests = 0;
    h.tools.runScript.mockImplementation(async (_repo, script) => (script === "test" && ++tests === 1 ? leakyTests : ok));
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: `Replaced the client with ${TOKEN}; the header now reads ${TOKEN}.` });
    h.tools.packageInUse.mockResolvedValue(false);
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.ready).toBe(true);
    await runGatekeeper(h.ctx);
    expect(h.events().find((e) => e.type === "tirion_fix_done")?.message).toContain("Replaced the client with ***");
    const pr = h.tools.openPullRequest.mock.calls[0]?.[1];
    expect(pr?.title).toBe("chore(deps): replace axios with ***");
    expect(pr?.body).toContain("What it changed: Replaced the client with ***");
    expect(everythingWritten()).not.toContain(TOKEN);
  });

  it("masks a token in the janitor's snippet, Tirion's explanation and the PR body", async () => {
    await harness([]);
    const issue: OpenIssue = { key: "K1", rule: "jssecurity:S6418", type: "VULNERABILITY", severity: "BLOCKER", file: "src/a.js", line: 3, endLine: 3, message: "Hard-coded secret" };
    h.tools.changedFiles.mockResolvedValue({ ...ok, files: ["src/a.js"] });
    h.tools.getOpenIssues.mockImplementation(async (key: string) => ({ ok: true as const, issues: key.endsWith("-staging") ? [] : [issue] }));
    h.tools.getMeasures.mockImplementation(async (key: string) => ({
      ok: true as const,
      measures: { ...BASE_MEASURES, vulnerabilities: key.endsWith("-staging") ? 0 : 1 },
    }));
    h.tools.readSnippet.mockResolvedValue({ ok: true, text: `3: const token = "${TOKEN}";`, hash: "h1" });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: `BEHAVIOUR CHANGE: none\nMoved ${TOKEN} to an environment variable.` });
    expect((await sonarJanitorJob.run(h.ctx)).message).toContain("1 fixed");
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain('const token = "***"');
    expect(h.events().find((e) => e.type === "janitor_issue_fixed")?.message).toContain("Moved *** to an environment variable.");
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].body).toContain("Moved *** to an environment variable.");
    expect(everythingWritten()).not.toContain(TOKEN);
  });

  it("masks the store key too, inside nested event fields, and leaves the other fields as they are", async () => {
    await harness();
    const key = h.ctx.config.OMEGA_STORE_KEY;
    await report(h.ctx, "gatekeeper", "sonar_feedback_started", {
      pkg: "axios", from: "0.27.2", to: "1.7.9", bump: "major", sessionId: "s1", issueKeys: [`K-${key}`], message: `key ${key} and ${TOKEN}`,
    });
    expect(h.events()).toEqual([
      expect.objectContaining({ type: "sonar_feedback_started", sessionId: "s1", issueKeys: ["K-***"], message: "key *** and ***" }),
    ]);
    expect(redact(h.ctx, "nothing secret here")).toBe("nothing secret here");
  });
});
