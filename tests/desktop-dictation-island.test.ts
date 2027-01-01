import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { PILL, pillSize, reduceIslandState, type IslandPhase, type IslandState } from "../desktop/src/island-state";
import { accessLine, windowNotice, shortcutProblemRows, permissionView } from "../desktop/src/general-view";
import { statusLineFor, statusRowHtml } from "../src/shared/suggestions/ui/status-line";

function islandState(recordingId: number, phase: IslandPhase, overrides: Partial<IslandState> = {}): IslandState {
  return {
    recordingId,
    phase,
    text: "",
    level: 0,
    elapsedMs: 0,
    maxDurationSeconds: 900,
    appName: "Editor",
    appIcon: null,
    mode: "stream",
    anchor: null,
    ...overrides,
  };
}

function mockElement() {
  const listeners = new Map<string, (event?: unknown) => void>();
  const attributes = new Map<string, string>();
  let currentText = "";
  let textContentWrites = 0;
  let currentScrollTop = 0;
  let scrollTopWrites = 0;
  const classes = new Set<string>();
  return {
    get textContent() { return currentText; },
    set textContent(value: string) { currentText = value; textContentWrites += 1; },
    get textContentWrites() { return textContentWrites; },
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    open: false,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: {
      add(name: string) { classes.add(name); },
      remove(name: string) { classes.delete(name); },
      contains(name: string) { return classes.has(name); },
    },
    options: [] as Array<{ value: string; disabled: boolean; hidden: boolean }>,
    get scrollTop() { return currentScrollTop; },
    set scrollTop(value: number) { currentScrollTop = value; scrollTopWrites += 1; },
    get scrollTopWrites() { return scrollTopWrites; },
    scrollHeight: 0,
    // Row notes report a fake natural width of 6 px per character.
    get scrollWidth() { return currentText.length * 6; },
    getBoundingClientRect() { return { width: 0, height: 0 }; },
    offsetWidth: 0,
    offsetHeight: 0,
    children: [] as unknown[],
    listeners,
    addEventListener(name: string, callback: (event?: unknown) => void) { listeners.set(name, callback); },
    dispatch(name: string, event?: unknown) { listeners.get(name)?.(event); },
    getAttribute(name: string) { return attributes.get(name) ?? null; },
    removeAttribute(name: string) { attributes.delete(name); },
    setAttribute(name: string, value = "") { attributes.set(name, value); },
    toggleAttribute(name: string, force?: boolean) {
      if (force) attributes.set(name, "");
      else attributes.delete(name);
      return attributes.has(name);
    },
    closest() { return { toggleAttribute() {} }; },
    replaceChildren(...children: unknown[]) { this.children = children; },
    querySelector() { return mockElement(); },
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

describe("dictation island state", () => {
  it("rejects old generations, backwards phases, and updates after Ready", () => {
    const starting = islandState(4, "starting");
    const recording = islandState(4, "recording", { text: "partial" });
    const processing = islandState(4, "processing", { text: "partial words" });
    const copied = islandState(4, "copied", { text: "final words" });

    expect(reduceIslandState(null, starting)).toBe(starting);
    expect(reduceIslandState(starting, recording)).toBe(recording);
    expect(reduceIslandState(recording, islandState(4, "starting"))).toBe(recording);
    expect(reduceIslandState(processing, recording)).toBe(processing);
    expect(reduceIslandState(processing, copied)).toBe(copied);
    expect(reduceIslandState(copied, islandState(4, "recording", { text: "late" }))).toBe(copied);
    expect(reduceIslandState(copied, islandState(3, "copied", { text: "old" }))).toBe(copied);
    expect(reduceIslandState(copied, islandState(5, "starting"))).toMatchObject({ recordingId: 5, phase: "starting" });
    expect(reduceIslandState(null, islandState(0, "starting"))).toBeNull();
  });
});

// The harness keeps its own copy of the window and type numbers, so the size
// tests below fail on code without the growing pill instead of crashing.
const WINDOW_SIZE = { width: 440, height: 152 };
const TEXT_COLUMN = 390;
const LINE_HEIGHT = 21;

/** Fake text metrics: 7 px per character, lines wrap at the text column. */
function measureFakeWords(text: string): { width: number; height: number } {
  const lines = text.split("\n");
  const natural = Math.max(...lines.map((line) => line.length * 7));
  const count = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil((line.length * 7) / TEXT_COLUMN)), 0);
  return { width: Math.min(natural, TEXT_COLUMN), height: count * LINE_HEIGHT };
}

async function createIslandHarness() {
  const ids = [
    "island", "island-status", "island-bottom", "island-recording-meta", "island-elapsed",
    "island-limit", "island-today", "island-wave", "island-own-uses", "island-transcript", "island-actions", "island-stop",
    "island-cancel", "island-status-action", "island-status-why", "island-measure",
  ];
  const elements = new Map(ids.map((id) => [id, mockElement()]));
  const measure = elements.get("island-measure")!;
  measure.getBoundingClientRect = () => measureFakeWords(measure.textContent);
  // Finish and Cancel together, with their left padding.
  Object.defineProperty(elements.get("island-actions")!, "scrollWidth", { value: 140 });
  const bars = Array.from({ length: 5 }, mockElement);
  const body = { dataset: {} as Record<string, string> };
  const documentListeners = new Map<string, () => void>();
  const document = {
    body,
    visibilityState: "visible",
    querySelectorAll: () => bars,
    addEventListener(name: string, callback: () => void) { documentListeners.set(name, callback); },
  };
  let eventHandler: ((event: { payload: IslandState }) => void) | undefined;
  let pointerHandler: ((event: { payload: boolean }) => void) | undefined;
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const emits: Array<{ event: string; payload: unknown }> = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const api = {
    core: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return command === "dictation_island_state" ? null : undefined;
      },
    },
    event: {
      emit: async (event: string, payload?: unknown) => {
        emits.push({ event, payload });
      },
    },
    webviewWindow: {
      getCurrentWebviewWindow: () => ({
        listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
          if (name === "dictation-island-state") eventHandler = handler;
          else if (name === "dictation-island-pointer") pointerHandler = handler;
          else throw new Error(`Unexpected event ${name}`);
          return () => undefined;
        },
      }),
    },
  };
  const source = readFileSync("desktop/src/island.ts", "utf8")
    .replace(/^import .* from "\.\/bridge";\n/m, "")
    .replace(/^import .* from "\.\/island-state";\n/m, "");
  const islandStateModule = await import("../desktop/src/island-state");
  runInNewContext(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
    ...islandStateModule,
    HTMLElement: class HTMLElement {},
    byId: (id: string) => elements.get(id),
    window: { __TAURI__: api, innerWidth: WINDOW_SIZE.width, innerHeight: WINDOW_SIZE.height },
    document,
    setTimeout: (callback: () => void, delay: number) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimeout: () => undefined,
  });
  await flushMicrotasks();
  return {
    elements,
    bars,
    body,
    calls,
    emits,
    timers,
    document,
    documentListeners,
    receive(state: IslandState) {
      if (!eventHandler) throw new Error("Dictation island event listener was not installed.");
      eventHandler({ payload: state });
    },
    pointer(inside: boolean) {
      if (!pointerHandler) throw new Error("Dictation island pointer listener was not installed.");
      pointerHandler({ payload: inside });
    },
    /** The pill's size as the page set it, in CSS pixels. */
    size() {
      const style = elements.get("island")!.style;
      return { width: Number.parseFloat(style.width ?? ""), height: Number.parseFloat(style.height ?? "") };
    },
    bounds() {
      return emits.filter((entry) => entry.event === "dictation-pill-bounds").map((entry) => entry.payload);
    },
  };
}

