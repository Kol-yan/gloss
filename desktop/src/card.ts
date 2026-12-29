// The Mac card-under-word window. Renders one suggestion with the shared
// card renderer from a JSON view model pushed by Rust ("card-view" event).
// Hovering into the window keeps it open, leaving or Esc closes it; the
// Rust side owns the Hover state machine.
import { byId, invoke, listen, payloadOf } from "./bridge";
import { renderMacCard, type CardViewModel } from "./card-view";
import type { ProofreadDetailsResponse } from "../../src/shared/contracts";
import { localDetailsText } from "../../src/shared/suggestions/local-details";
import { appendLocalSuggestionDetails } from "../../src/shared/suggestions/ui/suggestion-card";

// Styles come from the linked suggestion-ui.css: the app CSP (style-src
// 'self') forbids injected <style> tags.
const host = byId<HTMLElement>("card");
let viewKey: string | undefined;
let pendingFit: number | undefined;
let pendingDetails: { key: string; result: Promise<ProofreadDetailsResponse | null> } | undefined;

function clear(): void {
  cancelFit();
  viewKey = undefined;
  pendingDetails = undefined;
  host.replaceChildren();
  host.removeAttribute("class");
  host.removeAttribute("data-kind");
}

function cancelFit(): void {
  if (pendingFit !== undefined) cancelAnimationFrame(pendingFit);
  pendingFit = undefined;
}

function render(view: CardViewModel): void {
  const key = JSON.stringify(view);
  if (key === viewKey) return;
  viewKey = key;
  cancelFit();
  renderMacCard(host, view, invoke, fit);
  fit();
  const input = localDetailsText(view.suggestion);
  if (!input) {
    pendingDetails = undefined;
    return;
  }
  const detailKey = JSON.stringify([view.token, input]);
  if (pendingDetails?.key !== detailKey) {
    pendingDetails = { key: detailKey, result: invoke<ProofreadDetailsResponse | null>("card_proofread_details", input)
      .catch(() => null) };
  }
  const request = pendingDetails;
  void request.result.then((answer) => {
    if (!answer || viewKey !== key || pendingDetails !== request) return;
    appendLocalSuggestionDetails(host, answer);
    fit();
  });
}

// Resize on the current side of the word, after this view is laid out.
function fit(): void {
  cancelFit();
  pendingFit = requestAnimationFrame(() => {
    pendingFit = undefined;
    const height = Math.ceil(host.getBoundingClientRect().height);
    void invoke("card_fit", { height }).catch(() => undefined);
  });
}

// Window boundary signals request a native pointer sample.
document.documentElement.addEventListener("mouseenter", () => {
  void invoke("card_hover_enter").catch(() => undefined);
});

document.documentElement.addEventListener("mouseleave", () => {
  void invoke("card_hover_leave").catch(() => undefined);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    void invoke("card_escape").catch(() => undefined);
  }
});

void listen<CardViewModel | string>("card-view", (payload) => render(payloadOf(payload)));
void listen<null>("card-hide", clear);
