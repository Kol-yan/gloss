// The "?" tooltips of the settings and first-run windows.
import { tipShift } from "./general-view";

export function installTips(): void {
  // Escape hides the "?" tooltip that is focused or hovered (WCAG 1.4.13);
  // leaving the mark, or leaving its focus, shows it again.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const tips = [...document.querySelectorAll<HTMLElement>(".q:hover .tb, .q:focus .tb")].filter((tip) => !tip.hidden);
    for (const tip of tips) tip.hidden = true;
    if (tips.length) event.preventDefault();
  });
  function showTipOf(target: EventTarget | null) {
    const tip = target instanceof Element ? target.closest(".q")?.querySelector<HTMLElement>(".tb") : null;
    if (tip) tip.hidden = false;
  }
  document.addEventListener("mouseleave", (event) => {
    // Hiding a tooltip under the pointer also counts as leaving it. While the
    // mark keeps the keyboard, Escape has the last word.
    const mark = event.target instanceof Element ? event.target.closest(".q") : null;
    if (mark && mark !== document.activeElement) showTipOf(mark);
  }, true);
  document.addEventListener("focusout", (event) => showTipOf(event.target));

  // A "?" near the window edge moves its text sideways so it stays readable.
  function fitTip(target: EventTarget | null) {
    const tip = target instanceof Element ? target.closest(".q")?.querySelector<HTMLElement>(".tb") : null;
    if (!tip) return;
    tip.style.removeProperty("--tip-shift");
    // The scrolling page cuts whatever reaches under the sidebar.
    const page = tip.closest(".content")?.getBoundingClientRect().left ?? 0;
    const shift = tipShift(tip.getBoundingClientRect(), window.innerWidth, 8, page);
    if (shift) tip.style.setProperty("--tip-shift", `${shift}px`);
  }
  document.addEventListener("mouseover", (event) => fitTip(event.target));
  document.addEventListener("focusin", (event) => fitTip(event.target));
}
