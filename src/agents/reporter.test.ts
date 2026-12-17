import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { summarise } from "../state/events.js";
import { hasTerminalEvent, report, runReporter } from "./reporter.js";
import { makeHarness, type Harness } from "./test-support.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.cleanup());

function finish(status: "skipped" | "failed"): void {
  const items = h.ctx.holder.state.items.map((item) => ({ ...item, status, reason: "tests failed" }));
  h.ctx.holder.state = { ...h.ctx.holder.state, items };
}

describe("runReporter", () => {
  it("writes the terminal event once when re-run after a crash", async () => {
    finish("skipped");
    await runReporter(h.ctx, "axios");
    await runReporter(h.ctx, "axios");
    const terminal = h.events().filter((event) => event.type === "item_skipped");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ pkg: "axios", agent: "reporter", message: "tests failed" });
    expect(summarise(h.events()).skipped).toBe(1);
  });

  it("writes item_failed for a failed item, once", async () => {
    finish("failed");
    await runReporter(h.ctx, "axios");
    await runReporter(h.ctx, "axios");
    expect(h.events().map((event) => event.type)).toEqual(["item_failed"]);
  });

  it("treats the gatekeeper's pr_opened as the terminal event", async () => {
    await report(h.ctx, "gatekeeper", "pr_opened", {
      pkg: "axios", from: "0.27.2", to: "1.7.9", bump: "major", prUrl: "https://github.com/o/r/pull/1",
    });
    expect(await hasTerminalEvent(h.ctx, "axios")).toBe(true);
    expect(await hasTerminalEvent(h.ctx, "zod")).toBe(false);
  });

  it("ignores a terminal event from another run", async () => {
    finish("skipped");
    await runReporter({ ...h.ctx, runId: "night-0" }, "axios");
    await runReporter(h.ctx, "axios");
    expect(h.events().map((event) => event.runId)).toEqual(["night-0", "night-1"]);
  });

  it("writes nothing for an unknown or unfinished package", async () => {
    await runReporter(h.ctx, undefined);
    await runReporter(h.ctx, "nope");
    await runReporter(h.ctx, "axios");
    expect(h.events()).toEqual([]);
  });
});
