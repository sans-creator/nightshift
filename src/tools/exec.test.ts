import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killAllChildren, liveChildPids, onChildrenChanged, runCommand } from "./exec.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid: 4242,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}

function useChild(child: FakeChild): void {
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
}

const options = { cwd: "/repo", timeoutMs: 1000 };

describe("runCommand", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(spawn).mockReset();
  });

  it("returns captured output on success without using a shell", async () => {
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("git", ["status"], options);
    child.stdout.emit("data", Buffer.from("out"));
    child.stderr.emit("data", Buffer.from("err"));
    child.emit("close", 0);
    const result = await pending;
    expect(result).toMatchObject({ ok: true, stdout: "out", stderr: "err", truncated: false });
    expect(spawn).toHaveBeenCalledWith(
      "git",
      ["status"],
      expect.objectContaining({ cwd: "/repo", shell: false, detached: true }),
    );
  });

  it("merges extra env over the parent's, and passes an explicitly given secret", async () => {
    vi.stubEnv("NIGHTSHIFT_PLAIN", "kept");
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npx", ["x"], { ...options, env: { SONAR_TOKEN: "t" } });
    child.emit("close", 0);
    await pending;
    const passed = vi.mocked(spawn).mock.calls[0]?.[2];
    expect(passed?.env).toMatchObject({ SONAR_TOKEN: "t", NIGHTSHIFT_PLAIN: "kept" });
    vi.unstubAllEnvs();
  });

  it("never lets a child inherit nightshift's own secrets", async () => {
    vi.stubEnv("SONAR_TOKEN", "squ_parent");
    vi.stubEnv("OMEGA_STORE_KEY", "store-key");
    vi.stubEnv("NIGHTSHIFT_PLAIN", "kept");
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["install"], options);
    child.emit("close", 0);
    await pending;
    const env = vi.mocked(spawn).mock.calls[0]?.[2]?.env ?? {};
    expect(env).not.toHaveProperty("SONAR_TOKEN");
    expect(env).not.toHaveProperty("OMEGA_STORE_KEY");
    expect(env).toMatchObject({ NIGHTSHIFT_PLAIN: "kept" });
    expect(process.env["SONAR_TOKEN"]).toBe("squ_parent");
    vi.unstubAllEnvs();
  });

  it("tells onSpawn the child pid, and survives a throwing observer", async () => {
    const child = fakeChild();
    useChild(child);
    const seen: number[] = [];
    const pending = runCommand("x", [], { ...options, onSpawn: (pid) => { seen.push(pid); throw new Error("boom"); } });
    child.emit("close", 0);
    expect(await pending).toMatchObject({ ok: true });
    expect(seen).toHaveLength(child.pid === undefined ? 0 : 1);
  });

  it("reports a non-zero exit as data", async () => {
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["test"], options);
    child.stdout.emit("data", Buffer.from("3 failed"));
    child.emit("close", 2);
    expect(await pending).toMatchObject({
      ok: false,
      reason: "nonzero-exit",
      exitCode: 2,
      stdout: "3 failed",
    });
  });

  it("kills the whole process group on timeout", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["test"], options);
    child.stdout.emit("data", Buffer.from("partial"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({
      ok: false,
      reason: "timeout",
      exitCode: null,
      stdout: "partial",
    });
    expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
    child.emit("close", null);
  });

  it("falls back to killing the child when the group kill fails", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid < 0) {
        throw new Error("ESRCH");
      }
      return true;
    });
    useChild(fakeChild());
    const pending = runCommand("npm", ["test"], options);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).ok).toBe(false);
    expect(kill).toHaveBeenCalledWith(4242, "SIGKILL");
  });

  it("tolerates the child already being gone", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    useChild(fakeChild());
    const pending = runCommand("npm", ["test"], options);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ reason: "timeout" });
  });

  it("caps captured output and marks it truncated", async () => {
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["ci"], { ...options, maxBytes: 5 });
    child.stdout.emit("data", Buffer.from("abcd"));
    child.stdout.emit("data", Buffer.from("efgh"));
    child.stdout.emit("data", Buffer.from("ijkl"));
    child.emit("close", 0);
    expect(await pending).toMatchObject({ ok: true, stdout: "abcde", truncated: true });
  });

  it("reports spawn errors", async () => {
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("nope", [], options);
    child.emit("error", new Error("spawn nope ENOENT"));
    child.emit("close", null);
    expect(await pending).toMatchObject({
      ok: false,
      reason: "spawn-failed",
      stderr: "spawn nope ENOENT",
    });
  });

  it("reports a synchronous spawn throw", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new TypeError("bad args");
    });
    expect(await runCommand("x", [], options)).toMatchObject({
      reason: "spawn-failed",
      stderr: "bad args",
    });
  });

  it("stringifies non-Error throws", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw "boom";
    });
    expect(await runCommand("x", [], options)).toMatchObject({ stderr: "boom" });
  });

  it("rejects a missing or invalid timeout without spawning", async () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await runCommand("git", [], { cwd: "/repo", timeoutMs });
      expect(result).toMatchObject({ ok: false, reason: "spawn-failed" });
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("tracks live children and releases them on close", async () => {
    const seen: number[][] = [];
    const stop = onChildrenChanged((pids) => seen.push(pids));
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["ci"], options);
    expect(liveChildPids()).toEqual([4242]);
    child.emit("close", 0);
    await pending;
    expect(liveChildPids()).toEqual([]);
    expect(seen).toEqual([[4242], []]);
    stop();
  });

  it("keeps running and timing a child when a children-changed observer throws", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const stop = onChildrenChanged(() => {
      throw new Error("ENOSPC: lock write failed");
    });
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["test"], options);
    child.stdout.emit("data", Buffer.from("still captured"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ ok: false, reason: "timeout", stdout: "still captured" });
    expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
    expect(liveChildPids()).toEqual([]);
    stop();
  });

  it("releases a child that errors", async () => {
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("nope", [], options);
    child.emit("error", new Error("ENOENT"));
    await pending;
    expect(liveChildPids()).toEqual([]);
  });

  it("killAllChildren kills every live process group and clears the set", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = fakeChild();
    useChild(child);
    const pending = runCommand("npm", ["test"], options);
    killAllChildren();
    expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
    expect(liveChildPids()).toEqual([]);
    child.emit("close", null);
    await pending;
  });

  it("killAllChildren is a no-op with no children", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    killAllChildren();
    expect(kill).not.toHaveBeenCalled();
  });
});