describe("dictation island states", () => {
  it("M.1 draws the gloss round mark in every phase and never the receiving app's icon", async () => {
    // Cause of the wrong icon (a failed take showed another app's icon): the pill used to
    // set an <img> to state.appIcon, the icon of the app receiving the text, which the
    // backend sends in every phase, and to a Georgia pilcrow when there was none.
    const html = readFileSync("desktop/dictation.html", "utf8");
    expect(html).toContain('<img id="island-mark" class="island-mark" src="/brand/logo.svg"');
    expect(html).not.toContain("app-icon");
    expect(html).not.toContain("\u00b6");
    expect(html).not.toMatch(/&para;/);
    const source = readFileSync("desktop/src/island.ts", "utf8");
    expect(source).not.toMatch(/appIcon|app-icon|\.src\s*=/);
    expect(readFileSync("desktop/src/styles.css", "utf8")).not.toMatch(/island-app-icon|Georgia/);
    const logo = readFileSync("desktop/public/brand/logo.svg", "utf8");
    expect(logo).toContain("<circle");

    const phases: IslandPhase[] = ["starting", "recording", "processing", "inserted", "copied", "error", "cancelled"];
    const island = await createIslandHarness();
    phases.forEach((phase, index) => {
      island.receive(islandState(index + 1, phase, { appIcon: "data:image/png;base64,abc", text: "words" }));
      expect(island.body.dataset.phase).toBe(phase);
    });
  });

  it("D.1 shows only the elapsed time, live level, and interim words while recording", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(1, "recording", {
      text: "private partial transcript", level: 0.8, elapsedMs: 4000,
    }));

    expect(island.body.dataset.phase).toBe("recording");
    expect(island.elements.get("island-elapsed")?.textContent).toBe("00:04");
    expect(island.elements.get("island-wave")?.hidden).toBe(false);
    expect(island.bars.some((bar) => bar.style.transform !== "scaleY(0.12)")).toBe(true);
    expect(island.elements.get("island-status")?.hidden).toBe(true);
    expect(island.elements.get("island-own-uses")?.hidden).toBe(true);
    expect(island.elements.get("island-transcript")?.hidden).toBe(false);
    expect(island.elements.get("island-transcript")?.textContent).toBe("private partial transcript");
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    const html = readFileSync("desktop/dictation.html", "utf8");
    expect(html).not.toContain('id="app-name"');
    expect(html).toContain('id="island-transcript"');
    expect(html).not.toContain('id="island-copy"');
    expect(html).not.toContain('id="island-close"');
  });

  it("D.2 reveals Finish and one Cancel control on hover, with Escape still cancelling natively", async () => {
    const island = await createIslandHarness();
    const html = readFileSync("desktop/dictation.html", "utf8");
    const keyboardMonitor = readFileSync("desktop/src-tauri/src/push_to_talk.rs", "utf8");
    island.receive(islandState(2, "recording"));

    expect((html.match(/id="island-cancel"/gu) ?? [])).toHaveLength(1);
    expect(html).not.toContain('id="island-close"');
    expect(html).toContain(">Finish</button>");
    expect(island.elements.get("island-stop")?.hidden).toBe(false);
    expect(island.elements.get("island-cancel")?.hidden).toBe(false);
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    island.elements.get("island")?.dispatch("pointerenter");
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("false");
    expect(island.elements.get("island-actions")?.getAttribute("inert")).toBeNull();
    island.receive(islandState(2, "recording", { elapsedMs: 20, level: 0.6 }));
    island.receive(islandState(2, "recording", { elapsedMs: 40, level: 0.9 }));
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("false");
    expect(island.elements.get("island-actions")?.getAttribute("inert")).toBeNull();
    expect(island.elements.get("island-stop")?.hidden).toBe(false);
    expect(island.elements.get("island-cancel")?.hidden).toBe(false);
    island.elements.get("island-stop")?.dispatch("click");
    expect(island.calls).toContainEqual({ command: "stop_dictation", args: undefined });
    island.elements.get("island-cancel")?.dispatch("click");
    expect(island.calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 2 } });
    island.elements.get("island")?.dispatch("pointerleave");
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    expect(island.elements.get("island-actions")?.getAttribute("inert")).toBe("");
    expect(keyboardMonitor).toContain("keycode == ESCAPE_KEYCODE");
    expect(keyboardMonitor).toContain("dictation::cancel(app)");
  });

  it("D.3 stays quiet while the words land and goes away as soon as they are inserted", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(3, "starting"));
    expect(island.elements.get("island-status")?.hidden).toBe(true);
    expect(island.elements.get("island-wave")?.hidden).toBe(false);
    expect(island.elements.get("island-elapsed")?.textContent).toBe("00:00");
    island.receive(islandState(3, "processing", { text: "private partial transcript" }));
    expect(island.elements.get("island-status")?.hidden).toBe(true);
    expect(island.elements.get("island-wave")?.hidden).toBe(false);
    expect(island.elements.get("island-transcript")?.textContent).toBe("private partial transcript");
    const timersBefore = island.timers.length;
    island.receive(islandState(3, "inserted"));
    await flushMicrotasks();
    expect(island.timers.length).toBe(timersBefore);
    expect(island.calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 3 } });
    expect(readFileSync("desktop/dictation.html", "utf8")).toContain('id="island-transcript"');
    const delivery = readFileSync("desktop/src-tauri/src/selection.rs", "utf8");
    expect(delivery).toContain("restore_if_unchanged(clipboard.as_mut(), saved, written, text)");
    expect(delivery).toContain("fn pastes_and_restores_the_clipboard()");
  });

  it("D.4 reports clipboard fallback as Copied and dismisses without a Copy button", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(4, "copied", { text: "finished transcript" }));
    expect(island.elements.get("island-status")?.textContent).toBe("Copied");
    expect(island.elements.get("island-status-why")?.getAttribute("title")).toContain("⌘V");
    expect(island.elements.get("island-status-action")?.hidden).toBe(true);
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    expect(island.timers.at(-1)?.delay).toBe(4000);
    island.timers.at(-1)?.callback();
    await flushMicrotasks();
    expect(island.calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 4 } });
    expect(island.calls).not.toContainEqual(expect.objectContaining({ command: "copy_dictation_text" }));
  });

  it("D.5 replaces raw errors with one status line and opens only a relevant setting", async () => {
    const island = await createIslandHarness();
    const action = island.elements.get("island-status-action")!;
    island.receive(islandState(5, "error", { text: "Microphone permission is denied" }));
    expect(island.elements.get("island-status")?.textContent).toBe("Microphone off");
    expect(island.elements.get("island-status")?.dataset.severity).toBe("error");
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Allow");
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_microphone_settings", args: undefined });
    expect(island.timers.at(-1)?.delay).toBe(8000);

    island.receive(islandState(6, "error", { text: "Add the provider key in gloss Settings, Providers." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Key not working");
    expect(action.textContent).toBe("Update key");
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_settings_page", args: { page: "providers" } });
    island.receive(islandState(7, "error", { text: "Choose a model in gloss Settings, Models." }));
    expect(island.elements.get("island-status")?.textContent).toBe("No model chosen");
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_settings_page", args: { page: "models" } });
    island.receive(islandState(8, "error", { text: "Can't reach gloss. Quit it and open it again." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Offline");
    expect(action.textContent).toBe("Try again");
    expect(island.elements.get("island-status-why")?.hidden).toBe(false);
    expect(island.elements.get("island-status-why")?.getAttribute("title")).toMatch(/could not reach/u);
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "retry_dictation", args: { recordingId: 8 } });
    island.receive(islandState(9, "error", { text: "The clipboard is not available." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Not copied");
    expect(action.hidden).toBe(true);
  });

  it("D.5b keeps the spoken words on error with one plain line underneath", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(5, "error", {
      text: "Hello, this is a live dictation test for",
      errorDetail: "Check your connection and try again.",
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(false);
    expect(island.elements.get("island-transcript")?.textContent).toBe("Hello, this is a live dictation test for");
    expect(island.elements.get("island-status")?.hidden).toBe(false);
    expect(island.elements.get("island-status")?.textContent).toBe("Offline");
  });

  it("D.8 keeps a recoverable error open: Try again for any underlying error, Cancel shown, words stay, no auto-dismiss", async () => {
    const island = await createIslandHarness();
    const action = island.elements.get("island-status-action")!;
    const why = island.elements.get("island-status-why")!;
    const cancel = island.elements.get("island-cancel")!;

    // Microphone error normally offers only "Allow". With the audio retained
    // the same pill offers the existing Try again instead, and Cancel.
    island.receive(islandState(50, "error", {
      text: "Hello, this is a live dictation test for",
      errorDetail: "Microphone permission is denied",
      recoverable: true,
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(false);
    expect(island.elements.get("island-transcript")?.textContent).toBe("Hello, this is a live dictation test for");
    expect(island.elements.get("island-status")?.textContent).toBe("Microphone off");
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Try again");
    expect(why.hidden).toBe(false);
    expect(why.getAttribute("title")).toBe("Your words are not lost.");
    expect(cancel.hidden).toBe(false);
    expect(island.timers.some((timer) => timer.delay === 8000)).toBe(false);
    // Cancel sits in the row itself, so it cannot cover Try again or "?";
    // the row width already includes the actions, measured at 140px here:
    // 45 + 16 + 84 ("Microphone off") + 64 ("Try again" + gap) + 16 ("?" + gap)
    // + 150 (actions + gap) + 2 + 15 = 392.
    expect(island.elements.get("island-actions")?.classList.contains("in-flow")).toBe(true);
    expect(island.size()).toEqual({ width: 392, height: 70 });
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "retry_dictation", args: { recordingId: 50 } });

    island.elements.get("island")?.dispatch("pointerenter");
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("false");
    cancel.dispatch("click");
    expect(island.calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 50 } });

    // A clipboard failure normally has no action at all; recoverable still
    // offers Try again, and the missing-model error no longer points away.
    island.receive(islandState(51, "error", {
      text: "words so far",
      errorDetail: "The clipboard is not available.",
      recoverable: true,
    }));
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Try again");
    expect(why.getAttribute("title")).toBe("Your words are not lost.");
    expect(cancel.hidden).toBe(false);
    expect(island.timers.some((timer) => timer.delay === 8000)).toBe(false);
    island.receive(islandState(52, "error", {
      errorDetail: "Choose a model in gloss Settings, Models.",
      recoverable: true,
    }));
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Try again");
    action.dispatch("click");
    expect(island.calls).toContainEqual({ command: "retry_dictation", args: { recordingId: 52 } });
    expect(island.calls.some((call) => call.command === "open_settings_page")).toBe(false);
  });

  it("D.8b drops the kept-words assurance when the error is not recoverable, keeping today's retry and 8s dismissal", async () => {
    const island = await createIslandHarness();
    const action = island.elements.get("island-status-action")!;
    const why = island.elements.get("island-status-why")!;

    island.receive(islandState(53, "error", {
      text: "words so far",
      errorDetail: "Something odd happened",
      recoverable: false,
    }));
    expect(island.elements.get("island-status")?.textContent).toBe("Didn't finish");
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Try again");
    expect(why.getAttribute("title")).not.toContain("Your words are not lost");
    expect(island.elements.get("island-cancel")?.hidden).toBe(true);
    expect(island.elements.get("island-actions")?.classList.contains("in-flow")).toBe(false);
    expect(island.timers.at(-1)?.delay).toBe(8000);

    // The assurance is gone without the flag too, and where an error never
    // had Try again it does not gain one.
    island.receive(islandState(54, "error", { errorDetail: "Something odd happened" }));
    expect(why.getAttribute("title")).not.toContain("Your words are not lost");
    island.receive(islandState(55, "error", { errorDetail: "The clipboard is not available.", recoverable: false }));
    expect(action.hidden).toBe(true);
    expect(island.timers.at(-1)?.delay).toBe(8000);
  });

  it("D.5c never asks the app to resize or move the window while the words come in", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(6, "recording", { text: "Hello, this is a live dictation test." }));
    const twelveLines = Array.from({ length: 12 }, (_, index) => `line ${index} with several words`).join("\n");
    island.receive(islandState(6, "recording", { text: twelveLines }));
    expect(island.calls.some((call) => call.command === "fit_dictation_island")).toBe(false);
    expect(island.calls.map((call) => call.command)).toEqual(["dictation_island_state"]);
  });

  it("P.1 keeps one bottom row with the mark, timer, level and hover buttons under the text", async () => {
    const html = readFileSync("desktop/dictation.html", "utf8");
    const order = ["island-transcript", "island-bottom", "island-mark", "island-recording-meta", "island-actions", "island-stop", "island-cancel"];
    let last = -1;
    for (const id of order) {
      const at = html.indexOf(`id="${id}"`);
      expect(at).toBeGreaterThan(last);
      last = at;
    }
    expect(html).not.toContain('id="island-top"');
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island-bottom\s*\{[^}]*display:\s*flex/);
    expect(styles).not.toMatch(/\.island-actions\s*\{[^}]*grid-row/);
  });

  it("P.2 gives the words the space above the bottom row and keeps the corners clean", () => {
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).not.toContain("max-height: 8.7em;");
    // Bottom-centre anchor inside the window, with the shadow's clear margin.
    expect(styles).toMatch(/\.dictation-island \.island\s*\{[^}]*bottom:\s*8px/);
    expect(styles).toMatch(/\.dictation-island \.island\s*\{[^}]*margin:\s*0 auto/);
    expect(styles).toMatch(/\.dictation-island \.island\s*\{[^}]*border-radius:\s*20px/);
    expect(styles).toMatch(/\.island-transcript\s*\{[^}]*flex:\s*1 1 auto/);
    expect(styles).toMatch(/\.island-actions\s*\{[^}]*position:\s*absolute/);
    const rustWindows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
    expect(rustWindows).not.toContain("fn fit_dictation_island");
  });

  it("P.5 shows live words light and final words dark", async () => {
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island-transcript\.interim\s*\{[^}]*color:\s*var\(--ink-muted\)/);
    const island = await createIslandHarness();
    island.receive(islandState(6, "recording", { text: "live words", mode: "stream" }));
    expect(island.elements.get("island-transcript")?.classList.contains("interim")).toBe(true);
    island.receive(islandState(6, "processing", { text: "final words" }));
    expect(island.elements.get("island-transcript")?.classList.contains("interim")).toBe(false);
  });

  it("D.6 shows a countdown only during the final 30 seconds", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(9, "recording", { maxDurationSeconds: 900, elapsedMs: 869_000 }));
    expect(island.elements.get("island-limit")?.hidden).toBe(true);
    island.receive(islandState(9, "recording", { maxDurationSeconds: 900, elapsedMs: 870_000 }));
    expect(island.elements.get("island-limit")?.hidden).toBe(false);
    expect(island.elements.get("island-limit")?.textContent).toBe("00:30");
    island.receive(islandState(9, "recording", { maxDurationSeconds: 900, elapsedMs: 895_000 }));
    expect(island.elements.get("island-limit")?.textContent).toBe("00:05");
  });

  it("D.7 follows light and dark themes without focusing the receiving app", () => {
    const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
    const dictation = config.app.windows.find((window: { label: string }) => window.label === "dictation");
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    const windows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
    expect(dictation).toMatchObject({ width: 440, height: 152, focus: false, focusable: false, transparent: true, alwaysOnTop: true, shadow: false });
    expect(styles).toContain("color-scheme: light dark");
    expect(styles).toMatch(/@media \(prefers-color-scheme: dark\)[\s\S]*?\.dictation-island/);
    expect(windows).toContain("island_logical_size((1600, 1000), 2.0), (440.0, 152.0)");
  });

  it("says quietly that the words went in without editing", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(11, "inserted", { unedited: true }));
    const note = island.elements.get("island-own-uses");
    expect(note?.hidden).toBe(false);
    expect(note?.textContent).toBe("Inserted without editing");
    expect(note?.getAttribute("data-unedited")).toBe("");
    expect(island.timers.at(-1)?.delay).toBe(3000);
    expect(island.calls).not.toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 11 } });

    // The note comes first and the row keeps to two lines.
    island.receive(islandState(12, "inserted", {
      unedited: true, countedWords: [{ word: "thorough", useCount: 1 }, { word: "bottleneck", useCount: 2 }],
    }));
    expect(note?.textContent).toBe("Inserted without editing\n✓ thorough · your own use, 1 of 2");
    island.receive(islandState(13, "inserted", { countedWords: [{ word: "vivid", useCount: 1 }] }));
    expect(note?.getAttribute("data-unedited")).toBeNull();
  });

  it("keeps the short own-use confirmation for inserted words", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(10, "inserted", {
      countedWords: [{ word: "thorough", useCount: 1 }, { word: "bottleneck", useCount: 2 }],
    }));
    expect(island.elements.get("island-own-uses")?.hidden).toBe(false);
    expect(island.elements.get("island-own-uses")?.textContent).toBe(
      "✓ thorough · your own use, 1 of 2\n✓ bottleneck · your own use, 2 of 2",
    );
    expect(island.timers.at(-1)?.delay).toBe(2000);
  });

  it("shows Today with only unused words from the first three while blank", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(20, "starting", {
      todayWords: [{ text: "thorough", usedToday: false }, { text: "bottleneck", usedToday: true }, { text: "  vivid ", usedToday: false }],
    }));
    const today = island.elements.get("island-today")!;
    expect(today.hidden).toBe(false);
    expect(today.textContent).toBe("Today: thorough · vivid");
    // The note sits in the row: the pill stays one row high.
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
    expect(island.size().height).toBe(40);
  });

  it("renders Today as plain text even when a word looks like markup", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(20, "starting", {
      todayWords: [{ text: "<b>aloha</b>", usedToday: false }, { text: "vivid", usedToday: false }],
    }));
    const today = island.elements.get("island-today")!;
    expect(today.hidden).toBe(false);
    expect(today.textContent).toBe("Today: <b>aloha</b> · vivid");
    const frontend = readFileSync("desktop/src/island.ts", "utf8");
    expect(frontend).not.toContain("innerHTML");
  });

  it("stays blank when all used, missing, or empty, and hides on live text", async () => {
    for (const todayWords of [
      [{ text: "a", usedToday: true }],
      [],
      undefined,
    ] as const) {
      const island = await createIslandHarness();
      island.receive(islandState(21, "recording", { todayWords: todayWords as never }));
      expect(island.elements.get("island-today")?.hidden).toBe(true);
      expect(island.elements.get("island-today")?.textContent).toBe("");
      expect(island.elements.get("island-transcript")?.hidden).toBe(true);
    }
    const island = await createIslandHarness();
    island.receive(islandState(22, "recording", {
      text: "hello", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("hello");
    expect(island.elements.get("island-today")?.hidden).toBe(true);
  });

  it("never shows Today in processing or terminal phases", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(23, "processing", {
      todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-today")?.hidden).toBe(true);
    island.receive(islandState(23, "copied", {
      text: "done", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-today")?.hidden).toBe(true);
  });

  it("refreshes Today during recording and never returns after speech", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(24, "starting", {
      todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-today")?.textContent).toBe("Today: thorough");
    island.receive(islandState(24, "recording", {
      todayWords: [{ text: "thorough", usedToday: false }, { text: "vivid", usedToday: false }],
    }));
    expect(island.elements.get("island-today")?.textContent).toBe("Today: thorough · vivid");
    island.receive(islandState(24, "recording", {
      text: "hello", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("hello");
    expect(island.elements.get("island-today")?.hidden).toBe(true);
    island.receive(islandState(24, "recording", {
      text: "", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
    expect(island.elements.get("island-today")?.hidden).toBe(true);
  });

  it("tames long phrases and keeps Today on one muted line", async () => {
    const { todayWordsLine } = await import("../desktop/src/island-state");
    expect(todayWordsLine([{ text: "a  very\nlong   phrase", usedToday: false }])).toBe("Today: a very long phrase");
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island-today\s*\{[^}]*white-space:\s*nowrap/);
    expect(styles).toMatch(/\.island-today\s*\{[^}]*text-overflow:\s*ellipsis/);
  });

  it("styles Today as a quiet reminder, distinct from live speech", () => {
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    const today = styles.match(/\.island-today\s*\{([^}]*)\}/)?.[1] ?? "";
    const interim = styles.match(/\.island-transcript\.interim\s*\{([^}]*)\}/)?.[1] ?? "";
    const words = styles.match(/\.island-transcript\s*\{([^}]*)\}/)?.[1] ?? "";
    // Today must not read as live words: accent tone, smaller type.
    expect(today).toMatch(/color:\s*var\(--accent-strong\)/);
    expect(today).not.toMatch(/var\(--ink-muted\)/);
    expect(today).toMatch(/font-size:\s*12\.5px/);
    expect(today).toMatch(/font-weight:\s*500/);
    expect(interim).toMatch(/color:\s*var\(--ink-muted\)/);
    expect(words).toMatch(/font-size:\s*15px/);
    // One ellipsized line inside the row; it never sizes the pill itself.
    expect(today).toMatch(/white-space:\s*nowrap/);
    expect(today).toMatch(/text-overflow:\s*ellipsis/);
    expect(today).not.toMatch(/(?:^|[^-])(?:width|height|padding|margin)\s*:/);
  });
});

describe("dictation pill sizes", () => {
  const fiveWords = "Please send the quarterly report";
  const twoLines = "Please send the quarterly report to the whole team before Friday morning";
  const fourLines = Array.from({ length: 4 }, () => "and then we talk about the plan for the next week").join(" ");
  const twelveLines = Array.from({ length: 12 }, (_, index) => `line ${index} with several words`).join("\n");

  /** Bottom edge and horizontal centre of every reported pill rectangle. */
  function anchors(bounds: unknown[]) {
    return bounds.map((rect) => {
      const { x, y, width, height } = rect as { x: number; y: number; width: number; height: number };
      return { bottom: y + height, centre: x + width / 2 };
    });
  }

  it("S.1 starts as one small row with no empty text area", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(30, "recording", { elapsedMs: 1000 }));
    expect(island.size()).toEqual({ width: 180, height: 40 });
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
    expect(island.elements.get("island")?.dataset.lines).toBe("0");
    expect(island.bounds().at(-1)).toEqual({ x: 130, y: 104, width: 180, height: 40 });
  });

  it("S.2 widens with the first words and adds one line above the row", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(31, "recording"));
    island.receive(islandState(31, "recording", { text: fiveWords }));
    // 32 characters at 7 px, plus padding and border: 254 x (40 + 9 + 21).
    expect(island.size()).toEqual({ width: 254, height: 70 });
    expect(island.elements.get("island-transcript")?.style.width).toBe("224px");
    expect(island.elements.get("island")?.dataset.lines).toBe("1");
  });

  it("S.3 reaches the full width, then grows upward one line at a time up to four", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(32, "recording", { text: twoLines }));
    expect(island.size()).toEqual({ width: 420, height: 91 });
    expect(island.elements.get("island-transcript")?.style.width).toBe("390px");
    island.receive(islandState(32, "recording", { text: `${twoLines} and one more clause that wraps onto a third line now` }));
    expect(island.size()).toEqual({ width: 420, height: 112 });
    island.receive(islandState(32, "recording", { text: fourLines }));
    expect(island.size()).toEqual({ width: 420, height: 133 });
    expect(island.elements.get("island")?.dataset.scrolled).toBe("false");
  });

  it("S.4 stops growing at four lines and scrolls so the newest words stay in view", async () => {
    const island = await createIslandHarness();
    const transcript = island.elements.get("island-transcript")!;
    transcript.scrollHeight = 12 * LINE_HEIGHT;
    island.receive(islandState(33, "recording", { text: twelveLines }));
    expect(island.size()).toEqual({ width: 420, height: 133 });
    expect(island.elements.get("island")?.dataset.scrolled).toBe("true");
    expect(transcript.scrollTop).toBe(transcript.scrollHeight);
    // Only the scrolled pill fades its top edge; a half line never shows hard-cut.
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island\[data-scrolled="true"\] \.island-transcript\s*\{[^}]*mask-image:\s*linear-gradient/);
  });

  it("S.5 keeps the bottom edge and the centre still through every step", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(34, "recording"));
    let text = "";
    for (const word of `${fourLines} ${fourLines}`.split(" ")) {
      text = text ? `${text} ${word}` : word;
      island.receive(islandState(34, "recording", { text, level: 0.4 }));
    }
    island.receive(islandState(34, "processing", { text }));
    const reported = anchors(island.bounds());
    expect(reported.length).toBeGreaterThan(5);
    for (const anchor of reported) expect(anchor).toEqual({ bottom: 144, centre: 220 });
    // One report per size change, not one per word or level update.
    expect(island.bounds().length).toBe(new Set(island.bounds().map((rect) => JSON.stringify(rect))).size);
  });

  it("S.6 never shrinks while the person speaks, and a new take starts small without motion", async () => {
    const island = await createIslandHarness();
    const pill = island.elements.get("island")!;
    const added: string[] = [];
    const add = pill.classList.add;
    pill.classList.add = (name: string) => { added.push(name); add(name); };
    island.receive(islandState(35, "recording", { text: twoLines }));
    island.receive(islandState(35, "recording", { text: "Please" }));
    expect(island.size()).toEqual({ width: 420, height: 91 });
    island.receive(islandState(35, "processing", { text: "Please" }));
    expect(island.size()).toEqual({ width: 420, height: 91 });
    added.length = 0;
    island.receive(islandState(36, "recording"));
    expect(island.size()).toEqual({ width: 180, height: 40 });
    expect(added).toContain("no-motion");
    expect(pill.classList.contains("no-motion")).toBe(false);
  });

  it("S.7 shows the hover buttons when the app reports the pointer on the pill", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(37, "recording", { elapsedMs: 3000 }));
    island.pointer(true);
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("false");
    // Icon, timer and the two buttons: 45 + 38 + 140 + 15.
    expect(island.size()).toEqual({ width: 238, height: 40 });
    // The level meter steps aside under the buttons instead of showing through.
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island-bottom:has\(\.island-actions\[aria-hidden="false"\]\) \.island-wave\s*\{[^}]*visibility:\s*hidden/);
    island.pointer(false);
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    expect(island.size()).toEqual({ width: 180, height: 40 });
    for (const anchor of anchors(island.bounds())) expect(anchor).toEqual({ bottom: 144, centre: 220 });
  });

  it("S.8 keeps notes in the one row: Today, Copied and the own-use line", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(38, "recording", {
      todayWords: [{ text: "thorough", usedToday: false }, { text: "vivid", usedToday: false }],
    }));
    // "Today: thorough · vivid" is 23 characters at 6 px in the row, plus
    // icon, timer, meter, gaps and 2 px of rounding room: 284.
    expect(island.size()).toEqual({ width: 284, height: 40 });
    island.receive(islandState(38, "copied", { text: "done" }));
    // "Copied" with its dot and "?" is shorter than the old paste sentence.
    expect(island.size()).toEqual({ width: PILL.minWidth, height: 40 });
    island.receive(islandState(39, "inserted", { countedWords: [{ word: "vivid", useCount: 1 }] }));
    expect(island.elements.get("island-own-uses")?.hidden).toBe(false);
    expect(island.size().height).toBe(40);
  });

  it("S.9 hides the old pill when the window goes away", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(40, "error", { text: "words", errorDetail: "Check your connection and try again." }));
    expect(island.size().height).toBe(70);
    island.document.visibilityState = "hidden";
    island.documentListeners.get("visibilitychange")?.();
    expect(island.elements.get("island")?.style.visibility).toBe("hidden");
    island.document.visibilityState = "visible";
    island.receive(islandState(41, "starting"));
    expect(island.elements.get("island")?.style.visibility).toBe("");
    expect(island.size()).toEqual({ width: 180, height: 40 });
  });

  it("S.10 uses the same numbers as the native window and the styles", () => {
    const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
    const dictation = config.app.windows.find((window: { label: string }) => window.label === "dictation");
    expect([dictation.width, dictation.height]).toEqual([PILL.windowWidth, PILL.windowHeight]);
    const windows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
    expect(windows).toContain(`pub const ISLAND_WINDOW_WIDTH: f64 = ${PILL.windowWidth}.0;`);
    expect(windows).toContain(`pub const ISLAND_WINDOW_HEIGHT: f64 = ${PILL.windowHeight}.0;`);
    const largest = pillSize({ textWidth: 390, textLines: 40, rowWidth: 0 });
    expect(largest).toEqual({ width: PILL.maxWidth, height: 133, lines: 4, scrolled: true });
    // The shadow ends inside the window on every side.
    expect(PILL.windowWidth - largest.width).toBeGreaterThanOrEqual(16);
    expect(PILL.windowHeight - largest.height - PILL.bottomGap).toBeGreaterThanOrEqual(8);
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    const pill = styles.match(/\.dictation-island \.island\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(pill).toMatch(/width:\s*180px/);
    expect(pill).toMatch(/height:\s*40px/);
    expect(pill).toMatch(/bottom:\s*8px/);
    const words = styles.match(/\.island-transcript\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(words).toMatch(new RegExp(`line-height:\\s*${PILL.lineHeight}px`));
    expect(words).toMatch(new RegExp(`margin:\\s*${PILL.textTop}px 0 0`));
    expect(styles).toMatch(new RegExp(`\\.island-bottom\\s*\\{[^}]*height:\\s*${PILL.rowHeight - 2}px`));
  });

  it("S.11 grows with a short calm curve and no motion for reduced-motion users", () => {
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    const pill = styles.match(/\.dictation-island \.island\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(pill).toMatch(/transition:\s*width var\(--pill-motion\) var\(--pill-curve\),\s*height var\(--pill-motion\) var\(--pill-curve\)/);
    const duration = Number(pill.match(/--pill-motion:\s*(\d+)ms/)?.[1]);
    expect(duration).toBeGreaterThanOrEqual(120);
    expect(duration).toBeLessThanOrEqual(240);
    // Every control point inside 0..1: decelerates and never overshoots.
    const curve = pill.match(/--pill-curve:\s*cubic-bezier\(([^)]*)\)/)?.[1]?.split(",").map(Number) ?? [];
    expect(curve).toHaveLength(4);
    for (const value of curve) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(styles).toMatch(/\.dictation-island \.island\.no-motion\s*\{[^}]*transition:\s*none/);
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*\.dictation-island \.island\s*\{[^}]*transition:\s*none/);
  });
});

