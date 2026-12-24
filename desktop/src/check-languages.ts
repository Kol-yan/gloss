import { CHECK_LANGUAGES, checkLanguageLabel, normalizeCheckLanguages, BASE_CHECK_LANGUAGE } from "../../src/shared/writing/check-languages";

/** The chosen languages as chips and a list that adds one more. English stays. */
export function renderCheckLanguages(
  container: HTMLElement,
  languages: readonly string[],
  busy: boolean,
  onChange: (languages: string[]) => void,
): void {
  const chosen = normalizeCheckLanguages(languages);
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
      remove.addEventListener("click", () => onChange(chosen.filter((other) => other !== code)));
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
      if (add.value) onChange([...chosen, add.value]);
    });
    children.push(add);
  }
  container.replaceChildren(...children);
}
