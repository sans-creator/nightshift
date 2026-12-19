import { afterEach, describe, expect, it, vi } from "vitest";
import { errorMessage, parseJsonOrUndefined, scrubSecret, sleep } from "./util.js";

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
