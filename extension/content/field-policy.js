// Field eligibility rules shared by the current registry and its unit tests.
(() => {
  // In names, ids and hints the word may be glued to others ("accesstoken").
  const SECRET_NAME = /\b(?!(?:com|by|sur|tres|over|under)pass\b)[a-z]*pass(?![a-z])|passw|passcode|passphrase|passkey|passport|pwd|token|secret|(?:api|private|ssh|gpg|pgp) ?key|ssh (?:rsa|ed25519)|mnemonic|\bseeds?\b|seed ?(?:phrase|word)|recovery|otp|2fa|one ?time|verification|cvv|cvc|card|iban|ssn|pin\b/;
  // A label is prose people read, so only whole words count in it: "Carbon
  // footprint" is not an OTP and "Card description" is not a bank card.
  const SECRET_LABEL = /\b(?:pass|passwords?|passcodes?|passphrases?|passkeys?|passport|tokens?|secrets?|(?:api|private|ssh|gpg|pgp) ?keys?|mnemonic|seeds?|recovery|otp|2fa|one ?time|verification|cvv|cvc|(?:credit|debit|bank|payment) card|card (?:number|no|details|security|verification)|cardholder|iban|ssn|social security|pin)\b/;
  const OPT_OUT = [["data-gloss", "off"], ["data-gramm", "false"], ["data-enable-grammarly", "false"]];

  // "recoveryPhrase", "recovery_phrase" and "Recovery  phrase" read the same.
  function words(value) {
    return typeof value === "string"
      ? value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
      : "";
  }

  function holdsSecret(field) {
    return ["name", "id", "aria-label", "placeholder"].some((name) => SECRET_NAME.test(words(field.attributes?.[name])))
      || (Array.isArray(field.labels) && field.labels.some((label) => SECRET_LABEL.test(words(label))));
  }

  function fieldKind(field) {
    if (!field || field.readOnly || field.disabled || field.inSeparateEditor === true) return null;
    const attr = (name) => (typeof field.attributes?.[name] === "string" ? field.attributes[name].trim().toLowerCase() : null);
    if (OPT_OUT.some(([name, value]) => attr(name) === value)) return null;
    const tag = typeof field.tag === "string" ? field.tag.toUpperCase() : "";
    const inputType = (field.type ?? "text").toLowerCase();
    const autocomplete = attr("autocomplete");
    if (autocomplete && autocomplete !== "on" && autocomplete !== "off") return null;
    if (holdsSecret(field)) return null;
    if (tag === "INPUT" && attr("spellcheck") === "false") return null;
    if (tag === "TEXTAREA") return "textarea";
    if (tag === "INPUT") return inputType === "text" ? "input" : null;
    return field.isContentEditable ? "editable" : null;
  }

  globalThis.glossFieldPolicy = Object.freeze({ fieldKind });
})();
