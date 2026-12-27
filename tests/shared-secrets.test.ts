// The detector of keys and card numbers. Every secret here is invented and put
// together from parts, so no line of this file looks like a real one.
import { describe, expect, it } from "vitest";
import { findSecrets, hasSecret, keepsSecretsFromRevision, sentencesWithSecrets, withoutSecrets, withSecretFilter } from "@/shared/writing/secrets";
import { checkLanguagesFromRevision, withCheckLanguages } from "@/shared/writing/check-languages";
import { splitSentences } from "@/shared/writing/text";

const fill = (length: number, alphabet = "aB3dE5gH7jK9") => alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const pem = (kind: string, edge: string) => ["-".repeat(5), edge, ` ${kind}PRIVATE `, "KEY", "-".repeat(5)].join("");

const KEYS: Record<string, string> = {
  "OpenAI project": ["sk", "proj", fill(40)].join("-"),
  "OpenAI service": ["sk", "svcacct", fill(40)].join("-"),
  "OpenAI older": ["sk", fill(48)].join("-"),
  "sk-ant-": ["sk", "ant", "api03", fill(60)].join("-"),
  OpenRouter: ["sk", "or", "v1", fill(64, "0a1b2c3d")].join("-"),
  Groq: ["gsk", fill(52)].join("_"),
  "GitHub classic": ["ghp", fill(36)].join("_"),
  "GitHub fine-grained": ["github", "pat", fill(22), fill(59)].join("_"),
  "AWS access key": ["AK", "IA", fill(16, "ABCDEFGH234567")].join(""),
  "Google API": ["AI", "za", fill(35)].join(""),
  "Google token": ["ya29", fill(60)].join("."),
  "Slack bot": ["xoxb", "123456789012", fill(24)].join("-"),
  "Slack address": ["https://hooks.slack", "com/services/T0AB12CD3/B0AB12CD3", ].join(".") + `/${fill(24)}`,
  "Stripe live": ["sk", "live", fill(24)].join("_"),
  "Stripe restricted": ["rk", "test", fill(24)].join("_"),
  JWT: [`eyJ${fill(20)}`, `eyJ${fill(40)}`, fill(43)].join("."),
  "login in a link": ["postgres://admin", "hunter22@db.example.com/app"].join(":"),
  "PEM block": `${pem("RSA ", "BEGIN")}\n${fill(64)}\n${fill(64)}\n${pem("RSA ", "END")}`,
};
const CARDS: Record<string, string> = {
  "Visa in groups": ["4111", "1111", "1111", "1111"].join(" "),
  "Visa with dashes": ["4111", "1111", "1111", "1111"].join("-"),
  "Visa in one piece": "4111".concat("1111".repeat(3)),
  "Visa with no-break spaces": ["4111", "1111", "1111", "1111"].join("\u00a0"),
  Mastercard: ["5555", "5555", "5555", "4444"].join(" "),
  "Mastercard 2 series": ["2223", "0031", "2200", "3222"].join(" "),
  "American Express": ["3782", "822463", "10005"].join(" "),
  "Diners Club": ["3056", "930902", "5904"].join(" "),
  Discover: ["6011", "1111", "1111", "1117"].join(" "),
  JCB: ["3530", "1113", "3330", "0000"].join(" "),
  Mir: ["2200", "0000", "0000", "0004"].join(" "),
  UnionPay: ["6200", "0000", "0000", "0005"].join(" "),
};

const ORDINARY = [
  "I forgot my password again, can you reset it?",
  "My password is on the yellow note next to the screen.",
  "The secret key to good coffee is fresh water.",
  "Order 1234567890123456 has been shipped.",
  "Your order 4000-1234-5678 arrives on Monday.",
  "Track it with 1Z999AA10123456784 or 9400 1000 0000 0000 0000 00.",
  "Call me at +1 (415) 555-0134 or +49 30 901820 1234.",
  "Call +44 7911 123456 between 9 and 5.",
  "We met on 2026-12-25 at 18:45, and again on 01.02.2027.",
  "Fixed in commit 9fceb02d0ae598e95dc970b74767f19372d61af8.",
  "The build id is 3f2504e0-4f89-11d3-9a0c-0305e82c3301.",
  "See https://example.com/docs/a1b2c3d4?page=2&sort=asc#top for details.",
  "Open http://localhost:3000/login or mailto:ann@example.com.",
  "Write to ann@example.com: she knows.",
  "Read https://example.com/@ann:notes and tell me.",
  "The book is ISBN 978-3-16-148410-0, barcode 4006381333931.",
  "IBAN DE89 3704 0044 0532 0130 00 belongs to the shop.",
  "Pi is 3.14159265358979323846 and the sum was 4111111111111111.25.",
  `Take the sk-learn course and the ri${["sk", "assessment-of-long-term-projects"].join("-")} seminar.`,
  "The timestamp 1766688000000 is in milliseconds.",
  "Years 2019 2020 2021 2022 2023 2024 were good.",
  "It starts with sk- and then a long string.",
  "The public key starts with -----BEGIN PUBLIC KEY----- in the file.",
  // Russian: "I forgot the password, call +7 912 345-67-89."
  "\u042f \u0437\u0430\u0431\u044b\u043b \u043f\u0430\u0440\u043e\u043b\u044c, \u043f\u043e\u0437\u0432\u043e\u043d\u0438 +7 912 345-67-89.",
  // Russian: "Order number 4580 1234 for 25 December."
  "\u041d\u043e\u043c\u0435\u0440 \u0437\u0430\u043a\u0430\u0437\u0430 4580 1234 \u043d\u0430 25 \u0434\u0435\u043a\u0430\u0431\u0440\u044f.",
];

