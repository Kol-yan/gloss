// Settings, Dictionary: the learner's own words, one list for this Mac and the
// browser. gloss on this Mac keeps it; this page only asks for changes.
import { cleanDictionaryWord } from "../../src/shared/writing/dictionary";
import { statusLineFor, statusRowHtml, type StatusLineModel } from "../../src/shared/suggestions/ui/status-line";
import type { DictionaryRequest, DictionaryResponse } from "../../src/shared/contracts";

export type DictionaryPageOptions = {
  form: HTMLFormElement;
  input: HTMLInputElement;
  list: HTMLElement;
  empty: HTMLElement;
  problem: HTMLElement;
  load: () => Promise<DictionaryResponse>;
  change: (change: DictionaryRequest) => Promise<DictionaryResponse>;
  /** The list changed: the text check on this Mac follows it at once. */
  onWords: (words: readonly string[]) => void;
};

export function createDictionaryPage(options: DictionaryPageOptions): { refresh(): Promise<void>; show(words: readonly string[]): void } {
  const { form, input, list, empty, problem } = options;
  let retry: (() => void) | null = null;

  function say(line: StatusLineModel | null, again: (() => void) | null = null): void {
    retry = again;
    problem.innerHTML = line ? statusRowHtml(line) : "";
    problem.toggleAttribute("hidden", line === null);
  }

  function show(words: readonly string[]): void {
    empty.toggleAttribute("hidden", words.length > 0);
    list.toggleAttribute("hidden", words.length === 0);
    list.replaceChildren(...words.map((word) => {
      const row = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = word;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "link-button";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${word}`);
      remove.addEventListener("click", () => {
        remove.disabled = true;
        void change({ remove: [word] }).then((saved) => {
          if (saved) input.focus();
          else remove.disabled = false;
        });
      });
      row.append(name, remove);
      return row;
    }));
  }

  async function change(request: DictionaryRequest): Promise<boolean> {
    say(null);
    try {
      const { words } = await options.change(request);
      show(words);
      options.onWords(words);
      return true;
    } catch {
      const line = statusLineFor({ kind: "not_saved", reason: "The dictionary did not change." });
      say(line, () => void submit(request));
      return false;
    }
  }

  async function submit(request: DictionaryRequest): Promise<void> {
    if (await change(request) && request.add) input.value = "";
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (input.value.trim() === "") return;
    const word = cleanDictionaryWord(input.value);
    if (!word) {
      say(statusLineFor({ kind: "not_one_word" }));
      return;
    }
    void submit({ add: [word] });
  });
  input.addEventListener("input", () => { if (!retry) say(null); });
  problem.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("[data-status-action]")) retry?.();
  });

  return {
    show,
    async refresh() {
      try {
        const { words } = await options.load();
        show(words);
        options.onWords(words);
      } catch {
        // Starting up is not an error: the list is read again when the app answers.
      }
    },
  };
}