describe("dictation settings", () => {
  it("saves shortcut and duration atomically and restores controls after failure", async () => {
    const ids = [
      "check-key", "dictation-key", "dictation-shortcut", "dictation-max-duration", "dictation-enabled", "dictation-switch-problem",
      "dictation-problem", "duration-problem", "check-problem", "reset-shortcuts", "check-as-you-type",
      "disabled-programs", "disabled-programs-error", "permissions", "accessibility-problem",
      "accessibility-row", "accessibility-about", "accessibility-about-text", "accessibility-allowed", "microphone", "microphone-problem", "microphone-about",
      "microphone-row", "microphone-allowed", "microphone-not-asked", "key-live", "window-status",
      "general-main", "change-check-key", "check-waiting",
      "advanced", "server", "copy-server", "learning-journal", "export-learning-journal", "import-learning-journal",
      "learning-journal-status", "learning-import-confirmation", "learning-import-confirm", "learning-import-cancel",
      "forget-texts", "forget-texts-confirmation", "forget-texts-confirm", "forget-texts-cancel", "open-editor",
      "version", "check-as-you-type-note", "extension-link", "open-practice",
      "copy-signin-link", "practice-status", "signin-link-error",
      "copy-version",
      "check-languages", "check-languages-error", "keep-secrets", "keep-secrets-problem",
      "login-row", "open-at-login", "login-toggle", "login-problem", "updates-row", "updates-note", "updates-error",
      "appearance", "appearance-problem", "dictation-about", "dictation-about-text", "dictation-length",
      "dictionary-form", "dictionary-word", "dictionary-words", "dictionary-empty", "dictionary-problem",
      "check-for-updates", "open-help", "report-problem", "help-error", "show-logs", "logs-error",
    ];
    const elements = new Map(ids.map((id) => [id, mockElement()]));
    const looks = ["system", "light", "dark"].map((value) => ({ value, checked: false }));
    Object.assign(elements.get("appearance")!, { querySelectorAll: () => looks });
    let accessPlace = "after";
    Object.assign(elements.get("general-main")!, {
      before: () => { accessPlace = "before"; }, after: () => { accessPlace = "after"; },
    });
    elements.get("dictation-shortcut")!.options = ["rightCommand", "rightOption", "rightControl", "custom", "off"].map((value) => ({
      value: value === "custom" ? value : value[0].toUpperCase() + value.slice(1),
      disabled: false,
      hidden: false,
    }));

    const overview = (shortcut: string, duration: 5 | 15 | 30) => ({
      settings: {
        serverUrl: "https://gloss.li", checkShortcut: "Control+Alt+G", dictationShortcut: shortcut,
        dictationMaxDurationMinutes: duration, checkAsYouType: false,
      },
      account: {
        signedIn: true, displayName: "Learner", accessMode: "byok", aiEnabled: true, checks: null,
        dictationSeconds: null, notice: null, remembered: true, shortcutPressed: false,
      },
      os: "macos", accessibility: "granted", microphone: "granted", shortcutError: null, inputMonitoring: "on", version: "1.0.0",
    });
    const dots: Record<string, boolean> = {};
    const row = (id: string) => (elements.get(id) as unknown as { innerHTML?: string }).innerHTML ?? "";
    const press = (id: string) => elements.get(id)!.dispatch("click", { target: { closest: () => ({}) } });
    let current = overview("RightCommand", 15);
    let failNextSave = false;
    let overviewHandler: ((value: ReturnType<typeof overview>) => void) | undefined;
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const source = readFileSync("desktop/src/settings.ts", "utf8")
      .replace(/^import .* from "\.\/bridge";\n/m, "")
      .replace(/^import .* from "\.\/checker";\n/m, "")
      .replace(/^import \{ renderDisabledPrograms \} from "\.\/disabled-programs";\n/m, "")
      .replace(/^import \{ aiApi \} from "\.\/ai-api";\n/m, "")
      .replace(/^import \{ renderCheckLanguages \} from "\.\/check-languages";\n/m, "")
      .replace(/^import \{\n[\s\S]*?\} from "\.\/learning-journal";\n/m, "")
      .replace(/^import \{[^}]*\} from "\.\/general-view";\n/m, "")
      .replace(/^import .* from "\.\/login-switch";\n/m, "")
      .replace(/^import .* from "\.\/dictionary-page";\n/m, "")
      .replace(/^import .* from "\.\/section-dots";\n/m, "")
      .replace(/^import .* from "\.\/tips";\n/m, "")
      .replace(/^import .* from "[^"]*\/status-line";\n/m, "")
      .replace(/^import type \{ Overview \} from "\.\/types";\n/m, "")
      .replace(/^import type \{ ForgetTextsResponse \} from "[^"]+";\n/m, "")
      .replaceAll("import.meta.url", '"http://localhost"');
    runInNewContext(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
      byId: (id: string) => elements.get(id),
      automaticCheck: undefined,
      windowNotice, shortcutProblemRows, statusLineFor, statusRowHtml,
      markSection: (section: string, problem: boolean) => { dots[section] = problem; },
      checkAsYouTypeNote: () => "",
      updateNote: () => "",
      createDictionaryPage: () => ({ refresh: async () => undefined, show: () => undefined }),
      createLoginSwitch: () => ({ refresh: async () => undefined }),
      extensionLinkLabel: () => "",
      accessLine, accessSectionTip: () => "",
      permissionView,
      installTips: () => undefined,
      versionLine: () => "", versionDetails: () => "",
      renderDisabledPrograms: () => undefined,
      renderCheckLanguages: () => undefined,
      aiApi: { checkLanguages: async () => ({ languages: ["en"] }) },
      learningJournalExportFailureMessage: () => "Export failed.",
      learningJournalExportMessage: () => "Saved.",
      learningJournalImportFailureMessage: () => "Import failed.",
      learningJournalImportMessage: () => "Imported.",
      errorMessage: (failure: unknown) => typeof failure === "string" ? failure : "Failed",
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "get_overview" || command === "refresh_account") return current;
        if (command === "save_dictation_settings") {
          if (failNextSave) {
            failNextSave = false;
            throw "Could not save settings.";
          }
          current = overview(String(args?.dictation), Number(args?.maxDurationMinutes) as 5 | 15 | 30);
          return current;
        }
        return current;
      },
      listen: async (name: string, handler: (value: ReturnType<typeof overview>) => void) => {
        if (name === "overview") overviewHandler = handler;
        return () => undefined;
      },
      window: { addEventListener() {} },
      document: { createElement: () => mockElement(), addEventListener() {} },
    });
    await flushMicrotasks();
    const shown = (id: string) => elements.get(id)?.getAttribute("hidden") === null;
    expect(shown("accessibility-row")).toBe(true);
    expect(shown("accessibility-allowed")).toBe(true);
    expect(shown("accessibility-problem")).toBe(false);
    expect(shown("microphone-allowed")).toBe(true);
    expect(shown("microphone-not-asked")).toBe(false);
    expect(shown("microphone")).toBe(false);
    expect(shown("microphone-problem")).toBe(false);
    expect(dots).toEqual({ general: false, shortcuts: false });
    // A missing permission: a red dot, "Off", "Allow" and one "?" in its row,
    // and the dot beside General.
    overviewHandler?.({ ...current, accessibility: "missing", microphone: "missing" });
    for (const id of ["accessibility-problem", "microphone-problem"]) {
      expect(shown(id)).toBe(true);
      expect(row(id)).toContain('data-severity="error"');
      expect(row(id)).toContain('<span class="st-text">Off</span>');
      expect(row(id)).toContain(">Allow</button>");
      expect(row(id).match(/class="q"/g)).toHaveLength(1);
    }
    expect(shown("microphone-row")).toBe(true);
    expect(shown("microphone-about")).toBe(false);
    expect(shown("accessibility-allowed")).toBe(false);
    expect(shown("window-status")).toBe(false);
    expect(dots.general).toBe(true);
    expect(accessPlace).toBe("before");
    expect(shown("check-waiting")).toBe(true);
    // A new version: the line at the bottom opens the page and asks nothing else.
    overviewHandler?.({ ...current, newVersion: "9.0.0" } as typeof current);
    expect(shown("window-status")).toBe(true);
    const before = calls.length;
    elements.get("window-status")!.dispatch("click", { target: { closest: () => ({ dataset: { statusAction: "open-update" } }) } });
    expect(calls.slice(before)).toEqual([{ command: "open_app_link", args: { link: "update" } }]);
    overviewHandler?.({ ...current, accessibility: "missing", microphone: "missing" });
    press("microphone-problem");
    expect(calls.filter((call) => call.command === "open_microphone_settings")).toHaveLength(1);
    press("accessibility-problem");
    expect(calls.filter((call) => call.command === "allow_access")).toHaveLength(1);
    // Access to a few apps is said in amber, never as "All apps", and leaves
    // no red dot: it can be the person's own choice.
    overviewHandler?.({ ...current, accessibility: "partial" });
    expect(row("accessibility-problem")).toContain('data-severity="warn"');
    expect(row("accessibility-problem")).toContain("Some apps");
    expect(shown("accessibility-allowed")).toBe(false);
    expect(dots.general).toBe(false);
    expect(accessPlace).toBe("after");
    expect(shown("check-waiting")).toBe(false);
    overviewHandler?.({ ...current, microphone: "notAsked" });
    expect(dots.general).toBe(false);
    expect(shown("microphone-problem")).toBe(false);
    expect(shown("microphone-not-asked")).toBe(true);
    expect(shown("microphone-about")).toBe(true);
    // An older app sends no microphone field: only the way to System Settings.
    const older: Partial<typeof current> = { ...current };
    delete older.microphone;
    overviewHandler?.(older as typeof current);
    expect(shown("microphone")).toBe(true);
    expect(shown("microphone-allowed")).toBe(false);
    // Keys another app holds: said beside the shortcut, and beside Shortcuts.
    overviewHandler?.({ ...current, shortcutError: "That shortcut is already used by another app. Choose a different one." } as never);
    expect(row("check-problem")).toContain("Not working");
    expect(row("check-problem")).toContain("already used by another app");
    // One "Change" in the row, not two.
    expect(shown("change-check-key")).toBe(false);
    expect(shown("dictation-problem")).toBe(false);
    expect(dots.shortcuts).toBe(true);
    // Only what has no row of its own goes to the bottom of the window.
    overviewHandler?.({ ...current, account: { ...current.account, notice: "Update gloss for Mac." } } as never);
    expect(shown("window-status")).toBe(true);
    expect(row("window-status")).toContain("Update gloss for Mac");
    expect(dots).toEqual({ general: false, shortcuts: false });
    overviewHandler?.(current);
    expect(shown("window-status")).toBe(false);

    const shortcut = elements.get("dictation-shortcut")!;
    shortcut.value = "RightOption";
    failNextSave = true;
    shortcut.dispatch("change");
    await flushMicrotasks();
    expect(calls).toContainEqual({
      command: "save_dictation_settings", args: { dictation: "RightOption", maxDurationMinutes: 15 },
    });
    expect(shortcut.value).toBe("RightCommand");
    expect(row("dictation-problem")).toContain('data-severity="warn"');
    expect(row("dictation-problem")).toContain("Not saved");
    expect(row("dictation-problem")).toContain("Could not save settings.");
    expect(shown("duration-problem")).toBe(false);
    press("dictation-problem");
    await flushMicrotasks();
    expect(calls.filter((call) => call.command === "save_dictation_settings")).toHaveLength(2);
    expect(shown("dictation-problem")).toBe(false);
    expect(shortcut.value).toBe("RightOption");

    const duration = elements.get("dictation-max-duration")!;
    duration.value = "30";
    duration.dispatch("change");
    await flushMicrotasks();
    expect(calls).toContainEqual({
      command: "save_dictation_settings", args: { dictation: "RightOption", maxDurationMinutes: 30 },
    });
    expect(duration.value).toBe("30");

    // Off: nothing to record or limit, nobody is asked for the
    // microphone, and no red dot stays for it.
    expect(shown("dictation-length")).toBe(true);
    const enabled = elements.get("dictation-enabled")!;
    expect(enabled.checked).toBe(true);
    shortcut.value = "Off";
    shortcut.dispatch("change");
    await flushMicrotasks();
    expect(calls).toContainEqual({
      command: "save_dictation_settings", args: { dictation: "Off", maxDurationMinutes: 30 },
    });
    expect(shortcut.value).toBe("Off");
    expect(shown("dictation-length")).toBe(false);
    expect(elements.get("dictation-key")!.hidden).toBe(true);
    expect(enabled.checked).toBe(false);
    overviewHandler?.({ ...current, microphone: "missing" });
    expect(shown("microphone-row")).toBe(false);
    expect(shown("microphone-problem")).toBe(false);
    expect(dots.general).toBe(false);
    overviewHandler?.({ ...current, accessibility: "missing" });
    expect(row("accessibility-problem")).not.toContain("dictation key");
    // Resetting brings the key and its rows back.
    elements.get("reset-shortcuts")!.dispatch("click");
    await flushMicrotasks();
    expect(calls).toContainEqual({ command: "save_shortcuts", args: { check: "Control+Alt+G", dictation: "RightCommand" } });

    // Appearance: the choice goes to the app, and the saved one shows.
    elements.get("appearance")!.dispatch("change", { target: { value: "dark" } });
    await flushMicrotasks();
    expect(calls).toContainEqual({ command: "set_appearance", args: { appearance: "dark" } });
    overviewHandler?.({ ...current, settings: { ...current.settings, appearance: "dark" } } as never);
    expect(looks.map((look) => look.checked)).toEqual([false, false, true]);
  });
});

