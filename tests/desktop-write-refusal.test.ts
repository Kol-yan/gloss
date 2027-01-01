import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCompactWindow } from "../desktop/src/compact-window";
import type { MacCompactModel, MacEntry } from "../desktop/src/window-model";
import { El, installDocument } from "./helpers/fake-dom";

// A refused write says why, in one short line on the existing status place.
// Only a write the app itself refused (both write routes taken, the field
// re-read unchanged) keeps the existing Copy fix line; a stale, unreadable
// or unverifiable place must not offer to copy a fix that no longer fits.

beforeEach(installDocument);
afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

function entry(id: string, token: number): MacEntry {
  return {
    id,
    token,
    original: "She go",
    replacement: "She goes",
    reason: "",
    source: "local",
    category: "error",
    meaningChange: false,
    checking: false,
    sentenceGroup: { start: token * 10, end: token * 10 + 6, fixes: [token] },
    sentenceParts: [
      { kind: "removed", text: "go" },
      { kind: "inserted", text: "goes" },
    ],
    sentenceCorrected: "She goes.",
    tab: "checks",
  } as MacEntry;
}

function model(over: Partial<MacCompactModel> = {}): MacCompactModel {
  const items = [entry("sentence-0", 0), entry("sentence-10", 1)];
  return { token: 7, items, rows: items, index: 0, total: items.length, ...over } as MacCompactModel;
}

function mount(initial: MacCompactModel) {
  const host = new El("div");
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  const window = createCompactWindow({
    host: host as unknown as Element,
    send: (command, args) => {
      sent.push([command, args]);
      return undefined;
    },
    fit: () => undefined,
    onClose: () => undefined,
    onSettings: () => undefined,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  window.show(initial);
  return { host, sent, window };
}

function button(host: El, label: string): El | undefined {
  return host.queryAll("button").find((node) => node.textContent.includes(label));
}

function acceptRefused(initial: MacCompactModel) {
  const mounted = mount(model());
  button(mounted.host, "Accept")?.fire("click");
  mounted.window.show(initial);
  mounted.window.result({ kind: "accept", ok: false });
  return mounted;
}

describe("a refused write explains itself on the existing status line", () => {
  it("shows the changed-text reason and no Copy fix when the field changed since the check", () => {
    const { host } = acceptRefused(model({ failed: "sentence-0", writeRefusal: "changed" }));
    expect(host.textContent).toContain("Text changed");
    expect(host.textContent).not.toContain("Copy fix");
    expect(host.textContent).not.toContain("Text not changed");
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(false);
    expect(button(host, "Undo")).toBeUndefined();
  });

  it("shows the no-source reason and no Copy fix when the place can no longer be read", () => {
    const { host } = acceptRefused(model({ failed: "sentence-0", writeRefusal: "no-source" }));
    expect(host.textContent).toContain("Place is gone");
    expect(host.textContent).not.toContain("Copy fix");
    expect(host.textContent).not.toContain("Text not changed");
  });

  it("shows the can't-verify reason and no Copy fix when the text could not be verified", () => {
    const { host } = acceptRefused(model({ failed: "sentence-0", writeRefusal: "unverified" }));
    expect(host.textContent).toContain("Couldn't verify");
    expect(host.textContent).not.toContain("Copy fix");
    expect(host.textContent).not.toContain("Text not changed");
  });

  it("keeps Copy fix only when the app refused a verified write", () => {
    const { host, sent } = acceptRefused(
      model({ failed: "sentence-0", writeRefusal: "app-refused" }),
    );
    expect(host.queryAll(".is-last-click")[0].textContent).toContain("Text not changed");
    button(host, "Copy fix")?.fire("click");
    expect(sent).toContainEqual(["card_copy_fix", { token: 0 }]);
  });

  it("keeps the legacy failed-only model on the Copy fix line", () => {
    const { host } = mount(model({ failed: "sentence-0" }));
    expect(host.queryAll(".is-last-click")[0].textContent).toContain("Text not changed");
    expect(button(host, "Copy fix")).toBeDefined();
  });

  it.each([["changed", "Text changed"], ["app-refused", "Text not changed"]] as const)(
    "explains a refused Fix all without offering to copy one fix (%s)", (writeRefusal, expected) => {
    const host = new El("div");
    const window = createCompactWindow({
      host: host as unknown as Element,
      send: () => undefined,
      fit: () => undefined,
      onClose: () => undefined,
      onSettings: () => undefined,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    window.show(model({ fixAll: ["sentence-0", "sentence-10"] }));
    button(host, "Show more")?.fire("click");
    button(host, "Fix all 2")?.fire("click");
    window.show(model({ fixAll: ["sentence-0", "sentence-10"], failed: null, writeRefusal }));
    window.result({ kind: "accept", ok: false });
    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toContain("Copy fix");
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(false);
  });
});
