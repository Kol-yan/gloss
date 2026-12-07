// One stylesheet-independent icon set shared by the browser extension and the
// Mac app. The SVGs are built with DOM calls so they work inside a closed
// shadow root and in a Tauri webview alike, and so they never rely on inline
// HTML or a content security policy exception. Never a letter in a square:
// the brand mark is the round logo or the glyph.

import { BADGE_BRAND_MARK_PATH } from "./badge";

export type IconName =
  | "shield"
  | "sparkle"
  | "book"
  | "info"
  | "gear"
  | "close"
  | "chevronLeft"
  | "chevronRight"
  | "chevronUpDown"
  | "speaker"
  | "checkCircle"
  | "check"
  | "eyeOff"
  | "spinner"
  | "ring";

type IconChild = {
  tag: "path" | "circle";
  attrs: Record<string, string>;
};

// Shapes copied verbatim from the common-card mockup symbol set. The spinner
// keeps its dash array and rotation so the host animation can spin it.
const ICON_SHAPES: Record<IconName, readonly IconChild[]> = {
  shield: [
    {
      tag: "path",
      attrs: {
        d: "M12 3 L19 6 V11 C19 15.5 16 19 12 21 C8 19 5 15.5 5 11 V6 Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  sparkle: [
    {
      tag: "path",
      attrs: {
        d: "M12 2 L14 10 L22 12 L14 14 L12 22 L10 14 L2 12 L10 10 Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  book: [
    {
      tag: "path",
      attrs: {
        d: "M12 6 C10 4.5 7 4 4 4 V17 C7 17 10 17.5 12 19 C14 17.5 17 17 20 17 V4 C17 4 14 4.5 12 6 Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M12 6 V19",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
      },
    },
  ],
  info: [
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "9",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M12 11 V16",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
      },
    },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "8",
        r: "1",
        fill: "currentColor",
      },
    },
  ],
  gear: [
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  close: [
    {
      tag: "path",
      attrs: {
        d: "M6 6 L18 18 M18 6 L6 18",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
      },
    },
  ],
  chevronLeft: [
    {
      tag: "path",
      attrs: {
        d: "M15 6 L9 12 L15 18",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  chevronRight: [
    {
      tag: "path",
      attrs: {
        d: "M9 6 L15 12 L9 18",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  chevronUpDown: [
    {
      tag: "path",
      attrs: {
        d: "M8 9 L12 5 L16 9 M8 15 L12 19 L16 15",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  speaker: [
    {
      tag: "path",
      attrs: {
        d: "M4 9 V15 H8 L13 19 V5 L8 9 Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M16.5 8 A5 5 0 0 1 16.5 16",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
      },
    },
  ],
  checkCircle: [
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "10",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M7 12 L10.5 15.5 L17 9",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  check: [
    {
      tag: "path",
      attrs: {
        d: "M5 12 L9.5 16.5 L19 7",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.9",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],
  eyeOff: [
    {
      tag: "path",
      attrs: {
        d: "M2 12 C4 8 7.5 6 12 6 C16.5 6 20 8 22 12 C20 16 16.5 18 12 18 C7.5 18 4 16 2 12 Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "2.6",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M3 3 L21 21",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
      },
    },
  ],
  spinner: [
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "9",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2.2",
        "stroke-linecap": "round",
        "stroke-dasharray": "15 42",
        transform: "rotate(-60 12 12)",
      },
    },
  ],
  // A light track with a turning arc: a sentence or a text being checked.
  ring: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9.6", fill: "none", stroke: "#dfe3e4", "stroke-width": "4" } },
    {
      tag: "circle",
      attrs: {
        cx: "12", cy: "12", r: "9.6", fill: "none", stroke: "currentColor", "stroke-width": "4",
        "stroke-dasharray": "15 45.4", transform: "rotate(-90 12 12)",
      },
    },
  ],
};

const SVG_NS = "http://www.w3.org/2000/svg";

/** Builds one UI icon as an SVG element with the given class. */
export function uiIcon(name: IconName, className = "gs-ic"): Element {
  const svg = globalThis.document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", name === "spinner" ? `${className} gs-spin` : className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const child of ICON_SHAPES[name]) {
    const node = globalThis.document.createElementNS(SVG_NS, child.tag);
    for (const [attr, value] of Object.entries(child.attrs)) {
      node.setAttribute(attr, value);
    }
    svg.append(node);
  }
  return svg;
}

/** The round gloss logo: teal disc with the brand mark centred inside. */
export function brandLogo(className = "gs-logo"): Element {
  const svg = globalThis.document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const disc = globalThis.document.createElementNS(SVG_NS, "circle");
  disc.setAttribute("cx", "16");
  disc.setAttribute("cy", "16");
  disc.setAttribute("r", "16");
  disc.setAttribute("fill", "#0d7a72");
  const mark = globalThis.document.createElementNS(SVG_NS, "path");
  mark.setAttribute("d", BADGE_BRAND_MARK_PATH);
  mark.setAttribute("fill", "#fffdf9");
  mark.setAttribute("transform", "translate(8.6, 4.8) scale(0.27)");
  svg.append(disc);
  svg.append(mark);
  return svg;
}

/** The brand glyph alone, filled with the given colour. */
export function brandGlyph(className = "gs-badge-mark", fill = "#0d7a72"): Element {
  const svg = globalThis.document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 60.5441 87.04");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const mark = globalThis.document.createElementNS(SVG_NS, "path");
  mark.setAttribute("d", BADGE_BRAND_MARK_PATH);
  mark.setAttribute("fill", fill);
  svg.append(mark);
  return svg;
}
