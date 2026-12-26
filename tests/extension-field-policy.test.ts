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

  const textarea = (over: Record<string, unknown>) => policy.fieldKind({ tag: "TEXTAREA", attributes: {}, ...over });

  it("leaves boxes alone that are not for sentences", () => {
    const input = (attributes: Record<string, unknown>, over = {}) => policy.fieldKind({ tag: "INPUT", type: "text", attributes, ...over });
    for (const attributes of [{ role: "searchbox" }, { enterkeyhint: "search" }, { inputmode: "numeric" }, { inputmode: "url" }, { name: "q" }]) {
      expect(input(attributes), JSON.stringify(attributes)).toBeNull();
    }
    expect(textarea({ attributes: { name: "q" } })).toBeNull();
    // A comment field that offers names while typing, and an ordinary name.
    expect(textarea({ attributes: { role: "combobox", name: "comment" } })).toBe("textarea");
    expect(input({ name: "question", inputmode: "text" })).toBe("input");
  });

  it("refuses secrets named in the field itself", () => {
    for (const name of ["seed", "seed_phrase", "seedPhrase", "mnemonic", "wallet-mnemonic", "recoveryPhrase", "recovery_code",
      "private_key", "privateKey", "private-key", "pass", "user_pass", "userPass", "wifipass", "pass1", "passwd", "password", "passphrase",
      "accesstoken", "client_secret", "apiKey", "ssh_key[key]", "pin_code", "cardnumber"]) {
      expect(textarea({ attributes: { name } }), name).toBeNull();
    }
    expect(textarea({ attributes: { placeholder: "Begins with 'ssh-rsa' or 'ssh-ed25519'" } })).toBeNull();
    expect(textarea({ attributes: { "aria-label": "Enter your 12-word recovery phrase" } })).toBeNull();
  });

  it("refuses secrets named only by a label", () => {
    for (const label of ["Password", "Seed phrase", "Secret recovery phrase", "Mnemonic", "Private key:", "Your API key",
      "Personal access token", "PIN", "Card number", "One-time code", "Recovery codes"]) {
      expect(textarea({ labels: ["", label] }), label).toBeNull();
    }
  });

  it("keeps ordinary writing that only looks like a secret", () => {
    for (const name of ["passage", "reading_passage", "passagetext", "passenger_note", "bypass", "compass_story"]) {
      expect(textarea({ attributes: { name } }), name).toBe("textarea");
    }
    for (const label of ["Passage", "Reading passage", "Passion project", "Carbon footprint", "Card description", "Postcard text", "Your opinion", "Message"]) {
      expect(textarea({ labels: [label] }), label).toBe("textarea");
    }
  });
});
