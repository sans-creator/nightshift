import { afterEach, describe, expect, it } from "vitest";
import { recordTirionChild, recordTirionSession, startItem } from "../state/state.js";
import type { ProcessProbe } from "../tools/orphan.js";
import { reapOrphans } from "./orphans.js";
import { makeHarness, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h.cleanup());

async function crashed(): Promise<void> {
  h = await makeHarness();
  let state = h.ctx.holder.state;
  for (const step of [
    (s: typeof state) => startItem(s, "axios"),
    (s: typeof state) => recordTirionSession(s, "axios", "sess-1"),
    (s: typeof state) => recordTirionChild(s, "axios", { pid: 77, startTime: "100" }),
  ]) {
    const next = step(state);
    if (!next.ok) throw new Error(next.message);
    state = next.state;
  }
  h.ctx.holder.state = state;
}

function probe(over: Partial<ProcessProbe> = {}): ProcessProbe & { signals: string[] } {
  const signals: string[] = [];
  let dead = false;
  return {
    signals,
    startTime: () => (dead ? undefined : "100"),
    cmdline: () => "tirion --session-id sess-1",
    signalGroup: (_p, s) => {
      signals.push(s);
      dead = true;
    },
    sleep: async () => {},
    ...over,
  };
}

const types = (): string[] => h.events().map((e) => e.type);

describe("reapOrphans", () => {
  it("kills a matching orphan, emits orphan_killed and clears the record", async () => {
    await crashed();
    const p = probe();
    await reapOrphans(h.ctx, p);
    expect(p.signals).toEqual(["SIGTERM"]);
    expect(h.events()).toMatchObject([{ type: "orphan_killed", pkg: "axios", pid: 77 }]);
    expect(h.ctx.holder.state.items[0]?.tirionChild).toBeUndefined();
  });

  it("logs orphan_check_skipped and kills nothing for a reused pid or foreign cmdline", async () => {
    await crashed();
    const reused = probe({ startTime: () => "5" });
    await reapOrphans(h.ctx, reused);
    expect(types()).toEqual(["orphan_check_skipped"]);
    expect(reused.signals).toEqual([]);
    h.cleanup();
    await crashed();
    const foreign = probe({ cmdline: () => "tirion --session-id other" });
    await reapOrphans(h.ctx, foreign);
    expect(types()).toEqual(["orphan_check_skipped"]);
    expect(foreign.signals).toEqual([]);
  });

  it("just resumes when the pid is gone, and skips when no session id is recorded", async () => {
    await crashed();
    await reapOrphans(h.ctx, probe({ startTime: () => undefined }));
    expect(h.events()).toEqual([]);
    expect(h.ctx.holder.state.items[0]?.tirionChild).toBeUndefined();
    h.cleanup();
    await crashed();
    const rest = { ...h.ctx.holder.state.items[0]! };
    delete rest.tirionSessionId;
    h.ctx.holder.state = { ...h.ctx.holder.state, items: [rest] };
    await reapOrphans(h.ctx, probe());
    expect(types()).toEqual(["orphan_check_skipped"]);
  });

  it("ignores items without a recorded child", async () => {
    h = await makeHarness();
    await reapOrphans(h.ctx, probe());
    expect(h.events()).toEqual([]);
  });
});
