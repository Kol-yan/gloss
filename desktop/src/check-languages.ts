import { CHECK_LANGUAGES, checkLanguageLabel, normalizeCheckLanguages, BASE_CHECK_LANGUAGE } from "../../src/shared/writing/check-languages";

const watchedDocuments = new WeakSet<Document>();
const focusEpochs = new WeakMap<Document, number>();

/** The chosen languages as chips and a list that adds one more. English stays. */
export function renderCheckLanguages(
  container: HTMLElement,
  languages: readonly string[],
  busy: boolean,
  onChange: (languages: string[]) => void | Promise<void>,
): void {
  const chosen = normalizeCheckLanguages(languages);
  const doc = container.ownerDocument;
  if (!focusEpochs.has(doc)) focusEpochs.set(doc, 0);
  if (!watchedDocuments.has(doc)) {
    watchedDocuments.add(doc);
    doc.addEventListener("focusin", () => focusEpochs.set(doc, (focusEpochs.get(doc) ?? 0) + 1));
  }
  const change = async (next: string[], source: HTMLElement) => {
    const sourceOwnedFocus = doc.activeElement === source;
    let pending: void | Promise<void>;
    try { pending = onChange(next); } catch { pending = undefined; }
    // The owner redraws the row while the save is pending. Only restore if no
    // other control claimed focus after that replacement.
    const revisionAfterReplacement = focusEpochs.get(doc) ?? 0;
    try { await pending; } catch { /* the owner shows the row-level failure */ }
    if (sourceOwnedFocus && (focusEpochs.get(doc) ?? 0) === revisionAfterReplacement) {
      container.querySelector<HTMLSelectElement>(".language-add")?.focus();
    }
  };
  const children: HTMLElement[] = chosen.map((code) => {
    const chip = document.createElement("span");
    chip.className = "language-chip";
    chip.textContent = checkLanguageLabel(code);
    if (code !== BASE_CHECK_LANGUAGE) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "language-remove";
      remove.textContent = "\u00d7";
      remove.disabled = busy;
      remove.setAttribute("aria-label", `Remove ${checkLanguageLabel(code)}`);
      remove.addEventListener("click", () => void change(chosen.filter((other) => other !== code), remove));
      chip.append(remove);
    }
    return chip;
  });
  const rest = CHECK_LANGUAGES.filter(({ code }) => !chosen.includes(code));
  if (rest.length > 0) {
    const add = document.createElement("select");
    add.className = "language-add";
    add.disabled = busy;
    add.setAttribute("aria-label", "Add a language to check");
    for (const { code, label } of [{ code: "", label: "Add language" }, ...rest]) {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = label;
      add.append(option);
    }
    add.addEventListener("change", () => {
      if (add.value) void change([...chosen, add.value], add);
    });
    children.push(add);
  }
  container.replaceChildren(...children);
}
