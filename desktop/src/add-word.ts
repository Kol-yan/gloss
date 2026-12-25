// "Add to dictionary" on the Mac card and in the suggestion window. Rust saves
// the word and the text check drops the fix, which closes the card by itself.
// Only a word that could not be saved says so here.
import { renderStatusLine, statusLineFor } from "../../src/shared/suggestions/ui/status-line";
import type { Send } from "./card-view";

export async function addWord(host: Element, word: string, send: Send, fit: () => void = () => undefined): Promise<void> {
  for (const old of [...host.children]) if (old.getAttribute("data-add-word") !== null) old.remove();
  try {
    await send("add_dictionary_word", { word });
  } catch {
    const problem = statusLineFor({ kind: "not_saved", reason: "The word was not added to your dictionary." });
    if (!problem) return;
    const line = renderStatusLine(problem, { onAction: () => void addWord(host, word, send, fit) });
    line.setAttribute("data-add-word", "");
    line.setAttribute("class", `${line.getAttribute("class")} is-last-click`);
    host.append(line);
    fit();
  }
}