describe("findSecrets", () => {
  it.each(Object.entries({ ...KEYS, ...CARDS }))("finds %s with its exact range", (_name, secret) => {
    const text = `Hello Ann, ${secret} is mine.`;
    const found = findSecrets(text);
    expect(found.length).toBeGreaterThan(0);
    const covered = text.slice(found[0]!.start, Math.max(...found.map(({ end }) => end)));
    expect(secret).toContain(covered);
    expect(hasSecret(`(${secret})`)).toBe(true);
    expect(hasSecret(`"${secret}".`)).toBe(true);
  });

  it.each(ORDINARY)("leaves ordinary writing alone: %s", (text) => {
    expect(findSecrets(text)).toEqual([]);
  });

  it("wants a card number to pass the check digit and to have a length its system uses", () => {
    expect(hasSecret(["4111", "1111", "1111", "1112"].join(" "))).toBe(false);
    expect(hasSecret(["4111", "1111", "1111", "11"].join(" "))).toBe(false);
  });

  it("finds a card next to other numbers", () => {
    expect(hasSecret(`Pay 25 ${CARDS["Visa in groups"]} 12 27`)).toBe(true);
  });

  it.each([
    ["a price after", "", " 19.99"], ["a price before", "19.99 ", ""], ["a date after", "", " 12.05.2026"],
    ["an expiry date before", "12/28 ", ""], ["a time after", "", " 3pm"], ["a code before", "v2 ", ""],
    ["both sides", "1,5 ", " 2,5"],
  ])("finds a card with %s and only the card", (_name, before, after) => {
    const card = CARDS["Visa in groups"]!;
    const text = `Pay ${before}${card}${after} now`;
    const start = text.indexOf(card);
    expect(findSecrets(text)).toEqual([{ start, end: start + card.length }]);
  });

  it("leaves digits that are part of a longer word, path or decimal number", () => {
    const digits = CARDS["Visa in one piece"]!;
    for (const text of [`x${digits}`, `${digits}x`, `/${digits}`, `1.${digits}`, `${digits}.5`]) expect(hasSecret(text), text).toBe(false);
  });

  it("holds every sentence a key block runs through, also without its last line", () => {
    const block = `${pem("", "BEGIN")}\n${fill(64)}\n${fill(64)}`;
    const closed = `She go home.\n${block}\n${pem("", "END")}\nHe like tea.`;
    const positions = splitSentences(closed);
    const held = sentencesWithSecrets(closed, positions);
    expect(positions.filter(({ start }) => !held.has(start)).map(({ text }) => text)).toEqual(["She go home.", "He like tea."]);
    const open = `She go home.\n${block}\nHe like tea.`;
    expect(withoutSecrets(open).trim()).toBe("She go home.");
    expect(withoutSecrets(open)).toHaveLength(open.length);
  });

  it("stays quick on a full request, also on text made to be slow", { timeout: 30_000 }, () => {
    const size = 6000;
    const texts = ["The meeting moved to 14:30 and room 2045. ", "1 ", "4111 ", "12-", "sk-", "eyJa.", "a://b:", "-----BEGIN ", "x:y@"]
      .map((part) => part.repeat(Math.ceil(size / part.length)).slice(0, size));
    for (const text of texts) {
      findSecrets(text);
      const started = performance.now();
      findSecrets(text);
      expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(1_000);
    }
  });
});

describe("the settings revision", () => {
  it("carries the switch next to the languages, and an unknown one means on", () => {
    const off = withSecretFilter(withCheckLanguages("abc", ["en", "fr"]), false);
    expect(keepsSecretsFromRevision(off)).toBe(false);
    expect(checkLanguagesFromRevision(off)).toEqual(["en", "fr"]);
    expect(keepsSecretsFromRevision(withSecretFilter("abc+fr", true))).toBe(true);
    for (const unknown of [null, undefined, "", "abc"]) expect(keepsSecretsFromRevision(unknown)).toBe(true);
    expect(withSecretFilter(withCheckLanguages("f".repeat(24), ["en", "fr", "de", "it", "pt", "ru", "es"]), false).length).toBeLessThanOrEqual(64);
  });
});
