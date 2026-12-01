import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { formatDuration, reduceIslandState, type IslandPhase, type IslandState } from "../desktop/src/island-state";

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

async function createIslandHarness() {
  const ids = [
    "island", "app-icon", "app-icon-fallback", "island-status", "island-bottom", "island-recording-meta", "island-elapsed",
    "island-limit", "island-wave", "island-own-uses", "island-transcript", "island-actions", "island-stop", "island-cancel", "island-settings",
  ];
  const elements = new Map(ids.map((id) => [id, mockElement()]));
  const bars = Array.from({ length: 5 }, mockElement);
  const body = { dataset: {} as Record<string, string> };
  let eventHandler: ((event: { payload: IslandState }) => void) | undefined;
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const api = {
    core: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return command === "dictation_island_state" ? null : undefined;
      },
    },
    webviewWindow: {
      getCurrentWebviewWindow: () => ({
        listen: async (name: string, handler: (event: { payload: IslandState }) => void) => {
          if (name !== "dictation-island-state") throw new Error(`Unexpected event ${name}`);
          eventHandler = handler;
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
    byId: (id: string) => elements.get(id),
    formatDuration,
    reduceIslandState,
    todayWordsLine: islandStateModule.todayWordsLine,
    window: { __TAURI__: api },
    document: { body, querySelectorAll: () => bars },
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
    timers,
    receive(state: IslandState) {
      if (!eventHandler) throw new Error("Dictation island event listener was not installed.");
      eventHandler({ payload: state });
    },
  };
}

describe("dictation island states", () => {
  it("D.1 shows only the receiving app icon, elapsed time, live level, and interim words while recording", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(1, "recording", {
      appIcon: "data:image/png;base64,abc", text: "private partial transcript", level: 0.8, elapsedMs: 4000,
    }));

    expect(island.body.dataset.phase).toBe("recording");
    expect(island.elements.get("app-icon")?.hidden).toBe(false);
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
    expect(island.elements.get("island-status")?.textContent).toBe("Copied. Press ⌘V to paste.");
    expect(island.elements.get("island-actions")?.getAttribute("aria-hidden")).toBe("true");
    expect(island.timers.at(-1)?.delay).toBe(2500);
    island.timers.at(-1)?.callback();
    await flushMicrotasks();
    expect(island.calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 4 } });
    expect(island.calls).not.toContainEqual(expect.objectContaining({ command: "copy_dictation_text" }));
  });

  it("D.5 replaces raw errors with one safe line and opens only a relevant setting", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(5, "error", { text: "Microphone permission is denied" }));
    expect(island.elements.get("island-status")?.textContent).toBe("Allow microphone access.");
    expect(island.elements.get("island-settings")?.hidden).toBe(false);
    expect(island.elements.get("island-settings")?.textContent).toBe("Open settings");
    island.elements.get("island-settings")?.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_microphone_settings", args: undefined });
    expect(island.timers.at(-1)?.delay).toBe(8000);

    island.receive(islandState(6, "error", { text: "Add the provider key in gloss Settings, Providers." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Check your dictation settings.");
    island.elements.get("island-settings")?.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_settings_page", args: { page: "providers" } });
    island.receive(islandState(7, "error", { text: "Choose a model in gloss Settings, Models." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Choose a dictation model.");
    island.elements.get("island-settings")?.dispatch("click");
    expect(island.calls).toContainEqual({ command: "open_settings_page", args: { page: "models" } });
    island.receive(islandState(8, "error", { text: "Can't reach the gloss server. Check your connection and try again." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Check your connection and try again.");
    expect(island.elements.get("island-settings")?.hidden).toBe(true);
    island.receive(islandState(9, "error", { text: "The clipboard is not available." }));
    expect(island.elements.get("island-status")?.textContent).toBe("Couldn't copy dictation.");
    expect(island.elements.get("island-settings")?.hidden).toBe(true);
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
    expect(island.elements.get("island-status")?.textContent).toBe("Check your connection and try again.");
  });

  it("D.5c keeps one pill size while the words come in", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(6, "recording", { text: "Hello, this is a live dictation test." }));
    const twelveLines = Array.from({ length: 12 }, (_, index) => `line ${index} with several words`).join("\n");
    island.receive(islandState(6, "recording", { text: twelveLines }));
    expect(island.calls.some((call) => call.command === "fit_dictation_island")).toBe(false);
  });

  it("P.1 keeps one bottom row with the mark, timer, level and hover buttons under the text", async () => {
    const html = readFileSync("desktop/dictation.html", "utf8");
    const order = ["island-transcript", "island-bottom", "app-icon", "island-recording-meta", "island-actions", "island-stop", "island-cancel"];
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
    expect(styles).toMatch(/\.dictation-island \.island\s*\{[^}]*inset:\s*8px/);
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
    expect(dictation).toMatchObject({ width: 420, height: 156, focus: false, focusable: false, transparent: true, alwaysOnTop: true, shadow: false });
    expect(styles).toContain("color-scheme: light dark");
    expect(styles).toMatch(/@media \(prefers-color-scheme: dark\)[\s\S]*?\.dictation-island/);
    expect(windows).toContain("island_logical_size((1600, 1000), 2.0), (420.0, 156.0)");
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
    const transcript = island.elements.get("island-transcript")!;
    expect(transcript.hidden).toBe(false);
    expect(transcript.textContent).toBe("Today: thorough · vivid");
    expect(transcript.classList.contains("today-words")).toBe(true);
  });

  it("renders Today as plain text even when a word looks like markup", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(20, "starting", {
      todayWords: [{ text: "<b>aloha</b>", usedToday: false }, { text: "vivid", usedToday: false }],
    }));
    const transcript = island.elements.get("island-transcript")!;
    expect(transcript.hidden).toBe(false);
    expect(transcript.textContent).toBe("Today: <b>aloha</b> · vivid");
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
      expect(island.elements.get("island-transcript")?.hidden).toBe(true);
      expect(island.elements.get("island-transcript")?.textContent).toBe("");
    }
    const island = await createIslandHarness();
    island.receive(islandState(22, "recording", {
      text: "hello", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("hello");
    expect(island.elements.get("island-transcript")?.classList.contains("today-words")).toBe(false);
  });

  it("never shows Today in processing or terminal phases", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(23, "processing", {
      todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
    island.receive(islandState(23, "copied", {
      text: "done", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
  });

  it("refreshes Today during recording and never returns after speech", async () => {
    const island = await createIslandHarness();
    island.receive(islandState(24, "starting", {
      todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("Today: thorough");
    island.receive(islandState(24, "recording", {
      todayWords: [{ text: "thorough", usedToday: false }, { text: "vivid", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("Today: thorough · vivid");
    island.receive(islandState(24, "recording", {
      text: "hello", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.textContent).toBe("hello");
    island.receive(islandState(24, "recording", {
      text: "", todayWords: [{ text: "thorough", usedToday: false }],
    }));
    expect(island.elements.get("island-transcript")?.hidden).toBe(true);
  });

  it("tames long phrases and keeps Today on one muted line", async () => {
    const { todayWordsLine } = await import("../desktop/src/island-state");
    expect(todayWordsLine([{ text: "a  very\nlong   phrase", usedToday: false }])).toBe("Today: a very long phrase");
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    expect(styles).toMatch(/\.island-transcript\.today-words\s*\{[^}]*white-space:\s*nowrap/);
    expect(styles).toMatch(/\.island-transcript\.today-words\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(styles).toMatch(/\.dictation-island \.island\s*\{[^}]*inset:\s*8px/);
  });

  it("styles Today as a quiet reminder, distinct from live speech", () => {
    const styles = readFileSync("desktop/src/styles.css", "utf8");
    const today = styles.match(/\.island-transcript\.today-words\s*\{([^}]*)\}/)?.[1] ?? "";
    const interim = styles.match(/\.island-transcript\.interim\s*\{([^}]*)\}/)?.[1] ?? "";
    // Fails on the old same-style rule: Today must not read as live words.
    expect(today).toMatch(/color:\s*var\(--accent-strong\)/);
    expect(today).not.toMatch(/var\(--ink-muted\)/);
    expect(today).toMatch(/font-size:\s*0\.80rem/);
    expect(today).toMatch(/font-weight:\s*500/);
    expect(interim).toMatch(/color:\s*var\(--ink-muted\)/);
    expect(interim).not.toMatch(/font-size:\s*0\.80rem/);
    // Same line, same pill geometry, still ellipsized.
    expect(today).toMatch(/white-space:\s*nowrap/);
    expect(today).toMatch(/text-overflow:\s*ellipsis/);
    expect(styles).not.toMatch(/\.island-transcript\.today-words\s*\{[^}]*(?:width|height|padding|margin)/);
  });
});

describe("dictation settings", () => {
  it("saves shortcut and duration atomically and restores controls after failure", async () => {
    const ids = [
      "check-key", "dictation-key", "dictation-shortcut", "dictation-max-duration", "dictation-limit",
      "dictation-error", "dictation-byok-note", "reset-shortcuts", "shortcut-error", "check-as-you-type",
      "disabled-programs", "disabled-programs-error", "accessibility", "accessibility-status", "microphone", "key-live", "status",
      "advanced", "server-form", "server", "learning-journal", "export-learning-journal", "import-learning-journal",
      "learning-journal-status", "learning-import-confirmation", "learning-import-confirm", "learning-import-cancel",
      "server-error", "open-editor", "version",
    ];
    const elements = new Map(ids.map((id) => [id, mockElement()]));
    elements.get("dictation-shortcut")!.options = ["rightCommand", "rightOption", "rightControl", "custom"].map((value) => ({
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
      os: "macos", accessibility: "granted", shortcutError: null, inputMonitoring: "on", version: "1.0.0",
    });
    let current = overview("RightCommand", 15);
    let failNextSave = false;
    let overviewHandler: ((value: ReturnType<typeof overview>) => void) | undefined;
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const source = readFileSync("desktop/src/settings.ts", "utf8")
      .replace(/^import .* from "\.\/bridge";\n/m, "")
      .replace(/^import \{ accessibilityStatus as permissionStatusFor \} from "\.\/accessibility-status";\n/m, "")
      .replace(/^import \{ renderDisabledPrograms \} from "\.\/disabled-programs";\n/m, "")
      .replace(/^import \{\n[\s\S]*?\} from "\.\/learning-journal";\n/m, "")
      .replace(/^import \{ remaining, type Overview \} from "\.\/types";\n/m, "")
      .replaceAll("import.meta.url", '"http://localhost"');
    runInNewContext(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
      byId: (id: string) => elements.get(id),
      permissionStatusFor: (permission: string) => ({
        label: permission === "granted" ? "On" : "Off",
        state: permission === "granted" ? "on" : "off",
      }),
      remaining: () => null,
      renderDisabledPrograms: () => undefined,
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
      document: { createElement: () => mockElement() },
    });
    await flushMicrotasks();
    expect(elements.get("accessibility-status")?.textContent).toBe("On");
    expect(elements.get("accessibility-status")?.dataset.state).toBe("on");
    overviewHandler?.({ ...current, accessibility: "missing" });
    expect(elements.get("accessibility-status")?.textContent).toBe("Off");
    expect(elements.get("accessibility-status")?.dataset.state).toBe("off");

    const shortcut = elements.get("dictation-shortcut")!;
    shortcut.value = "RightOption";
    failNextSave = true;
    shortcut.dispatch("change");
    await flushMicrotasks();
    expect(calls).toContainEqual({
      command: "save_dictation_settings", args: { dictation: "RightOption", maxDurationMinutes: 15 },
    });
    expect(shortcut.value).toBe("RightCommand");
    expect(elements.get("dictation-error")?.textContent).toBe("Could not save settings.");

    const duration = elements.get("dictation-max-duration")!;
    duration.value = "30";
    duration.dispatch("change");
    await flushMicrotasks();
    expect(calls).toContainEqual({
      command: "save_dictation_settings", args: { dictation: "RightCommand", maxDurationMinutes: 30 },
    });
    expect(duration.value).toBe("30");
    expect(elements.get("dictation-byok-note")?.hidden).toBe(false);
  });
});

it("configures the island as non-focusing, scoped, bundled, and resizable to real work areas", () => {
  const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
  const island = config.app.windows.find((window: { label: string }) => window.label === "dictation");
  expect(island).toMatchObject({ width: 420, height: 156, focus: false, focusable: false, transparent: true, alwaysOnTop: true, visibleOnAllWorkspaces: true, acceptFirstMouse: true, shadow: false });
  expect(island).not.toHaveProperty("minWidth");
  expect(island).not.toHaveProperty("minHeight");
  expect(readFileSync("desktop/src-tauri/Cargo.toml", "utf8")).not.toContain("macos-private-api");

  const capability = JSON.parse(readFileSync("desktop/src-tauri/capabilities/default.json", "utf8"));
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
  expect(settingsHtml).toContain("Recognize after stopping");
  const rustWindows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
  expect(rustWindows).toContain("window.set_size(LogicalSize::new(logical_width, logical_height))");
    expect(rustWindows).toContain("island_logical_size((1600, 1000), 2.0), (420.0, 156.0)");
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
