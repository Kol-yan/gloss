// Field eligibility rules shared by the current registry and its unit tests.
(() => {
  const SECRET_HINT = /(pass|token|secret|api[-_ ]?key|otp|2fa|one[-_ ]?time|verification|cvv|cvc|card|iban|ssn|pin\b)/;
  const OPT_OUT = [["data-gloss", "off"], ["data-gramm", "false"], ["data-enable-grammarly", "false"]];

  function fieldKind(field) {
    if (!field || field.readOnly || field.disabled || field.inSeparateEditor === true) return null;
    const attr = (name) => (typeof field.attributes?.[name] === "string" ? field.attributes[name].trim().toLowerCase() : null);
    if (OPT_OUT.some(([name, value]) => attr(name) === value)) return null;
    const tag = typeof field.tag === "string" ? field.tag.toUpperCase() : "";
    const inputType = (field.type ?? "text").toLowerCase();
    const autocomplete = attr("autocomplete");
    if (autocomplete && autocomplete !== "on" && autocomplete !== "off") return null;
    if (["name", "id", "aria-label", "placeholder"].some((name) => SECRET_HINT.test(attr(name) ?? ""))) return null;
    if (tag === "INPUT" && attr("spellcheck") === "false") return null;
    if (tag === "TEXTAREA") return "textarea";
    if (tag === "INPUT") return inputType === "text" ? "input" : null;
    return field.isContentEditable ? "editable" : null;
  }

  globalThis.glossFieldPolicy = Object.freeze({ fieldKind });
})();
