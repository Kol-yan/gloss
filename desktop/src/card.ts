// The Mac card-under-word window. Renders one suggestion with the shared
// card renderer from a JSON view model pushed by Rust ("card-view" event).
// Hovering into the window keeps it open, leaving or Esc closes it; the
// Rust side owns the Hover state machine.
import { byId, invoke, listen, payloadOf } from "./bridge";
import {
  renderCardLine,
  renderProviderPauseNotice,
  type CardHandlers,
  type CardSuggestion,
} from "../../src/shared/suggestions/ui/card";

// Styles come from the linked suggestions.css: the app CSP (style-src
// 'self') forbids injected <style> tags.
const host = byId<HTMLElement>("card");

type CardViewModel = {
  suggestion: CardSuggestion;
  token: number;
  providerPauseUntil?: number | null;
};

function clear(): void {
  host.replaceChildren();
}

function render(view: CardViewModel): void {
  clear();
  const notice = renderProviderPauseNotice(view.providerPauseUntil, () => {
    void invoke("open_settings_page", { page: "providers" }).catch(() => undefined);
  });
  if (notice) host.append(notice);
  const handlers: CardHandlers = {
    apply: (replacement?: string) => {
      void invoke("card_accept", { token: view.token, replacement: replacement ?? null });
    },
    dismiss: () => {
      void invoke("card_dismiss", { token: view.token });
    },
    seeMore: () => {
      void invoke("card_see_more", { token: view.token });
    },
    // Grammarly-style ready card: full diff as text, one deliberate Accept,
    // quiet text Dismiss and See more. While checking the row reads the
    // original sentence with a disabled Accept. No outlined pill on the card.
    explicitAccept: true,
    plainCheckingOriginal: true,
  };
  host.append(renderCardLine(view.suggestion, handlers));
  // The window grows or shrinks to the card; Rust keeps it under the word.
  requestAnimationFrame(() => {
    const height = Math.ceil(host.getBoundingClientRect().height);
    void invoke("card_fit", { height }).catch(() => undefined);
  });
}

host.addEventListener("mouseenter", () => {
  void invoke("card_hover_enter").catch(() => undefined);
});

host.addEventListener("mouseleave", () => {
  void invoke("card_hover_leave").catch(() => undefined);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    void invoke("card_escape").catch(() => undefined);
  }
});

void listen<CardViewModel | string>("card-view", (payload) => render(payloadOf(payload)));
void listen<null>("card-hide", clear);
