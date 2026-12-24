import { describe, expect, it } from "vitest";
import { resolveMetadataBase } from "../src/lib/public-url";

describe("metadataBase", () => {
  it("uses GLOSSY_PUBLIC_URL", () => {
    expect(resolveMetadataBase("https://example.org").origin).toBe("https://example.org");
  });
  it("falls back to gloss.li when unset, blank or invalid", () => {
    for (const v of [undefined, "", "  ", "not a url"]) {
      expect(resolveMetadataBase(v).origin).toBe("https://gloss.li");
    }
  });
});
