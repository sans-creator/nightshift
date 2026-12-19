import { afterEach, describe, expect, it } from "vitest";
import { addJanitorUse, readState, startItem } from "../state/state.js";
import { serialTransitions } from "./context.js";
import { makeHarness, type Harness } from "./test-support.js";

let h: Harness;

afterEach(() => {
  h.cleanup();
});

describe("serialTransitions", () => {
  it("applies transitions fired back to back in order, losing none, and persists them", async () => {
    h = await makeHarness();
    const queue = serialTransitions(h.ctx);
    queue.add((state) => addJanitorUse(state, { calls: 1 }));
    queue.add((state) => addJanitorUse(state, { calls: 1 }));
    queue.add((state) => addJanitorUse(state, { issues: 3 }));
    await queue.settle();
    expect(h.ctx.holder.state.janitor).toEqual({ calls: 2, issues: 3 });
    expect((await readState(h.dir))?.janitor).toEqual({ calls: 2, issues: 3 });
  });

  it("holds a failure until settle, then rethrows it; later transitions still apply", async () => {
    h = await makeHarness();
    const queue = serialTransitions(h.ctx);
    queue.add((state) => startItem(state, "not-queued"));
    queue.add((state) => addJanitorUse(state, { calls: 1 }));
    await expect(queue.settle()).rejects.toThrow(/invalid state transition: no queue item for package "not-queued"/);
    expect(h.ctx.holder.state.janitor).toEqual({ calls: 1, issues: 0 });
  });

  it("settles at once when nothing was queued", async () => {
    h = await makeHarness();
    await expect(serialTransitions(h.ctx).settle()).resolves.toBeUndefined();
  });
});
