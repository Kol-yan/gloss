import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_KEY, APPEARANCE_SCRIPT, applyAppearance } from "@/features/appearance/theme";
import { SUGGESTION_UI_CSS } from "@/shared/suggestions/ui/styles";

const read = (file: string) => readFileSync(file, "utf8");
const tokens = JSON.parse(read("brand/tokens.json")) as Record<string, Record<string, string>>;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("the suggestion card, window and badge in the dark look", () => {
  it("follow the system unless the person chose Light, and follow a chosen Dark", () => {
    for (const css of [SUGGESTION_UI_CSS, read("desktop/src/suggestion-ui.css")]) {
      expect(css).toContain(':root:not([data-theme="light"])');
      expect(css).toContain(':host([data-theme="dark"]), :root[data-theme="dark"]');
      expect(css.split(`--gs-surface: ${tokens.suggestionDark.surface}`)).toHaveLength(3);
    }
  });

  it.each(["suggestion", "suggestionDark"])("are readable: %s", (name) => {
    const t = tokens[name];
    for (const [text, surface, least] of [
      ["ink", "surface", 4.5], ["muted", "surface", 4.5], ["accent", "surface", 4.5], ["ins", "fixBg", 4.5], ["del", "fixBg", 4.5],
      ["ins", "diffIns", 4.5], ["del", "diffDel", 4.5], ["ins", "fixBgHover", 4.5], ["onAccent", "accent", 4.5], ["onAccent", "accentHover", 4.5],
      ["warn", "warnBg", 4.5], ["onHint", "hint", 4.5], ["muted", "soft", 4.5], ["err", "badge", 4.5], ["brand", "badge", 3],
      ["kindCheck", "surface", 4.5], ["kindAi", "surface", 4.5], ["kindLearn", "surface", 4.5],
    ] as const) expect(contrast(t[text], t[surface]), `${text} on ${surface}`).toBeGreaterThanOrEqual(least);
  });

  it("leave no fixed light colour in the rules", () => {
    const rules = SUGGESTION_UI_CSS.split("\n").filter((line) => !/^\s*--/.test(line) && !line.startsWith(".st-") && !line.includes("stroke="));
    const fixed = rules.join("\n").replace(/var\([^()]*\)/gu, "").match(/#[0-9a-f]{3,8}\b/giu) ?? [];
    expect(fixed).toEqual(["#b7791f"]);
  });

  it("keep the underlines, which lie on the text of the page or the app", () => {
    for (const key of ["underlineCheck", "underlineAi", "underlineLearn"]) expect(tokens.suggestionDark[key]).toBe(tokens.suggestion[key]);
  });
});

describe("Practice and the editor follow the Mac app", () => {
  it("sets the look and remembers it for the next page", () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) } });
    const root = { dataset: {} as Record<string, string> };
    applyAppearance("dark", root as never);
    expect([root.dataset.theme, saved.get(APPEARANCE_KEY)]).toEqual(["dark", "dark"]);
    const next = { dataset: {} as Record<string, string> };
    runInNewContext(APPEARANCE_SCRIPT, { localStorage: { getItem: (key: string) => saved.get(key) ?? null }, document: { documentElement: next } });
    expect(next.dataset.theme).toBe("dark");
    applyAppearance("system", root as never);
    expect([root.dataset.theme, saved.size]).toEqual([undefined, 0]);
  });

  it.each(["src/app/globals.css", "extension/popup.css", "extension/options.css"])("a chosen look beats the system: %s", (file) => {
    const css = read(file);
    expect(css).toContain(':root:not([data-theme="light"])');
    expect(css).toContain(':root[data-theme="dark"] {');
    // No dark rule is left that ignores the choice.
    for (const block of css.split("@media (prefers-color-scheme: dark)").slice(1)) {
      expect(block.trimStart().slice(1).trimStart().startsWith(':root:not([data-theme="light"])')).toBe(true);
    }
  });
});

describe("the Mac app", () => {
  it("offers System, Light and Dark and applies the choice before the first window", () => {
    const html = read("desktop/settings.html");
    expect([...html.matchAll(/name="appearance" value="(\w+)"/g)].map((match) => match[1])).toEqual(["system", "light", "dark"]);
    const lib = read("desktop/src-tauri/src/lib.rs");
    expect(lib.indexOf("handle.set_theme(")).toBeGreaterThan(0);
    expect(lib.indexOf("handle.set_theme(")).toBeLessThan(lib.indexOf("tray::build(&handle)"));
    expect(lib).toContain("commands::send_appearance(&app)");
    expect(JSON.parse(read("desktop/src-tauri/capabilities/settings.json")).permissions).toContain("allow-set-appearance");
  });
});
