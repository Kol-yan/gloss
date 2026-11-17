import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

type Policy = { fieldKind(field: unknown): string | null };
const context: Record<string, unknown> = {};
runInNewContext(readFileSync("extension/content/field-policy.js", "utf8"), context);
const policy = context.glossFieldPolicy as Policy;

describe("writing field eligibility", () => {
  it("accepts prose fields and multiline surfaces with browser spelling disabled", () => {
    const field = (over: Record<string, unknown>) => ({ tag: "INPUT", type: "text", attributes: {}, ...over });
    expect(policy.fieldKind(field({ tag: "TEXTAREA" }))).toBe("textarea");
    expect(policy.fieldKind(field({}))).toBe("input");
    expect(policy.fieldKind(field({ tag: "DIV", isContentEditable: true }))).toBe("editable");
    expect(policy.fieldKind(field({ tag: "TEXTAREA", attributes: { spellcheck: "false", autocomplete: "off" } }))).toBe("textarea");
  });

  it("leaves credentials, structured inputs, opted-out fields, and separate editors alone", () => {
    const field = (over: Record<string, unknown>) => ({ tag: "INPUT", type: "text", attributes: {}, ...over });
    for (const over of [
      { type: "password" }, { type: "email" }, { type: "search" }, { type: "url" },
      { readOnly: true }, { disabled: true }, { attributes: { autocomplete: "cc-number" } },
      { attributes: { autocomplete: "username" } }, { attributes: { "data-gloss": "off" } },
      { attributes: { "data-gramm": "false" } }, { attributes: { "data-enable-grammarly": "false" } },
      { tag: "DIV" }, { tag: "SELECT" }, { tag: "TEXTAREA", inSeparateEditor: true },
      { tag: "DIV", isContentEditable: true, inSeparateEditor: true },
    ]) expect(policy.fieldKind(field(over)), JSON.stringify(over)).toBeNull();
    expect(policy.fieldKind(null)).toBeNull();
  });
});
