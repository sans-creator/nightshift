import { describe, expect, it } from "vitest";
import { parseStat, reapOrphan, readStartTime, realProbe, type ProcessProbe } from "./orphan.js";

function fake(over: Partial<ProcessProbe> & { alive?: () => boolean } = {}): ProcessProbe & { signals: string[] } {
  const signals: string[] = [];
  let dead = false;
  return {
    signals,
    startTime: () => (dead ? undefined : "100"),
    cmdline: () => "tirion --session-id sess-1 --prompt x",
    signalGroup: (_pid, signal) => {
      signals.push(signal);
      dead = true;
    },
    sleep: async () => {},
    ...over,
  };
}

const child = { pid: 4242, startTime: "100" };

describe("parseStat", () => {
  it("reads state and field 22 even when comm has spaces and parentheses", () => {
    const rest = Array.from({ length: 18 }, (_, i) => String(i)).join(" ");
    expect(parseStat(`1 (a b) c) S ${rest} 777 more`)).toEqual({ state: "S", startTime: "777" });
    expect(parseStat("garbage")).toBeUndefined();
  });

  it("reads this process", () => {
    expect(readStartTime(process.pid)).toMatch(/^\d+$/);
    expect(readStartTime(2 ** 22 + 12345)).toBeUndefined();
    expect(realProbe.cmdline(process.pid)).toContain("node");
    expect(realProbe.cmdline(2 ** 22 + 12345)).toBeUndefined();
    realProbe.signalGroup(2 ** 22 + 12345, "SIGTERM");
  });
});

describe("reapOrphan", () => {
  it("kills a live process that matches pid, start time and session id", async () => {
    const probe = fake();
    expect(await reapOrphan(child, "sess-1", probe)).toEqual({ action: "killed" });
    expect(probe.signals).toEqual(["SIGTERM"]);
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const signals: string[] = [];
    let dead = false;
    const probe = fake({
      startTime: () => (dead ? undefined : "100"),
      signalGroup: (_pid, signal) => {
        signals.push(signal);
        dead = signal === "SIGKILL";
      },
    });
    expect(await reapOrphan(child, "sess-1", probe, 400)).toEqual({ action: "killed" });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not kill a reused pid", async () => {
    const probe = fake({ startTime: () => "999" });
    expect(await reapOrphan(child, "sess-1", probe)).toMatchObject({ action: "skipped", reason: expect.stringContaining("reused") });
    expect(probe.signals).toEqual([]);
  });

  it("does not kill a process without our session id, or with an unreadable cmdline", async () => {
    const other = fake({ cmdline: () => "tirion --session-id other" });
    expect(await reapOrphan(child, "sess-1", other)).toMatchObject({ action: "skipped" });
    const none = fake({ cmdline: () => undefined });
    expect(await reapOrphan(child, "sess-1", none)).toMatchObject({ action: "skipped" });
    expect(other.signals.concat(none.signals)).toEqual([]);
  });

  it("does nothing when the pid is gone", async () => {
    const probe = fake({ startTime: () => undefined });
    expect(await reapOrphan(child, "sess-1", probe)).toEqual({ action: "gone" });
    expect(probe.signals).toEqual([]);
  });
});
