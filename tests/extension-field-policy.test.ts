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

  it("checks a field whose name or hint only contains a piece of a secret word", () => {
    for (const attributes of [
      { placeholder: "Write a postcard" }, { "aria-label": "Discard or keep?" }, { placeholder: "What is on the flashcard?" },
      { "aria-label": "Describe the cardboard box" }, { placeholder: "Notes for the secretary" }, { placeholder: "Give it a spin" },
      { name: "postcard" }, { id: "discard-reason" }, { name: "scorecard_notes" }, { name: "businessname" }, { id: "classnotes" },
      { name: "footprint_story" }, { id: "card-composer" }, { name: "cardDescription" }, { name: "hairpin" }, { id: "encompass" },
    ]) expect(textarea({ attributes }), JSON.stringify(attributes)).toBe("textarea");
  });

  it("still refuses real secrets, also in glued names", () => {
    for (const name of ["card", "creditcard", "credit_card", "card_no", "cardnumber", "cardNumber", "cardholder", "card-cvc", "cardexpiry", "cvv", "ccCvc",
      "card_name", "name_on_card", "card-details", "mycard", "card1", "stripe-card", "userpin", "pin", "otp", "otpcode", "totp", "sms_otp", "ssn", "user_ssn", "iban", "customerIban", "clientsecret", "secretkey", "csrftoken",
      "verificationcode", "one_time_code", "2fa", "giftcardcode", "seedphrase", "bankcard"]) {
      expect(textarea({ attributes: { name } }), name).toBeNull();
      expect(textarea({ attributes: { id: name } }), name).toBeNull();
    }
    for (const hint of ["Card number", "Credit card", "Name on card number", "CVC", "PIN", "Your secret key", "One-time code", "cardnumber", "IBAN", "API key"]) {
      expect(textarea({ attributes: { placeholder: hint } }), hint).toBeNull();
      expect(textarea({ attributes: { "aria-label": hint } }), hint).toBeNull();
    }
  });

  it("does not take a made-up autofill mark for a name, an address or a card", () => {
    for (const autocomplete of ["nope", "chrome-off", "false", "none", "disabled", "new-message", "off-please", "random-8231", ""]) {
      expect(textarea({ attributes: { autocomplete } }), autocomplete).toBe("textarea");
    }
    for (const autocomplete of ["name", "given-name", "street-address", "shipping street-address", "section-blue billing postal-code", "email", "home tel",
      "username", "username webauthn", "current-password", "new-password", "one-time-code", "cc-number", "cc-csc", "cc-made-up", "password", "creditcard", "otp", "bday"]) {
      expect(textarea({ attributes: { autocomplete } }), autocomplete).toBeNull();
    }
  });
});

describe("the reason a field is left alone", () => {
  const why = (over: Record<string, unknown>) => (policy as unknown as { refusal?(field: unknown): string | null })
    .refusal?.({ tag: "INPUT", type: "text", attributes: {}, ...over });
  it.each([
    ["secret", { type: "password" }], ["secret", { attributes: { autocomplete: "cc-number" } }], ["secret", { attributes: { autocomplete: "one-time-code" } }],
    ["secret", { tag: "TEXTAREA", labels: ["Recovery codes"] }], ["secret", { type: "password", attributes: { "data-gloss": "off" } }],
    ["personal", { type: "email" }], ["personal", { attributes: { autocomplete: "shipping street-address" } }],
    ["structured", { type: "number" }], ["structured", { attributes: { name: "q" } }], ["structured", { attributes: { role: "searchbox" } }],
    ["site", { tag: "TEXTAREA", attributes: { "data-gramm": "false" } }], ["site", { attributes: { spellcheck: "false" } }],
  ])("is %s for %j", (reason, over) => expect(why(over)).toBe(reason));

  it("is not given for a checked field, and for what is no field to write in", () => {
    for (const over of [{}, { tag: "TEXTAREA" }, { tag: "DIV", isContentEditable: true }, { tag: "BUTTON" }, { tag: "DIV", attributes: { id: "password" } },
      { type: "checkbox" }, { type: "submit" }, { type: "password", readOnly: true }, { type: "password", disabled: true }]) {
      expect(why(over), JSON.stringify(over)).toBeNull();
    }
  });
});
