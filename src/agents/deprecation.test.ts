import { afterEach, describe, expect, it } from "vitest";
import { KNOWN_REPLACEMENTS, deprecationProblem, suggestionFrom } from "./deprecation.js";
import { failed, makeHarness, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h?.cleanup());
const item = () => h.ctx.holder.state.items[0]!;

describe("suggestionFrom", () => {
  it("reads the replacement a deprecation message names", () => {
    expect(suggestionFrom("Please use @faker-js/faker instead.")).toBe("@faker-js/faker");
    expect(suggestionFrom("replaced by\nfoo.")).toBe("foo");
    expect(suggestionFrom("Moved to bar, sorry")).toBe("bar");
    expect(suggestionFrom("no longer maintained")).toBeUndefined();
    expect(suggestionFrom("use ")).toBeUndefined();
  });
});

describe("deprecationProblem", () => {
  it("names the message and the replacement of a deprecated release, and attempts nothing", async () => {
    h = await makeHarness();
    h.tools.viewDeprecation.mockResolvedValue({ ok: true, deprecated: "Please use @faker-js/faker instead." });
    expect(await deprecationProblem(h.ctx, item())).toBe(
      "Deprecated release: axios@1.7.9 is deprecated: Please use @faker-js/faker instead. Suggested replacement: @faker-js/faker.",
    );
    expect(h.tools.viewDeprecation).toHaveBeenCalledWith("/target", "axios", "1.7.9", expect.anything());
  });

  it("falls back to the known replacement and stays quiet about a deprecation without one", async () => {
    h = await makeHarness();
    h.tools.viewDeprecation.mockResolvedValue({ ok: true, deprecated: "gone." });
    expect(await deprecationProblem(h.ctx, item())).toBe("Deprecated release: axios@1.7.9 is deprecated: gone.");
    h.ctx.holder.state = { ...h.ctx.holder.state, items: [{ ...item(), pkg: "faker" }] };
    h.tools.viewDeprecation.mockResolvedValue({ ok: true, deprecated: undefined });
    expect(await deprecationProblem(h.ctx, item())).toContain("faker has been replaced by @faker-js/faker");
    expect(KNOWN_REPLACEMENTS["faker"]).toBe("@faker-js/faker");
  });

  it("lets a clean release, or a failed lookup, through", async () => {
    h = await makeHarness();
    expect(await deprecationProblem(h.ctx, item())).toBeUndefined();
    h.tools.viewDeprecation.mockResolvedValue(failed);
    expect(await deprecationProblem(h.ctx, item())).toBeUndefined();
  });
});
