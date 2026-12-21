import { access, readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type RunFailure, type RunResult } from "./exec.js";
import {
  addExact,
  classifyBump,
  detectPackageManager,
  install,
  outdated,
  pinnedVersion,
  readPinned,
  readScripts,
  runScript,
  uninstall,
  addExactGroup,
  viewDeprecation,
  verifyLockfile,
  updateLockfile,
} from "./npm.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("node:fs/promises", () => ({ access: vi.fn(), readFile: vi.fn() }));

const limits = { timeoutMs: 1000 };
const run = vi.mocked(runCommand);

function ok(stdout = ""): RunResult {
  return { ok: true, stdout, stderr: "", durationMs: 7, truncated: false };
}

function fail(over: Partial<RunFailure> = {}): RunFailure {
  return {
    ok: false,
    reason: "nonzero-exit",
    exitCode: 1,
    stdout: "",
    stderr: "",
    durationMs: 7,
    truncated: false,
    ...over,
  };
}

function lockfiles(...present: string[]): void {
  vi.mocked(access).mockImplementation(async (path) => {
    if (present.some((file) => String(path).endsWith(`/${file}`))) {
      return;
    }
    throw new Error("ENOENT");
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("detectPackageManager", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ])("detects %s as %s", async (file, manager) => {
    lockfiles(file);
    expect(await detectPackageManager("/r")).toEqual({ ok: true, manager });
  });

  it("prefers pnpm when several lockfiles exist", async () => {
    lockfiles("package-lock.json", "pnpm-lock.yaml");
    expect(await detectPackageManager("/r")).toEqual({ ok: true, manager: "pnpm" });
  });

  it("returns a typed error when no lockfile exists", async () => {
    lockfiles();
    expect(await detectPackageManager("/r")).toMatchObject({ ok: false, reason: "no-lockfile" });
  });
});

describe("classifyBump", () => {
  it.each([
    ["1.2.3", "1.2.4", "patch"],
    ["1.2.3", "1.3.0", "minor"],
    ["0.27.2", "1.7.9", "major"],
    ["2.0.0-beta.1", "2.0.0-beta.2", "patch"],
    ["1.2.3", "2.0.0-rc.1", "major"],
    ["1.2.3", "1.3.0-rc.1", "minor"],
  ])("%s -> %s is %s", (current, latest, bump) => {
    expect(classifyBump(current, latest)).toBe(bump);
  });

  it.each([
    ["1.2.3", "1.2.3"],
    ["2.0.0", "1.9.0"],
    ["nonsense", "1.0.0"],
    ["1.0.0", "latest"],
  ])("%s -> %s is not an upgrade", (current, latest) => {
    expect(classifyBump(current, latest)).toBeUndefined();
  });
});

