// The Mac card-under-word window. Renders one suggestion with the shared
// card renderer from a JSON view model pushed by Rust ("card-view" event).
// Hovering into the window keeps it open, leaving or Esc closes it; the
// Rust side owns the Hover state machine.
import { byId, invoke, listen, payloadOf } from "./bridge";
import { renderMacCard, type CardViewModel } from "./card-view";

// Styles come from the linked suggestion-ui.css: the app CSP (style-src
// 'self') forbids injected <style> tags.
const host = byId<HTMLElement>("card");

function clear(): void {
  host.replaceChildren();
  host.removeAttribute("class");
  host.removeAttribute("data-kind");
}

function render(view: CardViewModel): void {
  renderMacCard(host, view, invoke);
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
