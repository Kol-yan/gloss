import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { reduceIslandState, type IslandPhase, type IslandState } from "../desktop/src/island-state";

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
  const attributes = new Set<string>();
  let currentText = "";
  let textContentWrites = 0;
  let currentScrollTop = 0;
  let scrollTopWrites = 0;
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
    classList: { add() {}, remove() {} },
    options: [] as Array<{ value: string; disabled: boolean; hidden: boolean }>,
    get scrollTop() { return currentScrollTop; },
    set scrollTop(value: number) { currentScrollTop = value; scrollTopWrites += 1; },
    get scrollTopWrites() { return scrollTopWrites; },
    scrollHeight: 0,
    children: [] as unknown[],
    listeners,
    addEventListener(name: string, callback: (event?: unknown) => void) { listeners.set(name, callback); },
    dispatch(name: string, event?: unknown) { listeners.get(name)?.(event); },
    removeAttribute(name: string) { attributes.delete(name); },
    setAttribute(name: string) { attributes.add(name); },
    toggleAttribute(name: string, force?: boolean) {
      if (force) attributes.add(name);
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
    const ready = islandState(4, "ready", { text: "final words" });

    expect(reduceIslandState(null, starting)).toBe(starting);
    expect(reduceIslandState(starting, recording)).toBe(recording);
    expect(reduceIslandState(recording, islandState(4, "starting"))).toBe(recording);
    expect(reduceIslandState(processing, recording)).toBe(processing);
    expect(reduceIslandState(processing, ready)).toBe(ready);
    expect(reduceIslandState(ready, islandState(4, "recording", { text: "late" }))).toBe(ready);
    expect(reduceIslandState(ready, islandState(3, "ready", { text: "old" }))).toBe(ready);
    expect(reduceIslandState(ready, islandState(5, "starting"))).toMatchObject({ recordingId: 5, phase: "starting" });
    expect(reduceIslandState(null, islandState(0, "starting"))).toBeNull();
  });

  it("renders every phase, handles explicit actions, scopes events to the island, and fences the initial snapshot", async () => {
    const ids = [
      "app-icon", "app-icon-fallback", "app-name", "island-status", "island-mode", "island-recording-meta",
      "island-own-uses", "island-elapsed", "island-limit", "island-wave", "island-transcript", "island-copy-error",
      "island-stop", "island-cancel", "island-copy", "island-mic-settings", "island-close",
    ];
    const elements = new Map(ids.map((id) => [id, mockElement()]));
    const bars = Array.from({ length: 5 }, mockElement);
    const body = { dataset: {} as Record<string, string> };
    let eventHandler: ((event: { payload: IslandState }) => void) | undefined;
    let resolveListener!: () => void;
    let resolveSnapshot!: (state: IslandState | null) => void;
    const snapshot = new Promise<IslandState | null>((resolve) => { resolveSnapshot = resolve; });
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const timerDelays: number[] = [];
    const api = {
      core: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          return command === "dictation_island_state" ? snapshot : undefined;
        },
      },
      webviewWindow: {
        getCurrentWebviewWindow: () => ({
          listen: (name: string, handler: (event: { payload: IslandState }) => void) => {
            expect(name).toBe("dictation-island-state");
            eventHandler = handler;
            return new Promise((resolve) => { resolveListener = () => resolve(() => undefined); });
          },
        }),
      },
    };
    const source = readFileSync("desktop/src/island.ts", "utf8")
      .replace(/^import .* from "\.\/bridge";\n/m, "")
      .replace(/^import .* from "\.\/island-state";\n/m, "");
    runInNewContext(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
      byId: (id: string) => elements.get(id),
      errorMessage: (failure: unknown) => typeof failure === "string" ? failure : "Failed",
      formatDuration: (ms: number) => `t${ms}`,
      lastTranscriptLines: (text: string) => text.split(/\r?\n/).slice(-3).join("\n"),
      reduceIslandState,
      window: { __TAURI__: api },
      document: {
        body,
        querySelectorAll: () => bars,
      },
      setTimeout: (_callback: () => void, delay: number) => { timerDelays.push(delay); return timerDelays.length; },
      clearTimeout: () => undefined,
    });

    const receive = (state: IslandState) => eventHandler!({ payload: state });
    expect(calls).toHaveLength(0);
    receive(islandState(0, "starting"));
    expect(body.dataset.phase).toBeUndefined();
    receive(islandState(1, "starting", { appIcon: "data:image/png;base64,abc" }));
    expect(body.dataset.phase).toBe("starting");
    expect(elements.get("island-status")?.textContent).toBe("Starting microphone…");
    expect(elements.get("island-cancel")?.hidden).toBe(false);
    expect(elements.get("island-stop")?.hidden).toBe(true);
    expect(elements.get("app-icon")?.hidden).toBe(false);
    resolveListener();
    await flushMicrotasks();
    expect(calls[0]?.command).toBe("dictation_island_state");

    receive(islandState(1, "recording", { text: "first\nsecond\nthird\nfourth", level: 0.8, elapsedMs: 4000 }));
    expect(body.dataset.phase).toBe("recording");
    expect(elements.get("island-status")?.textContent).toBe("Listening");
    expect(elements.get("island-transcript")?.textContent).toBe("second\nthird\nfourth");
    expect(elements.get("island-wave")?.hidden).toBe(false);
    expect(elements.get("island-stop")?.hidden).toBe(false);
    const transcript = elements.get("island-transcript")!;
    const transcriptWrites = transcript.textContentWrites;
    const scrollWrites = transcript.scrollTopWrites;
    receive(islandState(1, "recording", { text: "first\nsecond\nthird\nfourth", level: 0.9, elapsedMs: 4020 }));
    expect(transcript.textContentWrites).toBe(transcriptWrites);
    expect(transcript.scrollTopWrites).toBe(scrollWrites);
    elements.get("island-stop")?.dispatch("click");

    receive(islandState(1, "processing", { text: "partial", mode: "afterStop" }));
    expect(elements.get("island-status")?.textContent).toBe("Recognizing speech…");
    expect(elements.get("island-mode")?.textContent).toBe("Recognize after stopping");
    elements.get("island-cancel")?.dispatch("click");
    expect(calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 1 } });
    receive(islandState(1, "cancelled"));

    receive(islandState(2, "ready", { text: "final transcript" }));
    expect(elements.get("island-copy")?.hidden).toBe(false);
    elements.get("island-copy")?.dispatch("click");
    await flushMicrotasks();
    expect(elements.get("island-status")?.textContent).toBe("Copied");
    expect(calls).toContainEqual({ command: "copy_dictation_text", args: { recordingId: 2 } });

    receive(islandState(2, "recording", { text: "late text" }));
    expect(elements.get("island-status")?.textContent).toBe("Copied");
    expect(body.dataset.phase).toBe("ready");
    receive(islandState(3, "error", { text: "Microphone unavailable" }));
    expect(elements.get("island-status")?.textContent).toBe("Microphone unavailable");
    expect(elements.get("island-mic-settings")?.hidden).toBe(false);
    expect(elements.get("island-cancel")?.hidden).toBe(true);
    elements.get("island-mic-settings")?.dispatch("click");
    expect(calls).toContainEqual({ command: "open_microphone_settings", args: undefined });
    receive(islandState(4, "cancelled"));
    expect(elements.get("island-status")?.textContent).toBe("Cancelled");
    receive(islandState(5, "inserted", {
      countedWords: [
        { word: "thorough", useCount: 1 },
        { word: "bottleneck", useCount: 2 },
        { word: "third", useCount: 1 },
      ],
    }));
    expect(elements.get("island-status")?.textContent).toBe("Inserted");
    expect(elements.get("island-own-uses")?.hidden).toBe(false);
    expect(elements.get("island-own-uses")?.textContent).toBe(
      "✓ thorough · your own use, 1 of 2\n✓ bottleneck · your own use, 2 of 2",
    );
    expect(elements.get("island-own-uses")?.textContent?.split("\n")).toHaveLength(2);
    expect(timerDelays.at(-1)).toBe(2000);
    elements.get("island-close")?.dispatch("click");
    expect(calls).toContainEqual({ command: "dismiss_dictation_island", args: { recordingId: 5 } });
    receive(islandState(6, "inserted"));
    expect(elements.get("island-own-uses")?.hidden).toBe(true);
    expect(elements.get("island-own-uses")?.textContent).toBe("");
    expect(timerDelays.at(-1)).toBe(1100);
    receive(islandState(4, "ready", { text: "old result" }));
    expect(body.dataset.phase).toBe("inserted");

    resolveSnapshot(islandState(6, "starting"));
    await flushMicrotasks();
    expect(body.dataset.phase).toBe("inserted");
    expect(calls.map(({ command }) => command)).toEqual(expect.arrayContaining([
      "dictation_island_state", "stop_dictation", "dismiss_dictation_island", "copy_dictation_text",
    ]));

    const setupMessages = [
      "Add the provider key in gloss Settings, Providers.",
      "Choose a model in gloss Settings, Models.",
      "Check the provider key in gloss Settings, Providers.",
    ];
    for (const [index, message] of setupMessages.entries()) {
      receive(islandState(7 + index, "error", { text: message }));
      expect(elements.get("island-status")?.textContent).toBe(message);
      expect(elements.get("island-mic-settings")?.hidden).toBe(true);
    }
  });
});

