// Field eligibility rules shared by the current registry and its unit tests.
(() => {
  if (globalThis.glossFieldPolicy) return;
  // A label is a few words; a longer one is a page of instructions.
  const MAX_LABEL_LENGTH = 200;
  // In names, ids and hints the word may be glued to others ("accesstoken").
  const SECRET_NAME = /\b(?!(?:com|by|sur|tres|over|under)pass\b)[a-z]*pass(?![a-z])|passw|passcode|passphrase|passkey|passport|pwd|token|secret|(?:api|private|ssh|gpg|pgp) ?key|ssh (?:rsa|ed25519)|mnemonic|\bseeds?\b|seed ?(?:phrase|word)|recovery|otp|2fa|one ?time|verification|cvv|cvc|card|iban|ssn|pin\b/;
  // A label is prose people read, so only whole words count in it: "Carbon
  // footprint" is not an OTP and "Card description" is not a bank card.
  const SECRET_LABEL = /\b(?:pass|passwords?|passcodes?|passphrases?|passkeys?|passport|tokens?|secrets?|(?:api|private|ssh|gpg|pgp) ?keys?|mnemonic|seeds?|recovery|otp|2fa|one ?time|verification|cvv|cvc|(?:credit|debit|bank|payment) card|card (?:number|no|details|security|verification)|cardholder|iban|ssn|social security|pin)\b/;
  const OPT_OUT = [["data-gloss", "off"], ["data-gramm", "false"], ["data-enable-grammarly", "false"]];

  // A box for a search, a number, an address or a phone is not for sentences.
  // The type often says "text"; these attributes tell the truth. "combobox" is
  // no such sign: comment fields that offer names have that role too.
  const NOT_PROSE_KEYBOARD = new Set(["search", "numeric", "decimal", "tel", "url", "email"]);

  function holdsNoProse(attr, tag) {
    return attr("role") === "searchbox" || attr("enterkeyhint") === "search" || NOT_PROSE_KEYBOARD.has(attr("inputmode"))
      || (tag !== "DIV" && /^(?:q|query|search)$/.test(attr("name") ?? ""));
  }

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
    if (holdsSecret(field) || holdsNoProse(attr, tag)) return null;
    if (tag === "INPUT" && attr("spellcheck") === "false") return null;
    if (tag === "TEXTAREA") return "textarea";
    if (tag === "INPUT") return inputType === "text" ? "input" : null;
    return field.isContentEditable ? "editable" : null;
  }

  function attributesFor(element) {
    const attributes = {};
    for (const name of ["spellcheck", "autocomplete", "data-gloss", "data-gramm", "data-enable-grammarly", "name", "id", "aria-label", "placeholder",
      "role", "inputmode", "enterkeyhint"]) {
      const value = element.getAttribute(name);
      if (value !== null) attributes[name] = value;
    }
    if (element.closest('[role="search"], search')) attributes.role = "searchbox";
    if (element.closest('[data-gloss="off"]')) attributes["data-gloss"] = "off";
    return attributes;
  }

  // The text of one label without the text of the fields inside it: a label
  // often wraps its own field, whose value is never read for this.
  function labelText(node) {
    let text = "";
    const visit = (parent) => {
      for (const child of parent.childNodes) {
        if (text.length >= MAX_LABEL_LENGTH) return;
        if (child.nodeType === 3) text += child.data;
        else if (child.nodeType === 1 && !child.isContentEditable
          && !child.matches("input, textarea, select, script, style")) {
          text += " ";
          visit(child);
          text += " ";
        }
      }
    };
    if (node && !node.isContentEditable) visit(node);
    return text.slice(0, MAX_LABEL_LENGTH);
  }

  // Everything that names the field: <label for>, a wrapping <label> and the
  // elements of aria-labelledby.
  function labelsFor(element) {
    const named = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
      .map((id) => element.getRootNode?.().getElementById?.(id));
    return [...(element.labels ?? []), ...named].filter(Boolean).map(labelText);
  }

  function fieldKindForElement(element) {
    return fieldKind({
      tag: element.tagName,
      type: element.getAttribute("type") ?? "text",
      readOnly: element.readOnly === true,
      disabled: element.disabled === true,
      isContentEditable: element.isContentEditable,
      attributes: attributesFor(element),
      labels: labelsFor(element),
    });
  }

  globalThis.glossFieldPolicy = Object.freeze({ fieldKind, fieldKindForElement });
})();
