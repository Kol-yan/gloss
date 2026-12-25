// What the round field badge shows, the same in the browser extension and
// the Mac app: a red ring with the number of mistakes, a teal ring with the
// round brand glyph when there is no mistake, with a small blue dot when a
// suggestion waits (a clearer sentence, a word to learn), and a
// grey ring with a running teal arc while text is being checked (with the
// count inside once there is one). The host owns the button, its position
// and its accessible name.

import { brandGlyph } from "./icons";

const SVG = "http://www.w3.org/2000/svg";

export type BadgeFace = {
  /** Open mistakes: the only red number. */
  mistakes: number;
  /** Other open suggestions. They never make the badge red. */
  hints?: number;
  checking: boolean;
  unavailable?: boolean;
  /** A problem lasts (a pause, a key, no connection): a small dot on the ring. */
  problem?: boolean;
};

/** The ring state as one class name, for hosts and tests. */
export function badgeFaceClass(face: BadgeFace): "is-unavailable" | "is-checking" | "is-count" | "is-calm" {
  if (face.unavailable) return "is-unavailable";
  if (face.checking) return "is-checking";
  return face.mistakes > 0 ? "is-count" : "is-calm";
}

function arc(): Element {
  const svg = globalThis.document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "gs-badge-arc");
  svg.setAttribute("viewBox", "0 0 28 28");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const circle = globalThis.document.createElementNS(SVG, "circle");
  for (const [key, value] of Object.entries({
    cx: "14", cy: "14", r: "13", fill: "none", stroke: "#0d7a72", "stroke-width": "2",
    "stroke-dasharray": "20 62", transform: "rotate(-60 14 14)",
  })) circle.setAttribute(key, value);
  svg.append(circle);
  return svg;
}

function cornerDot(name: string): Element {
  const dot = globalThis.document.createElement("i");
  dot.setAttribute("class", name);
  dot.setAttribute("aria-hidden", "true");
  return dot;
}

/** Draws the badge face into `widget`, keeping the host's own classes. */
export function renderBadgeFace(widget: Element, face: BadgeFace): void {
  const state = badgeFaceClass(face);
  const kept = (widget.getAttribute("class") ?? "").split(/\s+/u)
    .filter((name) => name && name !== "gs-badge" && !/^is-(?:count|calm|checking|unavailable)$/u.test(name));
  widget.setAttribute("class", [...kept, "gs-badge", state].join(" "));
  widget.setAttribute("data-state", state.slice(3));
  widget.setAttribute("data-problem", String(face.problem === true));
  // A running arc stays the same element: a new one would start its turn anew.
  const checking = face.checking && !face.unavailable;
  const running = checking
    ? Array.from(widget.children).find((child) => child.getAttribute("class") === "gs-badge-arc") : undefined;
  if (running) {
    for (const child of Array.from(widget.children)) if (child !== running) widget.removeChild(child);
  } else {
    widget.replaceChildren();
    if (checking) widget.append(arc());
  }
  if (face.problem === true) widget.append(cornerDot("gs-badge-problem"));
  // The number already says that there is something to open.
  const waiting = !face.unavailable && face.mistakes === 0 && (face.hints ?? 0) > 0;
  widget.setAttribute("data-hints", String(waiting));
  if (waiting) widget.append(cornerDot("gs-badge-hint"));
  if (face.mistakes > 0 && !face.unavailable) {
    const count = globalThis.document.createElement("span");
    count.setAttribute("class", "gs-badge-num");
    count.setAttribute("aria-hidden", "true");
    count.textContent = String(face.mistakes);
    widget.append(count);
    return;
  }
  const faint = face.checking || face.unavailable;
  widget.append(brandGlyph("gs-badge-mark", faint ? "#8a9aa0" : "#0d7a72"));
}
