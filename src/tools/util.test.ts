import { afterEach, describe, expect, it, vi } from "vitest";
import { errorMessage, parseJsonOrUndefined, scrubDeep, scrubSecret, scrubSecrets, sleep } from "./util.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("errorMessage", () => {
  it("uses an Error's message and stringifies anything else", () => {
    expect(errorMessage(new Error("disk full"))).toBe("disk full");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("parseJsonOrUndefined", () => {
  it("parses JSON and answers undefined for anything else", () => {
    expect(parseJsonOrUndefined('{"a":[1]}')).toEqual({ a: [1] });
    expect(parseJsonOrUndefined("not json")).toBeUndefined();
    expect(parseJsonOrUndefined("")).toBeUndefined();
  });
});

describe("scrubSecret", () => {
  it("masks every occurrence of the secret, and leaves text alone for an empty secret", () => {
    expect(scrubSecret("token squ_1 and squ_1 again", "squ_1")).toBe("token *** and *** again");
    expect(scrubSecret("nothing to hide", "")).toBe("nothing to hide");
  });
});

const TOKEN = "squ_FAKE0123456789abcdef";
const KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";

describe("scrubSecrets", () => {
  it("masks every configured secret and ignores values too short to be one", () => {
    expect(scrubSecrets(`Authorization: ${TOKEN} key=${KEY} token`, [TOKEN, KEY, "tok", ""])).toBe("Authorization: *** key=*** token");
  });
});

describe("scrubSecrets accumulation", () => {
  it("applies each secret to the running result, in order, and returns the input when none apply", () => {
    expect(scrubSecrets("aaaaaaaa-bbbbbbbb-aaaaaaaa", ["aaaaaaaa", "bbbbbbbb"])).toBe("***-***-***");
    expect(scrubSecrets("plain text", [])).toBe("plain text");
  });
});

describe("scrubDeep", () => {
  it("scrubs strings inside arrays and objects, keeping keys, numbers and shape", () => {
    const value = { message: `failed with ${TOKEN}`, issueKeys: ["K1", TOKEN], diffs: [{ metric: "bugs", baseline: 0, regressed: false }], pid: 42, none: undefined };
    expect(scrubDeep(value, [TOKEN])).toEqual({ message: "failed with ***", issueKeys: ["K1", "***"], diffs: [{ metric: "bugs", baseline: 0, regressed: false }], pid: 42, none: undefined });
    expect(scrubDeep(null, [TOKEN])).toBeNull();
  });
});

describe("sleep", () => {
  it("resolves after the given time", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const pending = sleep(1000).then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toHaveBeenCalledTimes(1);
  });
});
