import { describe, expect, it } from "vitest";
import { isTestFile, testsTouched } from "./test-guard.js";

describe("test guard", () => {
  it("recognises test dirs and *.test.* / *.spec.* names", () => {
    expect(isTestFile("test/ids.js", ["test"])).toBe(true);
    expect(isTestFile("test", ["test"])).toBe(true);
    expect(isTestFile("src/a.spec.ts", ["test"])).toBe(true);
    expect(isTestFile("src/a.test.js", [])).toBe(true);
    expect(isTestFile("src/a.js", ["test"])).toBe(false);
    expect(isTestFile("testing/a.js", ["test"])).toBe(false);
  });

  it("reports only tests that changed after the call", () => {
    expect(testsTouched(["test/old.js"], ["test/old.js", "test/new.js", "src/x.js"], ["test"])).toEqual(["test/new.js"]);
  });
});
