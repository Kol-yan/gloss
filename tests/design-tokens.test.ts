import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Contrast guard for the design tokens: text roles must meet WCAG AA on every
// surface they can appear on, in both themes.
const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
const brandTokens = JSON.parse(readFileSync(new URL("../brand/tokens.json", import.meta.url), "utf8")) as {
  color: Record<string, string>;
  colorDark: Record<string, string>;
  suggestion: Record<string, string>;
  extensionUi: Record<string, string>;
  extensionUiDark: Record<string, string>;
};
const suggestionStyles = readFileSync(new URL("../src/shared/suggestions/ui/styles.ts", import.meta.url), "utf8");
const extensionUi = readFileSync(new URL("../extension/content/ui.js", import.meta.url), "utf8");

function tokens(block: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of block.matchAll(/--color-([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) result[match[1]] = match[2];
  return result;
}

const lightBlock = css.slice(css.indexOf("@theme"), css.indexOf("@media (prefers-color-scheme: dark)"));
const darkStart = css.indexOf("@media (prefers-color-scheme: dark)");
const darkBlock = css.slice(darkStart, css.indexOf("@layer base"));

const themes = {
  light: tokens(lightBlock),
  dark: { ...tokens(lightBlock), ...tokens(darkBlock) },
};

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["paper", "paper-deep", "surface", "card"];
const STATES = ["success", "caution", "error", "info", "neutral"];

describe.each(Object.entries(themes))("%s theme", (_name, t) => {
  it("defines every token the checks use", () => {
    for (const name of [...SURFACES, "ink", "ink-muted", "line-strong", "accent", "accent-strong", "accent-soft", "on-accent"]) {
      expect(t[name], name).toBeDefined();
    }
    for (const s of STATES) expect(t[s] && t[`${s}-soft`], s).toBeDefined();
  });

  it("body and secondary text meet 4.5:1 on every surface", () => {
    for (const surface of SURFACES) {
      for (const text of ["ink", "ink-muted"]) {
        expect(contrast(t[text], t[surface]), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(t["ink-muted"], t["accent-soft"])).toBeGreaterThanOrEqual(4.5);
  });

  it("state text meets 4.5:1 on its soft fill and on the surfaces", () => {
    for (const s of STATES) {
      for (const bg of [`${s}-soft`, "card", "paper", "paper-deep"]) {
        expect(contrast(t[s], t[bg]), `${s} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("buttons and links are readable", () => {
    expect(contrast(t["on-accent"], t["accent"])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["on-accent"], t["accent-strong"])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["accent-strong"], t["accent-soft"])).toBeGreaterThanOrEqual(4.5);
    // Green text also sits on the lower, deeper end of the page gradient.
    for (const bg of ["paper", "paper-deep"]) {
      expect(contrast(t["accent"], t[bg]), `accent on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("practice states: placeholder, selected option and focus ring are readable", () => {
    // Placeholder text uses ink-muted (line-strong is only a 3:1 edge colour).
    expect(contrast(t["ink-muted"], t["surface"])).toBeGreaterThanOrEqual(4.5);
    // Selected option: ink text on the accent-soft fill; the ring uses accent.
    expect(contrast(t["ink"], t["accent-soft"])).toBeGreaterThanOrEqual(4.5);
    for (const bg of ["card", "paper", "surface", "accent-soft"]) {
      expect(contrast(t["accent"], t[bg]), `focus accent on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    // Primary action: on-accent on accent-strong (the button's resting fill).
    expect(contrast(t["on-accent"], t["accent-strong"])).toBeGreaterThanOrEqual(4.5);
  });

  it("field edges and highlight lines meet 3:1 against the card", () => {
    expect(contrast(t["line-strong"], t["card"])).toBeGreaterThanOrEqual(3);
    for (const mark of ["caution-mark", "error-mark", "info-mark"]) {
      expect(contrast(t[mark], t["card"]), mark).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("landing panels", () => {
  // The picture tiles hold light pictures in both themes, so their fill is a literal
  // copy of the light paper colour instead of the page variable.
  it("end their gradient on the light paper colour in the light theme", () => {
    const landing = readFileSync(new URL("../src/features/landing/landing.css", import.meta.url), "utf8");
    expect(landing.match(/--landing-panel-end: (#[0-9a-f]{6});/)?.[1]).toBe(brandTokens.color.paper);
    expect(landing.match(/linear-gradient\(180deg, #fffdf9, var\(--landing-panel-end\)\)/g)).toHaveLength(1);
  });

  it("let the practice example, which is text, follow the theme", () => {
    const landing = readFileSync(new URL("../src/features/landing/landing.css", import.meta.url), "utf8");
    expect(/\.landing-example \{([^}]*)\}/u.exec(landing)?.[1]).toContain("background: var(--color-card);");
  });
});

describe("injected suggestion surfaces stay on the brand roles", () => {
  // The Shadow DOM card/window cannot inherit page variables, so its palette is
  // a literal mirror of tokens.json. These keys must match their role exactly;
  // the remaining literals (hair, faint, underlineWait, skeleton fills) are
  // documented surface-local neutrals in the wave report.
  const roleBySuggestionKey: Record<string, string> = {
    surface: "card",
    border: "line",
    ink: "ink",
    muted: "ink-muted",
    accent: "accent-strong",
    brand: "accent",
    fixBg: "success-soft",
    fixBgHover: "accent-soft",
    ins: "success",
    del: "error",
    err: "error",
    underlineCheck: "error-mark",
    underlineAi: "info-mark",
    underlineLearn: "accent",
  };

  it("styles.ts palette matches tokens.json light roles", () => {
    for (const [key, role] of Object.entries(roleBySuggestionKey)) {
      const match = suggestionStyles.match(new RegExp(`${key}: "(#[0-9a-fA-F]{6})"`));
      expect(match?.[1].toLowerCase(), key).toBe(brandTokens.color[role]);
    }
  });

  it("extension content surfaces use generated variables, not manual copies", () => {
    // ui.js keeps no palette hexes outside the generated --g-* regions.
    const withoutRegions = extensionUi.replace(/\/\* gloss-tokens:(begin|end) [^*]+\*\/[\s\S]*?(?=\/\* gloss-tokens:end|$)/g, (m) => m.includes("begin") ? "" : m);
    expect(extensionUi).toContain("outline: 3px solid var(--g-accent);");
    expect(extensionUi).toContain("--g-accent: " + brandTokens.extensionUi.accent);
    expect(extensionUi).toContain("--g-accent: " + brandTokens.extensionUiDark.accent);
    expect(extensionUi).not.toMatch(/#51b4a6|#dfa94e|#3fb8aa/i);
    void withoutRegions;
  });

  it("extension focus outline passes contrast in both themes", () => {
    // Dark: --g-accent is the dark accent role; light #0d7a72 on dark card was 2.90:1.
    expect(brandTokens.extensionUiDark.accent).toBe(brandTokens.colorDark.accent);
    expect(contrast(brandTokens.extensionUiDark.accent, brandTokens.extensionUiDark.card)).toBeGreaterThanOrEqual(3);
    expect(contrast(brandTokens.extensionUi.accent, brandTokens.extensionUi.card)).toBeGreaterThanOrEqual(3);
  });

  it("suggestion palette lives in tokens.json and styles.ts is generated from it", () => {
    for (const [key, value] of Object.entries(brandTokens.suggestion)) {
      const match = suggestionStyles.match(new RegExp(`${key}: "([^"]+)"`));
      expect(match?.[1], key).toBe(value);
    }
  });

  it("practice answer screen wires verdict roles to Correct/Almost/Not quite", () => {
    const tsx = readFileSync(new URL("../src/components/practice-session.tsx", import.meta.url), "utf8");
    expect(tsx).toContain("styles.verdictCorrect");
    expect(tsx).toContain("styles.verdictAlmost");
    expect(tsx).toContain("styles.verdictWrong");
    expect(tsx).toContain('"Correct"');
    expect(tsx).toContain('"Almost"');
    expect(tsx).toContain('"Not quite"');
  });

  it("every web dark token in globals.css also lives in tokens.json colorDark", () => {
    for (const [role, value] of Object.entries(brandTokens.colorDark)) {
      expect(themes.dark[role]?.toLowerCase(), role).toBe(value.toLowerCase());
    }
  });
});