describe("outdated", () => {
  const json = JSON.stringify({
    axios: { current: "0.27.2", wanted: "0.27.2", latest: "1.7.9" },
    lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21" },
    missing: { wanted: "1.0.0", latest: "1.0.0" },
  });

  it("treats npm exiting 1 with JSON as success", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ exitCode: 1, stdout: json }));
    const result = await outdated("/r", limits);
    expect(result).toEqual({
      ok: true,
      durationMs: 7,
      unclassified: [{ name: "missing", current: null, latest: "1.0.0", reason: "missing-version" }],
      packages: [
        { name: "axios", current: "0.27.2", wanted: "0.27.2", latest: "1.7.9", bump: "major" },
        { name: "lodash", current: "4.17.20", wanted: "4.17.21", latest: "4.17.21", bump: "patch" },
      ],
    });
    expect(run).toHaveBeenCalledWith("npm", ["outdated", "--json"], { cwd: "/r", ...limits });
  });

  it("reports packages it cannot classify instead of dropping them", async () => {
    lockfiles("package-lock.json");
    const body = {
      git: { current: "github:a/b", latest: "1.0.0" },
      same: { current: "1.0.0", latest: "1.0.0" },
      newer: { current: "2.0.0", latest: "1.0.0" },
      ok: { current: "1.0.0", latest: "1.0.1" },
    };
    run.mockResolvedValue(fail({ stdout: JSON.stringify(body) }));
    const result = await outdated("/r", limits);
    expect(result).toMatchObject({ ok: true, packages: [{ name: "ok", bump: "patch" }] });
    expect(result.ok && result.unclassified).toEqual([
      { name: "git", current: "github:a/b", latest: "1.0.0", reason: "invalid-semver" },
      { name: "same", current: "1.0.0", latest: "1.0.0", reason: "not-newer" },
      { name: "newer", current: "2.0.0", latest: "1.0.0", reason: "not-newer" },
    ]);
  });

  it("returns an empty list on exit 0 with no output", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(ok(""));
    expect(await outdated("/r", limits)).toMatchObject({ ok: true, packages: [] });
  });

  it("uses the first location when npm reports an array", async () => {
    lockfiles("package-lock.json");
    const body = { a: [{ current: "1.0.0", latest: "1.1.0" }, { current: "1.0.0", latest: "2.0.0" }] };
    run.mockResolvedValue(fail({ stdout: JSON.stringify(body) }));
    expect(await outdated("/r", limits)).toMatchObject({
      packages: [{ name: "a", wanted: "1.0.0", bump: "minor" }],
    });
  });

  it("fails on exit 1 with no output", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ stderr: "registry down" }));
    expect(await outdated("/r", limits)).toMatchObject({ ok: false, reason: "nonzero-exit" });
  });

  it("fails on other exit codes even with output", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ exitCode: 2, stdout: json }));
    expect(await outdated("/r", limits)).toMatchObject({ ok: false, reason: "nonzero-exit" });
  });

  it("passes timeouts through", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null }));
    expect(await outdated("/r", limits)).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("reports unparseable output", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ stdout: "not json" }));
    expect(await outdated("/r", limits)).toMatchObject({ ok: false, reason: "parse-failed" });
  });

  it("returns the no-lockfile error", async () => {
    lockfiles();
    expect(await outdated("/r", limits)).toMatchObject({ reason: "no-lockfile" });
    expect(run).not.toHaveBeenCalled();
  });

  it("uses pnpm's JSON format", async () => {
    lockfiles("pnpm-lock.yaml");
    run.mockResolvedValue(fail({ stdout: json }));
    await outdated("/r", limits);
    expect(run).toHaveBeenCalledWith("pnpm", ["outdated", "--format", "json"], { cwd: "/r", ...limits });
  });

  it("parses yarn classic table output", async () => {
    lockfiles("yarn.lock");
    const table = {
      type: "table",
      data: { head: [], body: [["left-pad", "1.0.0", "1.0.1", "1.3.0", "dependencies"], []] },
    };
    const stdout = `${JSON.stringify({ type: "info", data: "x" })}\n${JSON.stringify(table)}\n\n`;
    run.mockResolvedValue(fail({ stdout }));
    expect(await outdated("/r", limits)).toMatchObject({
      packages: [{ name: "left-pad", wanted: "1.0.1", latest: "1.3.0", bump: "minor" }],
    });
  });
});

describe("install", () => {
  it.each([
    ["package-lock.json", "npm", ["ci"]],
    ["pnpm-lock.yaml", "pnpm", ["install", "--frozen-lockfile"]],
    ["yarn.lock", "yarn", ["install", "--frozen-lockfile"]],
  ])("with %s runs %s frozen", async (file, manager, args) => {
    lockfiles(file);
    run.mockResolvedValue(ok());
    expect(await install("/r", limits)).toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledWith(manager, args, { cwd: "/r", ...limits });
  });

  it.each([
    ["package-lock.json", "npm", ["install"]],
    ["pnpm-lock.yaml", "pnpm", ["install", "--no-frozen-lockfile"]],
    ["yarn.lock", "yarn", ["install"]],
  ])("with %s and frozen:false runs non-frozen %s", async (file, manager, args) => {
    lockfiles(file);
    run.mockResolvedValue(ok());
    await install("/r", limits, { frozen: false });
    expect(run).toHaveBeenCalledWith(manager, args, { cwd: "/r", ...limits });
  });

  it("returns failures as data", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(fail({ exitCode: 1, stderr: "ERESOLVE" }));
    expect(await install("/r", limits)).toMatchObject({ ok: false, stderr: "ERESOLVE" });
  });

  it("returns the no-lockfile error", async () => {
    lockfiles();
    expect(await install("/r", limits)).toMatchObject({ reason: "no-lockfile" });
  });
});

