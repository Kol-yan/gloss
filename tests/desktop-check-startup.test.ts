import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const html = readFileSync("desktop/settings.html", "utf8");
const scripts = [...html.matchAll(/<script type="module" src="([^"]+)"/g)].map((match) => match[1]);
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** Loads the settings window's scripts in page order. An element is missing
 * from the page when its id is in `missing`, as after a layout edit. */
async function openSettingsWindow(missing: (id: string) => boolean) {
  const listening: string[] = [];
  const failed: string[] = [];
  const element = (): unknown => new Proxy(() => undefined, {
    get: (_target, key) => key === Symbol.toPrimitive ? () => "" : key === Symbol.iterator ? [][Symbol.iterator] : element(),
    apply: () => element(),
    set: () => true,
  });
  vi.stubGlobal("window", {
    addEventListener() {}, setTimeout, clearTimeout,
    __TAURI__: {
      core: { invoke: () => new Promise(() => undefined) },
      event: { listen: (event: string) => { listening.push(event); return Promise.resolve(() => undefined); } },
    },
  });
  vi.stubGlobal("document", {
    getElementById: (id: string) => missing(id) ? null : element(),
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    createElement: element, body: element(), documentElement: element(),
  });
  for (const script of scripts) {
    // A script that throws does not stop the page's later scripts.
    await import(/* @vite-ignore */ `../desktop${script}`).catch(() => { failed.push(script); });
  }
  return { listening, failed };
}

describe("the Mac text check does not depend on the settings layout", () => {
  it("starts even when every element of the settings page is missing", async () => {
    const { listening, failed } = await openSettingsWindow(() => true);
    expect(failed, "the settings script itself does stop").toContain("/src/settings.ts");
    expect(listening).toEqual(expect.arrayContaining([
      "automatic-local-check", "automatic-check-reset", "automatic-check-detach", "automatic-check-retry",
    ]));
  });

  it("starts the check once", async () => {
    const { listening } = await openSettingsWindow(() => true);
    expect(listening.filter((event) => event === "automatic-local-check")).toHaveLength(1);
  });

  it("finds every element the settings scripts ask for", () => {
    const wanted = scripts.flatMap((script) =>
      [...readFileSync(`desktop${script}`, "utf8").matchAll(/\b(?:byId(?:<[^>]+>)?|getElementById)\("([^"]+)"\)/g)]
        .map((match) => match[1]));
    expect(wanted.length).toBeGreaterThan(40);
    expect(wanted.filter((id) => !ids.has(id))).toEqual([]);
  });
});
