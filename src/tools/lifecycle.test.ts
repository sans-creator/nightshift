import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killAllChildren, killProcessTree, onChildrenChanged } from "./exec.js";
import {
  acquireRunLock,
  installSignalHandlers,
  isProcessAlive,
  LOCK_FILE_NAME,
} from "./lifecycle.js";

vi.mock("./exec.js", () => ({
  killAllChildren: vi.fn(),
  killProcessTree: vi.fn(),
  liveChildPids: vi.fn(() => []),
  onChildrenChanged: vi.fn(() => vi.fn()),
}));

let dir: string;
let lockPath: string;

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Pretends exactly these pids exist. */
function alive(...pids: number[]): void {
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (pids.includes(pid)) {
      return true;
    }
    throw errno("ESRCH");
  });
}

function writeLock(content: string): void {
  writeFileSync(lockPath, content);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-lock-"));
  lockPath = join(dir, LOCK_FILE_NAME);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(killProcessTree).mockClear();
  vi.mocked(killAllChildren).mockClear();
  rmSync(dir, { recursive: true, force: true });
});

describe("isProcessAlive", () => {
  it("is true for a live pid, and for EPERM", () => {
    alive(10);
    expect(isProcessAlive(10)).toBe(true);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw errno("EPERM");
    });
    expect(isProcessAlive(10)).toBe(true);
  });

  it("is false for ESRCH and non-errno errors", () => {
    alive();
    expect(isProcessAlive(10)).toBe(false);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw "weird";
    });
    expect(isProcessAlive(10)).toBe(false);
  });
});

describe("acquireRunLock", () => {
  it("creates the lock with our pid and removes it on release", () => {
    const log = vi.fn();
    const result = acquireRunLock(join(dir, "nested"), log, () => undefined);
    expect(result).toMatchObject({ ok: true, recovered: false });
    const path = join(dir, "nested", LOCK_FILE_NAME);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ pid: process.pid, children: [] });
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    if (result.ok) result.release();
    expect(existsSync(path)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it("treats a lock naming a dead process as a crash, logs it and reaps orphans", () => {
    writeLock(JSON.stringify({ pid: 999001, children: [999002, 999003] }));
    alive(999002);
    const log = vi.fn();
    const result = acquireRunLock(dir, log);
    expect(result).toMatchObject({ ok: true, recovered: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("999001"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("999002"));
    expect(killProcessTree).toHaveBeenCalledTimes(1);
    expect(killProcessTree).toHaveBeenCalledWith(999002);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
  });

  it("refuses when the lock names another live process", () => {
    const content = JSON.stringify({ pid: 999001, children: [] });
    writeLock(content);
    alive(999001);
    expect(acquireRunLock(dir, vi.fn())).toEqual({
      ok: false,
      reason: "already-running",
      pid: 999001,
    });
    expect(readFileSync(lockPath, "utf8")).toBe(content);
  });

  it("takes over a lock that names our own pid (stale after pid reuse)", () => {
    writeLock(JSON.stringify({ pid: process.pid, children: [] }));
    alive(process.pid);
    expect(acquireRunLock(dir, vi.fn())).toMatchObject({ ok: true, recovered: true });
  });

  it("treats a corrupt lock as a crash", () => {
    writeLock("{not json");
    const log = vi.fn();
    expect(acquireRunLock(dir, log)).toMatchObject({ ok: true, recovered: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("unreadable"));
    writeLock(JSON.stringify({ pid: "x" }));
    expect(acquireRunLock(dir, log)).toMatchObject({ recovered: true });
  });

  it("keeps the lock's child list current so orphans can be found after SIGKILL", () => {
    const result = acquireRunLock(dir, vi.fn(), () => undefined);
    const listener = vi.mocked(onChildrenChanged).mock.calls.at(-1)?.[0];
    expect(listener).toBeDefined();
    listener?.([11, 12]);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toEqual({
      pid: process.pid,
      children: [11, 12],
    });
    if (result.ok) result.release();
  });

  it("records the start time of the owner and of each child when the platform reports one", () => {
    const result = acquireRunLock(dir, vi.fn(), (pid) => (pid === 12 ? undefined : `t${pid}`));
    vi.mocked(onChildrenChanged).mock.calls.at(-1)?.[0]([11, 12]);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toEqual({
      pid: process.pid,
      startTime: `t${process.pid}`,
      children: [{ pid: 11, startTime: "t11" }, 12],
    });
    if (result.ok) result.release();
  });

  it("kills only the recorded children that are still the same process", () => {
    const children = [
      { pid: 999002, startTime: "100" },
      { pid: 999003, startTime: "100" },
      { pid: 999004, startTime: "100" },
    ];
    writeLock(JSON.stringify({ pid: 999001, startTime: "1", children }));
    alive();
    const starts: Record<number, string> = { 999002: "100", 999003: "250" };
    const result = acquireRunLock(dir, vi.fn(), (pid) => starts[pid]);
    expect(result).toMatchObject({ ok: true, recovered: true, reaped: [999002] });
    expect(killProcessTree).toHaveBeenCalledTimes(1);
    expect(killProcessTree).toHaveBeenCalledWith(999002);
  });

  it("takes over a lock whose owner pid now belongs to a different process", () => {
    writeLock(JSON.stringify({ pid: 999001, startTime: "5", children: [] }));
    alive(999001);
    expect(acquireRunLock(dir, vi.fn(), () => "6")).toMatchObject({ ok: true, recovered: true });
  });

  it("refuses when the recorded owner is still the same live process, or cannot be told apart", () => {
    writeLock(JSON.stringify({ pid: 999001, startTime: "5", children: [] }));
    alive(999001);
    expect(acquireRunLock(dir, vi.fn(), () => "5")).toMatchObject({ ok: false, reason: "already-running" });
    expect(acquireRunLock(dir, vi.fn(), () => undefined)).toMatchObject({ ok: false, reason: "already-running" });
  });
});

describe("installSignalHandlers", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])("on %s kills children, runs beforeExit, then exits %i", (signal, code) => {
    const handlers = new Map<string, () => void>();
    vi.spyOn(process, "on").mockImplementation((event, handler) => {
      handlers.set(String(event), handler as () => void);
      return process;
    });
    const off = vi.spyOn(process, "off").mockImplementation(() => process);
    const order: string[] = [];
    vi.mocked(killAllChildren).mockImplementation(() => {
      order.push("kill");
    });
    const uninstall = installSignalHandlers({
      beforeExit: () => order.push("release"),
      exit: (c) => order.push(`exit ${c}`),
    });
    handlers.get(signal)?.();
    expect(order).toEqual(["kill", "release", `exit ${code}`]);
    uninstall();
    expect(off).toHaveBeenCalledTimes(2);
  });

  it("works without beforeExit", () => {
    const handlers = new Map<string, () => void>();
    vi.spyOn(process, "on").mockImplementation((event, handler) => {
      handlers.set(String(event), handler as () => void);
      return process;
    });
    const exit = vi.fn();
    installSignalHandlers({ exit });
    handlers.get("SIGTERM")?.();
    expect(exit).toHaveBeenCalledWith(143);
  });
});
