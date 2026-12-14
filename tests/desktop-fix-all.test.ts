import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCompactWindow } from "../desktop/src/compact-window";
import { FIX_ALL_MIN, fixAllIds, macKind, type MacCompactModel, type MacEntry } from "../desktop/src/window-model";
import { El, installDocument } from "./helpers/fake-dom";

// Mac compact window on fake DOM: the kind of each row comes from the shared
// suggestion rules, and Fix all sends Rust the row ids it may revalidate.

beforeEach(installDocument);
afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

function entry(id: string, token: number, over: Partial<MacEntry> = {}): MacEntry {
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
    ...over,
  } as MacEntry;
}

function model(fixAll: string[] | undefined, over: Partial<MacCompactModel> = {}): MacCompactModel {
  const items = [entry("sentence-0", 0), entry("sentence-10", 1), entry("sentence-20", 2, { source: "ai", category: "style" })];
  return { token: 7, items, rows: items, index: 0, total: items.length, fixAll, ...over } as MacCompactModel;
}

function button(host: El, label: string): El | undefined {
  return host.queryAll("button").find((node) => node.textContent.includes(label));
}

// Every command the window sends is recorded; the preview command is sent on
// each draw, so the tests read only the Fix all commands.
function fixSends(sent: Array<[string, Record<string, unknown> | undefined]>) {
  return sent.filter(([command]) => command === "card_fix_all");
}

function mount(send: (command: string, args?: Record<string, unknown>) => unknown = () => undefined) {
  const host = new El("div");
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  const window = createCompactWindow({
    host: host as unknown as Element,
    send: (command, args) => {
      sent.push([command, args]);
      return send(command, args);
    },
    fit: () => undefined,
    onClose: () => undefined,
    onSettings: () => undefined,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  window.show(model(["sentence-0", "sentence-10"]));
  button(host, "Show more")?.fire("click");
  return { host, sent, window };
}

describe("Mac row kinds follow the shared suggestion rules", () => {
  it("counts a model fix of a mistake as a correction and a model rewrite as AI", () => {
    expect(macKind({ source: "local", category: "error" })).toBe("correction");
    expect(macKind({ source: "ai", category: "error" })).toBe("correction");
    expect(macKind({ source: "ai", category: "style" })).toBe("ai");
    expect(macKind({ origin: "learning", source: "local" })).toBe("learning");
  });

  it("keeps the legacy rule for rows without source, category or origin", () => {
    expect(macKind({ includesModelRewrite: true })).toBe("ai");
    expect(macKind({})).toBe("correction");
  });
});

describe("Fix all ids", () => {
  it("drops duplicates, empty ids and any list below the minimum", () => {
    expect(FIX_ALL_MIN).toBe(2);
    expect(fixAllIds({ fixAll: ["a", "a", "b", ""] })).toEqual(["a", "b"]);
    expect(fixAllIds({ fixAll: ["a"] })).toEqual([]);
    expect(fixAllIds({ fixAll: undefined })).toEqual([]);
  });
});

describe("Fix all in the Mac list", () => {
  it("sends the row ids once and offers Undo after native confirmation", () => {
    const { host, sent, window } = mount();
    button(host, "Fix all 2")?.fire("click");
    expect(fixSends(sent)).toEqual([["card_fix_all", { fieldToken: 7, ids: ["sentence-0", "sentence-10"] }]]);

    button(host, "Fix all 2")?.fire("click");
    expect(fixSends(sent)).toHaveLength(1);

    window.show(model(["sentence-0", "sentence-10"]));
    button(host, "Fix all 2")?.fire("click");
    expect(fixSends(sent)).toHaveLength(1);

    window.result({ kind: "accept", ok: true });
    button(host, "Undo")?.fire("click");
    expect(sent).toContainEqual(["card_undo", undefined]);
  });

  it("is not drawn while Rust lists fewer than two single fixes", () => {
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
    window.show(model(["sentence-0"]));
    button(host, "Show more")?.fire("click");
    expect(button(host, "Fix all")).toBeUndefined();
  });

  it("releases the button when the send itself fails", async () => {
    let failing = true;
    const { host, sent } = mount((command) => (command === "card_fix_all" && failing
      ? Promise.reject(new Error("closed"))
      : undefined));
    button(host, "Fix all 2")?.fire("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    failing = false;
    button(host, "Fix all 2")?.fire("click");
    expect(fixSends(sent)).toHaveLength(2);
  });
});