describe("dictation settings", () => {
  it("saves shortcut and duration atomically and restores controls after failure", async () => {
    const ids = [
      "check-key", "dictation-key", "dictation-shortcut", "dictation-max-duration", "dictation-limit",
      "dictation-error", "dictation-byok-note", "reset-shortcuts", "shortcut-error", "check-as-you-type",
      "disabled-programs", "disabled-programs-error", "accessibility", "accessibility-status", "microphone", "key-live", "status",
      "advanced", "server-form", "server",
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
  expect(island).toMatchObject({ focus: false, focusable: false, transparent: true, alwaysOnTop: true, visibleOnAllWorkspaces: true, acceptFirstMouse: true });
  expect(island).not.toHaveProperty("minWidth");
  expect(island).not.toHaveProperty("minHeight");
  expect(readFileSync("desktop/src-tauri/Cargo.toml", "utf8")).not.toContain("macos-private-api");

  const capability = JSON.parse(readFileSync("desktop/src-tauri/capabilities/default.json", "utf8"));
  expect(capability.windows).toContain("dictation");
  expect(readFileSync("desktop/vite.config.js", "utf8")).toContain('dictation: page("dictation")');
  const islandHtml = readFileSync("desktop/dictation.html", "utf8");
  expect(islandHtml).toContain('id="island-stop"');
  expect(islandHtml).toContain('id="island-cancel"');
  expect(islandHtml).toContain('id="island-copy"');
  expect(islandHtml).toContain('id="island-own-uses"');
  const islandStyles = readFileSync("desktop/src/styles.css", "utf8");
  expect(islandStyles).toContain(".island-own-uses");
  expect(islandStyles).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.island-own-uses\s*\{[^}]*animation:\s*none;[^}]*transition:\s*none;/);
  expect(islandHtml.toLowerCase()).not.toContain("language");
  const settingsHtml = readFileSync("desktop/settings.html", "utf8");
  for (const value of ["RightCommand", "RightOption", "RightControl", "5", "15", "30", "custom"]) {
    expect(settingsHtml).toContain(`value="${value}"`);
  }
  expect(settingsHtml).toContain("Recognize after stopping");
  const rustWindows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
  expect(rustWindows).toContain("window.set_size(LogicalSize::new(logical_width, logical_height))");
  expect(rustWindows).toContain("island_logical_size((1600, 1000), 2.0), (420.0, 190.0)");
  expect(rustWindows).toContain("island_logical_size((200, 100), 1.0), (200.0, 100.0)");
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
