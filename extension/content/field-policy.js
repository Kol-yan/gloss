// Field eligibility rules shared by the current registry and its unit tests.
(() => {
  if (globalThis.glossFieldPolicy) return;
  // A label is a few words; a longer one is a page of instructions.
  const MAX_LABEL_LENGTH = 200;
  // Glued names such as "accesstoken" count, ordinary words that only contain
  // a piece of one do not: "postcard", "secretary", "businessname", "spin".
  const SECRET_NAME = new RegExp([
    /\b(?!(?:com|encom|by|sur|tres|over|under)pass\b)[a-z]*pass(?![a-z])|passw|passcode|passphrase|passkey|passport|pwd/,
    /tokens?(?![a-z])|secrets?(?![a-z])|(?:secret|token) ?(?:key|code|value|phrase|id|input|field)|(?:api|private|ssh|gpg|pgp) ?key|ssh (?:rsa|ed25519)/,
    /mnemonic|\bseeds?\b|seed ?(?:phrase|word)|recovery|otp(?![a-z])|\botp|2fa|one ?time|verification|cvv|cvc/,
    /(?:credit|debit|bank|payment) ?card|card ?(?:numbers?|num|no|holder|cv[cv]|csc|pin|codes?|exp(?:iry|iration|ires)?|security|verification)(?![a-z])|\bcard ?(?:name|owner|details?|info|data|input|field|element)(?![a-z])|\bon ?card\b|^(?:(?:your|my|new|add|cc|visa|stripe) ?)?cards?(?: ?\d+)?$/,
    /(?<!\b[ct]al)iban(?![a-z])|\biban|ssn(?![a-z])|\bssn|\bpin\b|(?:user|login|atm|sim|account|new|old|current|confirm|enter|your|my)pin\b/,
  ].map((part) => part.source).join("|"));
  // A label is prose people read, so only whole words count in it: "Carbon
  // footprint" is not an OTP and "Card description" is not a bank card.
  const SECRET_LABEL = /\b(?:pass|passwords?|passcodes?|passphrases?|passkeys?|passport|tokens?|secrets?|(?:api|private|ssh|gpg|pgp) ?keys?|mnemonic|seeds?|recovery|otp|2fa|one ?time|verification|cvv|cvc|(?:credit|debit|bank|payment) card|card (?:number|no|details|security|verification)|cardholder|iban|ssn|social security|pin)\b/;
  // The names a browser fills in by itself, from the HTML standard. Sites also
  // write made-up words there only to stop the browser from offering addresses;
  // those say nothing about the field.
  const AUTOFILL = new Set(("name honorific-prefix given-name additional-name family-name honorific-suffix nickname username "
    + "new-password current-password one-time-code organization-title organization street-address address-line1 address-line2 address-line3 "
    + "address-level4 address-level3 address-level2 address-level1 country country-name postal-code transaction-currency transaction-amount "
    + "language bday bday-day bday-month bday-year sex url photo tel tel-country-code tel-national tel-area-code tel-local tel-local-prefix "
    + "tel-local-suffix tel-extension email impp").split(" "));
  const SECRET_AUTOFILL = /^(?:cc-.*|new-password|current-password|one-time-code)$/;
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

  // What the browser would fill in here, if anything.
  function autofill(autocomplete) {
    const parts = (autocomplete ?? "").split(/\s+/);
    if (parts.some((part) => SECRET_AUTOFILL.test(part)) || SECRET_NAME.test(words(autocomplete))) return "secret";
    return parts.some((part) => AUTOFILL.has(part)) ? "personal" : null;
  }

  function holdsSecret(field) {
    return ["name", "id", "aria-label", "placeholder"].some((name) => SECRET_NAME.test(words(field.attributes?.[name])))
      || (Array.isArray(field.labels) && field.labels.some((label) => SECRET_LABEL.test(words(label))));
  }

  const INPUT_REFUSALS = {
    password: "secret", email: "personal", tel: "personal", url: "personal",
    search: "structured", number: "structured", date: "structured", time: "structured", "datetime-local": "structured", month: "structured", week: "structured",
  };

  // Why a field that a person can write in is left alone, for the toolbar
  // popup; null when it is checked or is no such field at all.
  function refusal(field) {
    if (!field || field.readOnly || field.disabled || field.inSeparateEditor === true) return null;
    const attr = (name) => (typeof field.attributes?.[name] === "string" ? field.attributes[name].trim().toLowerCase() : null);
    const tag = typeof field.tag === "string" ? field.tag.toUpperCase() : "";
    const type = tag === "INPUT" ? (field.type ?? "text").toLowerCase() : "text";
    if (tag === "INPUT" ? type !== "text" && !Object.hasOwn(INPUT_REFUSALS, type) : tag !== "TEXTAREA" && !field.isContentEditable) return null;
    const filled = autofill(attr("autocomplete"));
    if (type === "password" || filled === "secret" || holdsSecret(field)) return "secret";
    if (OPT_OUT.some(([name, value]) => attr(name) === value)) return "site";
    if (filled) return filled;
    if (type !== "text") return INPUT_REFUSALS[type];
    if (holdsNoProse(attr, tag)) return "structured";
    return tag === "INPUT" && attr("spellcheck") === "false" ? "site" : null;
  }

  function fieldKind(field) {
    if (!field || field.readOnly || field.disabled || field.inSeparateEditor === true || refusal(field)) return null;
    const tag = typeof field.tag === "string" ? field.tag.toUpperCase() : "";
    const inputType = (field.type ?? "text").toLowerCase();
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

  function describe(element) {
    return {
      tag: element.tagName,
      type: element.getAttribute("type") ?? "text",
      readOnly: element.readOnly === true,
      disabled: element.disabled === true,
      isContentEditable: element.isContentEditable,
      attributes: attributesFor(element),
      labels: labelsFor(element),
    };
  }

  const fieldKindForElement = (element) => fieldKind(describe(element));
  const refusalForElement = (element) => refusal(describe(element));

  globalThis.glossFieldPolicy = Object.freeze({ fieldKind, fieldKindForElement, refusal, refusalForElement });
})();
