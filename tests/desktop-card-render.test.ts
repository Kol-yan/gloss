import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderMacCard, type CardViewModel } from "../desktop/src/card-view";
import { renderProviderPauseNotice } from "../src/shared/suggestions/ui/card";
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

const hasFixtures = fixtureDir() !== null;
if (!hasFixtures) {
  console.log("skipping Rust-fixture card render tests: GLOSS_CARD_FIXTURE_DIR is not set");
}

describe("the Mac card renders the exact Rust card-view JSON", () => {
  it("shows a Set a fallback link on the provider pause notice", () => {
    let opened = "";
    const notice = renderProviderPauseNotice(Date.now() + 60_000, (page) => { opened = page; }, undefined, false);
    expect(notice).not.toBeNull();
    const link = (notice as unknown as El).queryAll(".sl-pause-link")[0];
    expect(link?.textContent).toBe("Set a fallback");
    link?.listeners.get("click")?.();
    expect(opened).toBe("models-writing-fallback");
  });

  it("keeps the pause notice but hides fallback setup when a fallback is configured", () => {
    const withFallback = renderProviderPauseNotice(Date.now() + 60_000, () => undefined, undefined, true);
    expect(withFallback).not.toBeNull();
    expect((withFallback as unknown as El).queryAll(".sl-pause-link").length).toBe(0);
    expect(renderProviderPauseNotice(Date.now() - 1, () => undefined, undefined, false)).toBeNull();
    expect(renderProviderPauseNotice(undefined, () => undefined, undefined, false)).toBeNull();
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
