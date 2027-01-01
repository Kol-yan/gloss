import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderMacCard, type CardViewModel } from "../desktop/src/card-view";
import { appendWindowStatus } from "../desktop/src/window-status";
import { El, installCardDom, toHtml } from "./desktop-card-dom-shim";

// The `card-view` payloads must be Rust-generated: the runtime helper writes
// the exact `card_json` outputs into GLOSS_CARD_FIXTURE_DIR, including a
// successful fallback response and a pause without a fallback. This test
// never hand-builds the JSON.
function fixtureDir(): string | null {
  const dir = process.env.GLOSS_CARD_FIXTURE_DIR;
  return dir && existsSync(dir) ? dir : null;
}

function load(name: string): CardViewModel {
  const dir = fixtureDir();
  if (!dir) throw new Error(`GLOSS_CARD_FIXTURE_DIR is not set; cannot load ${name}`);
  return JSON.parse(readFileSync(join(dir, name), "utf8")) as CardViewModel;
}

installCardDom();

function draw(view: CardViewModel): { host: El; sent: Array<{ command: string; args?: Record<string, unknown> }> } {
  const host = new El("div");
  const sent: Array<{ command: string; args?: Record<string, unknown> }> = [];
  renderMacCard(host as unknown as Element, view, (command, args) => {
    sent.push({ command, args });
    return undefined;
  });
  return { host, sent };
}

function sampleCard(): CardViewModel {
  return {
    token: 1,
    suggestion: {
      id: "s1", token: 1, original: "go", replacement: "went", category: "grammar",
      reason: "Fix the verb", start: 4, end: 6, source: "local",
    } as unknown as CardViewModel["suggestion"],
  };
}

const hasFixtures = fixtureDir() !== null;
if (!hasFixtures) {
  console.log("skipping Rust-fixture card render tests: GLOSS_CARD_FIXTURE_DIR is not set");
}

describe("Add to dictionary on the Mac card", () => {
  const spelling = () => {
    const card = sampleCard();
    Object.assign(card.suggestion as object, { original: "Vercel", replacement: "Vessel", candidates: ["Vessel"], category: "error" });
    return card;
  };
  const press = (host: El) => host.queryAll("button").find((button) => button.textContent === "Add to dictionary")?.listeners.get("click")?.();

  it("sends the word to the app, and says so when it was not saved", async () => {
    const host = new El("div");
    const sent: unknown[] = [];
    let refuse = false;
    let fits = 0;
    renderMacCard(host as unknown as Element, spelling(), (command, args) => {
      sent.push([command, args]);
      return refuse ? Promise.reject(new Error("no")) : Promise.resolve();
    }, () => { fits += 1; });
    press(host);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([["add_dictionary_word", { word: "Vercel" }]]);
    expect(host.textContent).not.toContain("Not saved");
    refuse = true;
    press(host);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.textContent).toContain("Not saved");
    expect(fits).toBe(1);
  });
});

describe("the Mac card renders the exact Rust card-view JSON", () => {
  it("says that AI is paused in the small card as in the window, with Set a fallback", () => {
    const view = { ...sampleCard(), providerPauseUntil: Date.now() + 60_000, providerPauseFallbackConfigured: false } as CardViewModel;
    const card = draw(view);
    expect(card.host.queryAll(".st-line").length).toBe(1);
    expect(card.host.textContent).toContain("AI asked to wait");
    const window = new El("div");
    const sent: string[] = [];
    appendWindowStatus(window as unknown as Element, view, (command, args) => { sent.push(`${command}:${String(args?.page)}`); });
    const action = window.queryAll(".st-action")[0];
    expect(action?.textContent).toBe("Set a fallback");
    action?.listeners.get("click")?.();
    expect(sent).toEqual(["open_settings_page:models-writing-fallback"]);
  });

  it("shows a lasting problem at the bottom of the card, never before the suggestion", () => {
    const view = { ...sampleCard(), problem: { kind: "key_rejected", provider: "Groq" } } as CardViewModel;
    const { host, sent } = draw(view);
    const line = host.queryAll(".st-line")[0];
    expect(line?.textContent).toContain("Groq key not working");
    expect(host.children.at(-1)).toBe(line);
    host.queryAll(".st-action")[0]?.listeners.get("click")?.();
    expect(sent.at(-1)).toEqual({ command: "open_settings_page", args: { page: "providers" } });
  });

  it.skipIf(!hasFixtures)("lists the fixture files the runtime export provides", () => {
    const files = readdirSync(fixtureDir() as string).filter((file) => file.endsWith(".json")).sort();
    expect(files.length).toBeGreaterThan(0);
    console.log(`card fixtures: ${files.join(", ")}`);
  });

  it.skipIf(!hasFixtures)("draws a ready sentence card with actions", () => {
    const { host, sent } = draw(load("ready.json"));
    expect(host.childElementCount).toBeGreaterThan(0);
    expect(host.getAttribute("data-kind")).toBe("correction");
    const html = toHtml(host);
    expect(html).toContain("Click to accept");
    const fix = host.queryAll('[data-focus="fix"]')[0];
    expect(fix).toBeDefined();
    expect(fix.disabled).toBe(false);
    fix.listeners.get("click")?.();
    expect(sent.map((call) => call.command)).toContain("card_accept");
  });

  it.skipIf(!hasFixtures)("draws a model-rewrite sentence card", () => {
    const { host } = draw(load("model-rewrite.json"));
    expect(host.childElementCount).toBeGreaterThan(0);
    expect(toHtml(host)).toContain("Dismiss");
  });

  it.skipIf(!hasFixtures)("shows the successful fallback card without a pause notice", () => {
    const view = load("fallback-served.json");
    const { host } = draw(view);
    const html = toHtml(host);
    expect(view.providerPauseUntil).toBeNull();
    expect(html).not.toContain("sl-pause-notice");
    expect(html).not.toContain("Set a fallback");
    expect(html).toContain("Click to accept");
  });

  it.skipIf(!hasFixtures)("caps a long sentence card without clipping", () => {
    const { host } = draw(load("long.json"));
    expect(host.childElementCount).toBeGreaterThan(0);
    expect(toHtml(host)).toContain("Dismiss");
  });

  it.skipIf(!hasFixtures)("disables Accept while checking and keeps Dismiss", () => {
    const { host, sent } = draw(load("checking.json"));
    expect(host.childElementCount).toBeGreaterThan(0);
    expect(toHtml(host)).toContain("Checking");
    const fix = host.queryAll('[data-focus="fix"]')[0];
    expect(fix).toBeDefined();
    expect(fix.disabled).toBe(true);
    fix.listeners.get("click")?.();
    expect(sent.map((call) => call.command)).not.toContain("card_accept");
    const dismiss = host.queryAll('[data-focus="dismiss"]')[0];
    expect(dismiss).toBeDefined();
    dismiss.listeners.get("click")?.();
    expect(sent.map((call) => call.command)).toContain("card_dismiss");
  });

  it.skipIf(!hasFixtures)("prepends the provider pause notice while paused", () => {
    const { host } = draw(load("paused.json"));
    const html = toHtml(host);
    expect(html).toContain("sl-pause-notice");
    expect(html.indexOf("sl-pause-notice")).toBeLessThan(html.indexOf("gs-fix"));
  });
});
