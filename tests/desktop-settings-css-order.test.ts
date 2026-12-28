import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The build loads styles.css after general.css, the source page before it. A
// value set by both files for one selector would differ between the two.
function values(file: string): Map<string, string> {
  const css = readFileSync(path.join(process.cwd(), "desktop/src", file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/gu, "");
  const found = new Map<string, string>();
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    for (const selector of selectors.split(",")) {
      for (const line of body.split(";")) {
        const at = line.indexOf(":");
        if (at < 0) continue;
        found.set(`${selector.trim().replace(/\s+/gu, " ")} | ${line.slice(0, at).trim()}`, line.slice(at + 1).trim());
      }
    }
  }
  return found;
}

describe("settings window styles", () => {
  it("never gives one selector two values that depend on the file order", () => {
    const styles = values("styles.css");
    const general = values("general.css");
    expect(styles.size).toBeGreaterThan(500);
    expect(general.size).toBeGreaterThan(100);
    expect([...general].filter(([key, value]) => styles.has(key) && styles.get(key) !== value)).toEqual([]);
  });
});