it("configures the island as non-focusing, scoped, bundled, and resizable to real work areas", () => {
  const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
  const island = config.app.windows.find((window: { label: string }) => window.label === "dictation");
  expect(island).toMatchObject({ width: 440, height: 152, focus: false, focusable: false, transparent: true, alwaysOnTop: true, visibleOnAllWorkspaces: true, acceptFirstMouse: true, shadow: false });
  expect(island).not.toHaveProperty("minWidth");
  expect(island).not.toHaveProperty("minHeight");
  expect(readFileSync("desktop/src-tauri/Cargo.toml", "utf8")).not.toContain("macos-private-api");

  const capability = JSON.parse(readFileSync("desktop/src-tauri/capabilities/dictation.json", "utf8"));
  expect(capability.windows).toContain("dictation");
  expect(readFileSync("desktop/vite.config.js", "utf8")).toContain('dictation: page("dictation")');
  const islandHtml = readFileSync("desktop/dictation.html", "utf8");
  expect(islandHtml).toContain('id="island-stop"');
  expect(islandHtml).toContain('id="island-cancel"');
  expect(islandHtml).not.toContain('id="island-copy"');
  expect(islandHtml).toContain('id="island-own-uses"');
  const islandStyles = readFileSync("desktop/src/styles.css", "utf8");
  expect(islandStyles).toContain(".island-own-uses");
  expect(islandHtml.toLowerCase()).not.toContain("language");
  const settingsHtml = readFileSync("desktop/settings.html", "utf8");
  for (const value of ["RightCommand", "RightOption", "RightControl", "5", "15", "30", "custom"]) {
    expect(settingsHtml).toContain(`value="${value}"`);
  }
  const rustWindows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
  expect(rustWindows).toContain("window.set_size(LogicalSize::new(frame.logical_size.0, frame.logical_size.1))");
    expect(rustWindows).toContain("island_logical_size((1600, 1000), 2.0), (440.0, 152.0)");
    expect(rustWindows).toContain("island_logical_size((160, 100), 1.0), (160.0, 100.0)");
  const frontend = readFileSync("desktop/src/island.ts", "utf8");
  expect(frontend).toContain("getCurrentWebviewWindow()");
  expect(frontend).toContain("activeWindow.listen<IslandState>");
  expect(frontend).not.toContain("event.listen(");
  expect(frontend).not.toContain("setFocus");
  const rustIsland = readFileSync("desktop/src-tauri/src/island.rs", "utf8");
  expect(rustIsland).toContain("UI_FLUSH_PENDING.swap(true, Ordering::AcqRel)");
  expect(rustIsland).toContain("UI_FLUSH_PENDING.store(false, Ordering::Release)");
  expect(rustIsland).toMatch(/scheduler\s*\.run_on_main_thread/);
  expect(rustIsland).toContain("else if store.window_hide_pending && store.terminal");

  const macos = readFileSync("desktop/src-tauri/src/platform/macos.rs", "utf8");
  expect(macos).toContain("const APP_ICON_EDGE_PX: usize = 64;");
  expect(macos).toContain("const MAX_APP_ICON_PNG_BYTES: usize = 160 * 1024;");
  expect(macos.indexOf("image.drawInRect_fromRect_operation_fraction")).toBeLessThan(
    macos.indexOf("bitmap.representationUsingType_properties"),
  );
  expect(macos).toContain("if bytes.is_empty() || bytes.len() > MAX_APP_ICON_PNG_BYTES");
});
