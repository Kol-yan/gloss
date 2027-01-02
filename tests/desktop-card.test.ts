import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { payloadOf } from "../desktop/src/bridge";
import { NO_TEXT_LABEL, badgeDragDelta } from "@/shared/suggestions/ui/badge";

type TauriWindow = {
  label: string;
  url?: string;
  width?: number;
  height?: number;
  transparent?: boolean;
  focus?: boolean;
  focusable?: boolean;
  decorations?: boolean;
  alwaysOnTop?: boolean;
  acceptFirstMouse?: boolean;
};

function windows(): TauriWindow[] {
  const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8")) as {
    app: { windows: TauriWindow[] };
  };
  return config.app.windows;
}

it("shows only the round badge with a transparent background", () => {
  const badge = windows().find((window) => window.label === "badge");
  expect(badge).toBeDefined();
  expect(badge?.transparent).toBe(true);
  expect(badge?.width).toBeLessThanOrEqual(64);
  expect(badge?.height).toBeLessThanOrEqual(40);
});

it("hosts the card in its own small transparent window", () => {
  const card = windows().find((window) => window.label === "card");
  expect(card).toBeDefined();
  expect(card?.url).toBe("card.html");
  expect(card?.transparent).toBe(true);
  expect(card?.width).toBeLessThanOrEqual(340);
  expect(card?.focus).toBe(false);
  expect(card?.alwaysOnTop).toBe(true);
  expect(card?.acceptFirstMouse).toBe(true);
  // Every window page must be a build input, or the installed app has no
  // card.html and the card never opens.
  const vite = readFileSync("desktop/vite.config.js", "utf8");
  for (const window of windows()) {
    const name = window.url?.replace(/\.html$/, "");
    if (name) expect(vite.replaceAll(/"([^"]+)": page/g, "$1: page")).toContain(`${name}: page("${name}")`);
  }
});

it("renders the card page from the shared card renderer", () => {
  const html = readFileSync("desktop/card.html", "utf8");
  expect(html).toContain('id="card"');
  expect(html).toContain("/src/card.ts");
  const source = readFileSync("desktop/src/card.ts", "utf8");
  expect(source).toContain("renderMacCard");
  expect(source).toContain("card-view");
  expect(readFileSync("desktop/src/card-view.ts", "utf8")).toContain("renderSuggestionCard");
  expect(source).toContain("Escape");
  expect(source).toContain("mouseenter");
});

it("draws the unavailable hint inside the badge panel", () => {
  const source = readFileSync("desktop/src/badge.ts", "utf8");
  expect(source).toContain("badge-tip");
  expect(source).toContain("NO_TEXT_LABEL");
  expect(NO_TEXT_LABEL).toBe("No text available");
});

it("drags the badge to an anchor point and remembers it per app", () => {
  const source = readFileSync("desktop/src/badge.ts", "utf8");
  for (const command of ["badge_drag_begin", "badge_drag_release", "badge_drag_finish"]) expect(source).toContain(command);
  expect(readFileSync("desktop/src/badge-drag.ts", "utf8")).toContain("badgeDragDelta");
  const lib = readFileSync("desktop/src-tauri/src/lib.rs", "utf8");
  for (const command of ["commands::badge_drag_begin", "commands::badge_drag_release", "commands::badge_drag_finish"]) {
    expect(lib).toContain(command);
  }
  const rust = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
  expect(rust).toContain("badge_anchor::placed_dot");
  expect(readFileSync("desktop/src-tauri/src/settings.rs", "utf8")).toContain("badge_places");
});

it("computes the badge drag delta", () => {
  expect(badgeDragDelta({ x: 0, y: 0 }, { x: 2, y: 1 })).toBeNull();
  expect(badgeDragDelta({ x: 0, y: 0 }, { x: 10, y: -6 })).toEqual({ dx: 10, dy: -6 });
  expect(badgeDragDelta({ x: 0.2, y: 0.2 }, { x: 10.6, y: -5.6 })).toEqual({ dx: 10, dy: -6 });
});

it("reads card and compact view models sent as JSON text", () => {
  // Rust emits these view models as JSON strings; the pages must parse them.
  expect(payloadOf<{ token: number }>('{"token":4}')).toEqual({ token: 4 });
  expect(payloadOf({ token: 5 })).toEqual({ token: 5 });
  for (const page of ["desktop/src/card.ts", "desktop/src/panel.ts"]) {
    expect(readFileSync(page, "utf8")).toContain("payloadOf(payload)");
  }
});

it("draws the badge, card and panel windows on a transparent page", () => {
  const css = readFileSync("desktop/src/styles.css", "utf8");
  // The page root paints the paper colour everywhere else; these windows
  // paint only their own rounded surface.
  expect(css).toMatch(/html:has\(body\.badge\),\s*html:has\(body\.card\),\s*html:has\(body\.panel\)\s*\{\s*background: transparent !important;/);
  expect(readFileSync("desktop/card.html", "utf8")).toContain('<body class="card">');
  expect(readFileSync("desktop/badge.html", "utf8")).toContain('<body class="badge">');
  const panel = windows().find((window) => window.label === "panel");
  expect(panel?.transparent).toBe(true);
});

it("fits the card and compact windows to their content", () => {
  expect(readFileSync("desktop/src/card.ts", "utf8")).toContain('invoke("card_fit"');
  expect(readFileSync("desktop/src/panel.ts", "utf8")).toContain('invoke("compact_fit"');
  const lib = readFileSync("desktop/src-tauri/src/lib.rs", "utf8");
  for (const command of ["commands::card_fit", "commands::compact_fit", "commands::badge_tip"]) expect(lib).toContain(command);
});

it("the compact window copies the fix and previews the sentence through Rust commands", () => {
  const source = readFileSync("desktop/src/compact-window.ts", "utf8");
  expect(source).toContain('"card_copy_fix"');
  expect(source).toContain('"compact_preview"');
  expect(source).toContain("failedId");
});

it("renders the compact window from the compact-view event with the shared window", () => {
  const panel = readFileSync("desktop/src/panel.ts", "utf8");
  expect(panel).toContain('"compact-view"');
  expect(panel).toContain("createCompactWindow(");
  const source = readFileSync("desktop/src/compact-window.ts", "utf8");
  expect(source).toContain("renderSuggestionWindow(");
  expect(source).toContain('"card_accept"');
  expect(source).toContain('"card_dismiss"');
  expect(panel).not.toContain("DEBUG HOOK");
});

it("the Mac card and compact window draw the shared status line", () => {
  for (const file of ["desktop/src/card-view.ts", "desktop/src/compact-window.ts"]) {
    expect(readFileSync(file, "utf8")).toContain("appendWindowStatus(");
  }
  expect(readFileSync("desktop/src/status-view.ts", "utf8")).toContain("providerPauseTask");
  expect(readFileSync("desktop/src/window-status.ts", "utf8")).toContain('if (id === "retry") void send("status_retry")');
  expect(readFileSync("src/shared/suggestions/ui/status-line.ts", "utf8")).toContain('label: "Set a fallback"');
  expect(readFileSync("desktop/src/suggestion-ui.css", "utf8")).toContain(".st-line");
  expect(readFileSync("desktop/src/suggestion-ui.css", "utf8")).not.toContain(".sl-pause-notice");
});
