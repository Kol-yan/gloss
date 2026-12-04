// The desktop list's collapsed rows show the original sentence without
// action controls. Selecting one opens the shared sentence renderer with
// Accept and Dismiss; the compact window uses that renderer directly.
import { sentenceOriginalText, shorten, type CardSuggestion } from "../../src/shared/suggestions/ui/card";

/** Collapsed rows read the saved original only, shortened so an expanded
 * diff never repeats the full excerpt verbatim. */
export function renderSentenceExcerpt(suggestion: CardSuggestion): HTMLElement {
  const line = document.createElement("div");
  line.className = "sl sl-excerpt";
  const text = document.createElement("p");
  text.className = "sl-text";
  // Collapsed rows read the original only, shortened so the expanded diff
  // below never repeats the full excerpt verbatim.
  const original = sentenceOriginalText(suggestion) || String(suggestion.original ?? "");
  text.textContent = shorten(original, 72);
  if ([...original].length > 72) text.setAttribute("title", original);
  line.append(text);
  if (suggestion.checking === true) {
    const pending = document.createElement("p");
    pending.className = "sl-checking";
    pending.setAttribute("role", "status");
    pending.textContent = "Checking…";
    line.append(pending);
  }
  return line;
}