describe("addExact", () => {
  it.each([
    ["package-lock.json", "npm", ["install", "--save-exact"]],
    ["pnpm-lock.yaml", "pnpm", ["add", "--save-exact"]],
    ["yarn.lock", "yarn", ["add", "--exact"]],
  ])("with %s uses %s", async (file, manager, base) => {
    lockfiles(file);
    run.mockResolvedValue(ok());
    await addExact("/r", "@scope/pkg", "1.7.9", limits);
    expect(run).toHaveBeenCalledWith(manager, [...base, "@scope/pkg@1.7.9"], { cwd: "/r", ...limits });
  });

  it.each(["--global", "Bad Name", "", "a;rm"])("rejects package name %j", async (name) => {
    expect(await addExact("/r", name, "1.0.0", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["^1.0.0", "latest", "1.x", "--force"])("rejects non-exact version %j", async (version) => {
    expect(await addExact("/r", "axios", version, limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("readScripts", () => {
  it("lists the scripts the package.json defines", async () => {
    vi.mocked(readFile).mockResolvedValue('{"scripts":{"start":"a","test":"b"}}');
    expect(await readScripts("/r")).toEqual({ ok: true, scripts: ["start", "test"] });
  });

  it("returns no scripts when the field is absent", async () => {
    vi.mocked(readFile).mockResolvedValue("{}");
    expect(await readScripts("/r")).toEqual({ ok: true, scripts: [] });
  });

  it("reports an unreadable, malformed or mis-shaped manifest", async () => {
    vi.mocked(readFile).mockRejectedValueOnce(new Error("ENOENT"));
    expect(await readScripts("/r")).toMatchObject({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    vi.mocked(readFile).mockResolvedValueOnce("not json");
    expect(await readScripts("/r")).toMatchObject({ ok: false, reason: "manifest-unreadable" });
    vi.mocked(readFile).mockResolvedValueOnce('{"scripts":[1]}');
    expect(await readScripts("/r")).toMatchObject({ ok: false, reason: "manifest-unreadable" });
    vi.mocked(readFile).mockRejectedValueOnce("plain");
    expect(await readScripts("/r")).toMatchObject({ ok: false, message: "plain" });
  });
});

describe("uninstall", () => {
  it("uses each manager's remove command and rejects bad names", async () => {
    lockfiles("package-lock.json");
    run.mockResolvedValue(ok());
    await uninstall("/r", "uuid", limits);
    expect(run).toHaveBeenCalledWith("npm", ["uninstall", "uuid"], { cwd: "/r", ...limits });
    expect(await uninstall("/r", "--force", limits)).toMatchObject({ reason: "invalid-argument" });
  });
});

describe("verifyLockfile and a decided manager", () => {
  it("uses each manager's dry-run form and ignores stray lockfiles when the manager is given", async () => {
    run.mockResolvedValue(ok());
    lockfiles("yarn.lock");
    await verifyLockfile("/r", limits, "npm");
    expect(run).toHaveBeenCalledWith("npm", ["ci", "--dry-run", "--ignore-scripts"], { cwd: "/r", ...limits });
    await verifyLockfile("/r", limits, "pnpm");
    expect(run).toHaveBeenLastCalledWith("pnpm", ["install", "--frozen-lockfile", "--lockfile-only", "--ignore-scripts"], { cwd: "/r", ...limits });
    await verifyLockfile("/r", limits, "yarn");
    expect(run).toHaveBeenLastCalledWith("yarn", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: "/r", ...limits });
    await install("/r", limits, { frozen: false, manager: "npm" });
    expect(run).toHaveBeenLastCalledWith("npm", ["install"], { cwd: "/r", ...limits });
    await addExact("/r", "a", "1.0.0", limits, "npm");
    expect(run).toHaveBeenLastCalledWith("npm", ["install", "--save-exact", "a@1.0.0"], { cwd: "/r", ...limits });
  });
});

describe("updateLockfile", () => {
  it("rewrites the lockfile without installing, in each manager's form", async () => {
    run.mockResolvedValue(ok());
    await updateLockfile("/r", limits, "npm");
    expect(run).toHaveBeenLastCalledWith("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: "/r", ...limits });
    await updateLockfile("/r", limits, "pnpm");
    expect(run).toHaveBeenLastCalledWith("pnpm", ["install", "--no-frozen-lockfile", "--lockfile-only", "--ignore-scripts"], { cwd: "/r", ...limits });
    await updateLockfile("/r", limits, "yarn");
    expect(run).toHaveBeenLastCalledWith("yarn", ["install", "--ignore-scripts"], { cwd: "/r", ...limits });
  });
});

describe("runScript", () => {
  it("runs a script through the detected manager", async () => {
    lockfiles("pnpm-lock.yaml");
    run.mockResolvedValue(fail({ stdout: "3 tests failed" }));
    expect(await runScript("/r", "test", limits)).toMatchObject({ ok: false, stdout: "3 tests failed" });
    expect(run).toHaveBeenCalledWith("pnpm", ["run", "test"], { cwd: "/r", ...limits });
  });

  it("rejects option-like script names", async () => {
    expect(await runScript("/r", "--help", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("readPinned / pinnedVersion", () => {
  it("merges the dependency sections and reports an unreadable manifest", async () => {
    vi.mocked(readFile).mockResolvedValueOnce('{"dependencies":{"a":"1.0.0"},"devDependencies":{"b":"^2.1.0"},"optionalDependencies":{"c":"3.0.0"}}');
    expect(await readPinned("/r")).toEqual({ ok: true, versions: { a: "1.0.0", b: "^2.1.0", c: "3.0.0" } });
    vi.mocked(readFile).mockResolvedValueOnce("{}");
    expect(await readPinned("/r")).toEqual({ ok: true, versions: {} });
    vi.mocked(readFile).mockRejectedValueOnce(new Error("ENOENT"));
    expect(await readPinned("/r")).toMatchObject({ ok: false, message: "ENOENT" });
    vi.mocked(readFile).mockRejectedValueOnce("plain");
    expect(await readPinned("/r")).toMatchObject({ ok: false, message: "plain" });
  });

  it("reads an exact version from a spec", () => {
    expect(pinnedVersion("2.8.5")).toBe("2.8.5");
    expect(pinnedVersion("^2.8.5")).toBe("2.8.5");
    expect(pinnedVersion("latest")).toBeUndefined();
    expect(pinnedVersion(undefined)).toBeUndefined();
  });
});

describe("addExactGroup and viewDeprecation", () => {
  it("installs several exact versions in one command, refusing bad specs", async () => {
    run.mockResolvedValue(ok());
    await addExactGroup("/r", [{ pkg: "a", version: "1.0.0" }, { pkg: "@s/b", version: "2.0.0" }], limits, "npm");
    expect(run).toHaveBeenCalledWith("npm", ["install", "--save-exact", "a@1.0.0", "@s/b@2.0.0"], { cwd: "/r", ...limits });
    expect(await addExactGroup("/r", [{ pkg: "a", version: "^1" }], limits, "npm")).toMatchObject({ reason: "invalid-argument" });
    expect(await addExactGroup("/r", [{ pkg: "--x", version: "1.0.0" }], limits, "npm")).toMatchObject({ reason: "invalid-argument" });
  });

  it("reads the deprecation message of one version", async () => {
    run.mockResolvedValue(ok('"Please use x"\n'));
    expect(await viewDeprecation("/r", "faker", "6.6.6", limits)).toEqual({ ok: true, deprecated: "Please use x" });
    expect(run).toHaveBeenCalledWith("npm", ["view", "faker@6.6.6", "deprecated", "--json"], { cwd: "/r", ...limits });
    run.mockResolvedValue(ok(""));
    expect(await viewDeprecation("/r", "faker", "6.6.6", limits)).toEqual({ ok: true, deprecated: undefined });
    run.mockResolvedValue(fail());
    expect(await viewDeprecation("/r", "faker", "6.6.6", limits)).toMatchObject({ ok: false });
    expect(await viewDeprecation("/r", "--x", "6.6.6", limits)).toMatchObject({ reason: "invalid-argument" });
  });
});
