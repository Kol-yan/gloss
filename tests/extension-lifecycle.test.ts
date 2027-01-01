import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { REPLACED, accountLines, checksLine, extensionSwitchLine, highlightLine } from "../extension/lib/status.mjs";
import { DEFAULT_SETTINGS, MAX_OFF_SITES, displaySite, pageChecks, readSettings } from "../extension/lib/settings.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function turn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

type HighlightState = { on: boolean; error: string | null; matches: number; words: number; supported: boolean };
type HighlightApi = {
  start(loadWords: (force: boolean) => Promise<{ ok: boolean; words?: unknown[]; error?: string }>, force?: boolean): Promise<HighlightState>;
  refresh(loadWords: (force: boolean) => Promise<{ ok: boolean; words?: unknown[]; error?: string }>): Promise<HighlightState>;
  stop(): void;
  state(): HighlightState;
};

function createHighlight(): HighlightApi {
  type FakeNode = {
    isConnected: boolean;
    className: string;
    textContent: string;
    setAttribute(name: string, value: string): void;
    append(...nodes: FakeNode[]): void;
    remove(): void;
    attachShadow(): { append(...nodes: FakeNode[]): void };
    replaceChildren(...nodes: FakeNode[]): void;
  };
  const makeNode = (): FakeNode => ({
    isConnected: false,
    className: "",
    textContent: "",
    setAttribute() {},
    append(...nodes) { nodes.forEach((node) => { node.isConnected = true; }); },
    remove() { this.isConnected = false; },
    attachShadow() { return { append() {} }; },
    replaceChildren() {},
  });
  const document = {
    createRange: () => ({ setStart() {}, setEnd() {} }),
    createElement: () => makeNode(),
    documentElement: { append(node: FakeNode) { node.isConnected = true; } },
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const realm: Record<string, unknown> = {
    Element: class { attachShadow() {} },
    document,
    window: { addEventListener() {}, removeEventListener() {} },
    glossWords: {
      buildWordMatcher: (words: unknown) => Array.isArray(words) && words.length ? { size: words.length } : null,
      findWordMatches: () => [],
      isSkippedTag: () => false,
    },
    glossUi: { isOwnNode: () => false, hideTip() {}, showTip() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
  };
  runInNewContext(readFileSync("extension/content/highlight.js", "utf8"), realm);
  return realm.glossHighlight as HighlightApi;
}

type PageChecks = { on: boolean; offHere: boolean; globalOff: boolean; isApp: boolean };
type PageAnswer = { ok: boolean; checks?: PageChecks };

function createMainHarness() {
  const replies: Deferred<PageAnswer>[] = [];
  const enabled: boolean[] = [];
  let stopCount = 0;
  let ownershipStopCount = 0;
  const listeners: {
    onChanged?: (changes: Record<string, unknown>, area: string) => void;
    onMessage?: (message: { type: string }, sender: { id: string }, sendResponse: (value: unknown) => void) => boolean;
  } = {};
  const extension = {
    runtime: {
      id: "test-extension",
      onMessage: { addListener(listener: NonNullable<typeof listeners.onMessage>) { listeners.onMessage = listener; } },
      sendMessage(message: { type: string }) {
        if (!extension.runtime.id) return Promise.reject(new Error("extension context is gone"));
        if (message.type !== "page") return Promise.resolve({ ok: true });
        const reply = deferred<PageAnswer>();
        replies.push(reply);
        return reply.promise;
      },
    },
    storage: { onChanged: { addListener(listener: NonNullable<typeof listeners.onChanged>) { listeners.onChanged = listener; } } },
  };
  runInNewContext(readFileSync("extension/content/main.js", "utf8"), {
    document: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, querySelectorAll: () => [] },
    Event,
    GlossExtensionApi: { api: extension },
    location: { hostname: "site.invalid", origin: "https://site.invalid" },
    glossUi: { showToast() {} },
    glossHighlight: { stop() { stopCount++; }, state: () => ({ on: false }) },
    glossBrowserOwnership: { start() {}, stop() { ownershipStopCount++; } },
    glossWritingChecks: {
      setEnabled(value: boolean) { enabled.push(value); },
      unsupportedEditorOnPage: () => null,
    },
    // The page's timers and clock are the test's own, so a pause end can be advanced.
    setTimeout,
    clearTimeout,
    Date,
  });
  return {
    replies,
    enabled,
    get stopCount() { return stopCount; },
    get ownershipStopCount() { return ownershipStopCount; },
    orphan() { extension.runtime.id = ""; },
    storageChanged(changes: Record<string, unknown>, area: string) {
      listeners.onChanged?.(changes, area);
    },
    pageState() {
      let response: { checks?: PageChecks } | undefined;
      listeners.onMessage?.({ type: "page-state" }, { id: extension.runtime.id }, (value) => {
        response = value as { checks?: PageChecks };
      });
      return response;
    },
  };
}

class PopupElement {
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  children: unknown[] = [];
  listeners = new Map<string, (event?: unknown) => unknown>();

  addEventListener(type: string, listener: (event?: unknown) => unknown): void {
    this.listeners.set(type, listener);
  }

  replaceChildren(...children: unknown[]): void {
    this.children = children;
    this.textContent = children.filter((child) => typeof child === "string").join("");
  }

  append(...children: unknown[]): void {
    this.children.push(...children);
  }
}

class PopupButton {
  type = "";
  textContent = "";
  disabled = false;
  listeners = new Map<string, (event?: unknown) => unknown>();

  addEventListener(type: string, listener: (event?: unknown) => unknown): void {
    this.listeners.set(type, listener);
  }

  click(): unknown {
    return this.listeners.get("click")?.();
  }
}

function createPopupHarness(
  initiallyOff: boolean,
  offSites = initiallyOff ? ["site.invalid"] : [],
  status: { ok: boolean; error?: string; checks?: { limit: number; used: number } } = { ok: true, checks: { limit: 30, used: 0 } },
  pausedHere = false,
  checksEnabled = true,
) {
  const elements = new Map<string, PopupElement>();
  for (const id of [
    "controls-section", "site-buttons", "checks-status", "highlight", "highlight-status", "highlight-row",
    "account", "account-note", "open-app-row", "settings", "open-app", "get-mac",
    "browser-checks", "browser-checks-status", "version", "checks-off", "checks-off-note", "turn-on", "main",
  ]) elements.set(id, new PopupElement());
  const createdButtons: PopupButton[] = [];
  let currentChecks = {
    on: !initiallyOff && !pausedHere && checksEnabled,
    offHere: initiallyOff,
    pausedHere,
    globalOff: !checksEnabled,
    isApp: false,
  };
  const page = {
    ok: true,
    host: "site.invalid",
    get checks() { return { ...currentChecks }; },
    highlight: { on: false },
    editor: null,
  };
  const stored = { ...DEFAULT_SETTINGS, checksEnabled, checksOffSites: offSites };
  const save = deferred<{ ok: boolean; settings?: ReturnType<typeof readSettings>; error?: string }>();
  const saved: unknown[] = [];
  const extension = {
    runtime: {
      getManifest: () => ({ version: "0.1.0" }),
      id: "test-extension",
      sendMessage: async (message: { type: string }) => {
        if (message.type === "status") return status;
        if (message.type === "settings.write") {
          saved.push(message);
          return save.promise;
        }
        return { ok: true };
      },
      openOptionsPage: async () => undefined,
    },
    tabs: {
      query: async () => [{ id: 1 }],
      sendMessage: async (_id: number, message: { type: string }) => message.type === "page-state" ? page : null,
    },
    storage: {
      local: {
        get: async () => stored,
      },
    },
  };
  const source = readFileSync("extension/popup.js", "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("void init();", "globalThis.__popupInit = init();");
  const realm: Record<string, unknown> = {
    browser: extension,
    extensionApi: { api: extension },
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => {
        const button = new PopupButton();
        createdButtons.push(button);
        return button;
      },
    },
    window: { close() {} },
    DEFAULT_SETTINGS,
    MAX_OFF_SITES,
    displaySite,
    readSettings,
    accountLines,
    checksLine,
    extensionSwitchLine,
    highlightLine,
    brandFragment: (value: unknown) => value,
    displayVersion: () => "gloss 0.1.0",
    followAppearance: () => undefined,
    runsOnMac: async () => true,
    REPLACED,
  };
  runInNewContext(source, realm);
  return (async () => {
    await (realm.__popupInit as Promise<void>);
    await turn();
    const siteButtons = () => (elements.get("site-buttons")?.children ?? []) as PopupButton[];
    return {
      page,
      elements,
      saved,
      save,
      setChecks(next: typeof currentChecks) { currentChecks = { ...next }; },
      siteButtons,
      buttonByText: (text: string) => siteButtons().find((button) => button.textContent === text),
      checksStatus: elements.get("checks-status") as PopupElement,
    };
  })();
}

const onChecks: PageChecks = { on: true, offHere: false, globalOff: false, isApp: false };
const offChecks: PageChecks = { on: false, offHere: true, globalOff: false, isApp: false };

describe("extension lifecycle boundaries", () => {
  it("does not re-enable Highlight when a pending start resolves after stop", async () => {
    const highlight = createHighlight();
    const answer = deferred<{ ok: boolean; words: unknown[] }>();
    const starting = highlight.start(() => answer.promise);

    highlight.stop();
    answer.resolve({ ok: true, words: [{ text: "serendipity" }] });
    await starting;

    expect(highlight.state().on).toBe(false);
    expect(highlight.state().words).toBe(0);
  });

  it("ignores a refresh answer after a newer start completes", async () => {
    const highlight = createHighlight();
    await highlight.start(async () => ({ ok: true, words: [{ text: "first" }] }));
    const refreshAnswer = deferred<{ ok: boolean; words: unknown[] }>();
    const newerAnswer = deferred<{ ok: boolean; words: unknown[] }>();
    const refreshing = highlight.refresh(() => refreshAnswer.promise);
    const starting = highlight.start(() => newerAnswer.promise);

    newerAnswer.resolve({ ok: true, words: [{ text: "new" }, { text: "words" }] });
    await starting;
    refreshAnswer.resolve({ ok: true, words: [{ text: "stale" }] });
    await refreshing;

    expect(highlight.state().on).toBe(true);
    expect(highlight.state().words).toBe(2);
  });

  it("keeps the latest result when starts overlap", async () => {
    const highlight = createHighlight();
    const firstAnswer = deferred<{ ok: boolean; words: unknown[] }>();
    const secondAnswer = deferred<{ ok: boolean; words: unknown[] }>();
    const first = highlight.start(() => firstAnswer.promise);
    const second = highlight.start(() => secondAnswer.promise);

    secondAnswer.resolve({ ok: true, words: [{ text: "current" }, { text: "entry" }] });
    await second;
    firstAnswer.resolve({ ok: true, words: [{ text: "old" }] });
    await first;

    expect(highlight.state().on).toBe(true);
    expect(highlight.state().words).toBe(2);
  });

  it("disables checks and clears reported page state before revalidation, ignoring older replies", async () => {
    const main = createMainHarness();
    expect(main.enabled).toEqual([false]);
    main.replies[0].resolve({ ok: true, checks: onChecks });
    await turn();
    expect(main.enabled.at(-1)).toBe(true);

    main.storageChanged({ checksOffSites: { newValue: ["site.invalid"] } }, "local");
    expect(main.enabled.at(-1)).toBe(false);
    expect(main.pageState()?.checks?.on).toBe(false);
    main.storageChanged({ checksEnabled: { newValue: false } }, "local");
    expect(main.enabled.slice(-2)).toEqual([false, false]);

    main.replies[1].resolve({ ok: true, checks: onChecks });
    await turn();
    expect(main.enabled.slice(2)).not.toContain(true);
    main.replies[2].resolve({ ok: true, checks: offChecks });
    await turn();
    expect(main.enabled.at(-1)).toBe(false);
    expect(main.stopCount).toBe(0);
  });

  it("goes on without a break when another site is turned off", async () => {
    const main = createMainHarness();
    main.replies[0].resolve({ ok: true, checks: onChecks });
    await turn();
    const before = main.enabled.length;
    main.storageChanged({ checksOffSites: { newValue: ["another.invalid"] }, checksPausedSites: { newValue: { "third.invalid": 1 } } }, "local");
    expect(main.pageState()?.checks?.on).toBe(true);
    main.replies[1].resolve({ ok: true, checks: onChecks });
    await turn();
    expect(main.enabled.slice(before)).not.toContain(false);
  });

  it.each([["no runtime", {}], ["no id", { runtime: {} }], ["no api", null]])(
    "does nothing on a page that finished loading after the extension was reloaded: %s", (_name, api) => {
    const events: string[] = [];
    const scope: Record<string, unknown> = {
      document: {
        addEventListener() { events.push("listen"); },
        dispatchEvent() { events.push("dispatch"); },
        querySelectorAll() { events.push("remove what the live copy drew"); return []; },
      },
      Event,
      GlossExtensionApi: { api },
    };
    expect(() => runInNewContext(readFileSync("extension/content/main.js", "utf8"), scope)).not.toThrow();
    expect(events).toEqual([]);
    // The live copy may still start here.
    expect(scope.glossStarted).toBeUndefined();
  });

  it("stops ownership immediately when a send finds the extension orphaned", async () => {
    const main = createMainHarness();
    main.replies[0].resolve({ ok: true, checks: onChecks });
    await turn();
    expect(main.enabled.at(-1)).toBe(true);

    main.orphan();
    main.storageChanged({ checksOffSites: { newValue: [] } }, "local");
    await turn();

    expect(main.enabled.at(-1)).toBe(false);
    expect(main.stopCount).toBeGreaterThanOrEqual(1);
    expect(main.ownershipStopCount).toBe(1);
  });

  it("stops Highlight immediately when the configured server origin changes", async () => {
    const main = createMainHarness();
    main.storageChanged({ appOrigin: { newValue: "https://other.invalid" } }, "local");

    expect(main.stopCount).toBe(1);
    expect(main.enabled.at(-1)).toBe(false);
    main.replies[0].resolve({ ok: true, checks: onChecks });
    main.replies[1].resolve({ ok: false });
    await turn();
    expect(main.enabled.at(-1)).toBe(false);
  });

  it.each([
    { initiallyOff: false, label: "turning checks off" },
    { initiallyOff: true, label: "turning checks on" },
  ])("keeps the previous site buttons after a rejected background write while $label", async ({ initiallyOff }) => {
    const popup = await createPopupHarness(initiallyOff);
    const before = popup.siteButtons().map((button) => button.textContent);
    expect(before).toContain(initiallyOff ? "Turn checks on for site.invalid" : "Turn off on site.invalid");

    const clicking = popup.buttonByText(before[0])?.click();
    await turn();
    expect(popup.saved).toHaveLength(1);
    expect(popup.saved[0]).toMatchObject({
      type: "settings.write",
      patch: initiallyOff
        ? { checksOffSite: { host: "site.invalid", off: false } }
        : { checksOffSite: { host: "site.invalid", off: true } },
    });
    popup.save.reject(new Error("synthetic storage failure"));
    await clicking;

    expect(popup.siteButtons().map((button) => button.textContent)).toEqual(before);
    expect(popup.checksStatus.textContent).toBe("The setting could not be saved. Please try again.");
  });

  it("updates the current page after the background confirms the site setting", async () => {
    const popup = await createPopupHarness(false);
    const clicking = popup.buttonByText("Turn off on site.invalid")?.click();
    await turn();
    popup.save.resolve({
      ok: true,
      settings: readSettings({ ...DEFAULT_SETTINGS, checksOffSites: ["site.invalid"] }),
    });
    popup.setChecks({ on: false, offHere: true, pausedHere: false, globalOff: false, isApp: false });
    await clicking;

    expect(popup.checksStatus.textContent)
      .toBe("Writing checks are off on this site in both the extension and the Mac app.");
    expect(popup.siteButtons().map((button) => button.textContent)).toEqual(["Turn checks on for site.invalid"]);
  });

  it("pauses checks for one hour from the toolbar window", async () => {
    const popup = await createPopupHarness(false);
    const clicking = popup.buttonByText("Turn off on site.invalid for 1 hour")?.click();
    await turn();
    expect(popup.saved).toHaveLength(1);
    expect(popup.saved[0]).toMatchObject({
      type: "settings.write",
      patch: { checksPauseSite: { host: "site.invalid", hours: 1 } },
    });
    popup.save.resolve({ ok: true, settings: readSettings({ ...DEFAULT_SETTINGS }) });
    popup.setChecks({ on: false, offHere: false, pausedHere: true, globalOff: false, isApp: false });
    await clicking;

    expect(popup.checksStatus.textContent)
      .toBe("Writing checks are paused on this site in both the extension and the Mac app. They resume automatically.");
    expect(popup.siteButtons().map((button) => button.textContent)).toEqual(["Turn checks on for site.invalid"]);
  });

  it("uses the site pause removal write when checks are turned back on", async () => {
    const popup = await createPopupHarness(false, [], undefined, true);
    const clicking = popup.buttonByText("Turn checks on for site.invalid")?.click();
    await turn();

    expect(popup.saved).toHaveLength(1);
    expect(popup.saved[0]).toMatchObject({
      type: "settings.write",
      patch: { checksPauseSite: { host: "site.invalid", hours: 0 } },
    });
    popup.setChecks({ on: true, offHere: false, pausedHere: false, globalOff: false, isApp: false });
    popup.save.resolve({ ok: true, settings: readSettings({ ...DEFAULT_SETTINGS }) });
    await clicking;
  });

  it("does not describe a site exception as active while browser checks are off", async () => {
    const popup = await createPopupHarness(true, ["site.invalid"], undefined, false, false);

    expect(popup.checksStatus.textContent).toBe("Writing checks are off in this browser.");
  });

  it("shows a visible refusal when a new site would exceed the 500-site limit", async () => {
    const sites = Array.from({ length: 500 }, (_, index) => `a${String(index).padStart(3, "0")}.invalid`);
    const popup = await createPopupHarness(false, sites);

    const clicking = popup.buttonByText("Turn off on site.invalid")?.click();
    await turn();
    popup.save.resolve({ ok: false, error: "limit" });
    await clicking;

    expect(popup.saved).toHaveLength(1);
    expect(popup.checksStatus.textContent).toContain("maximum of 500 sites");
  });

  it("keeps site controls available without a gloss session", async () => {
    const popup = await createPopupHarness(false, [], { ok: false, error: "signed_out" });
    await turn();

    expect(popup.elements.get("controls-section")?.hidden).toBe(false);
    expect(popup.buttonByText("Turn off on site.invalid")?.disabled).toBe(false);
    expect(popup.elements.get("highlight")?.disabled).toBe(true);
    expect(popup.elements.get("highlight-status")?.textContent).toContain("Open gloss");
    expect(popup.elements.get("open-app-row")?.hidden).toBe(false);
  });

  it("keeps site and global controls ahead of field-specific CodeMirror status", () => {
    const checks = pageChecks({ ...DEFAULT_SETTINGS, checksEnabled: true }, {
      host: "site.invalid",
      origin: "https://site.invalid",
    });

    expect(checksLine(checks, "CodeMirror")).toBe("This kind of editor is not supported yet");
  });
});

const HOUR = 3_600_000;

function pausedChecks(pausedUntil: number) {
  return { on: false, offHere: false, pausedHere: true, pausedUntil, globalOff: false, isApp: false };
}

describe("page checks resume when a pause ends", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Advances the page's fake clock and lets the awaited page replies settle.
  async function settle(ms = 0): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  }

  it("asks the background again at the end of a pause, so an open tab resumes without a reload", async () => {
    const main = createMainHarness();
    main.replies[0].resolve({ ok: true, checks: pausedChecks(Date.now() + HOUR) });
    await settle();
    expect(main.enabled.at(-1)).toBe(false);

    await settle(HOUR - 1);
    expect(main.replies).toHaveLength(1);
    await settle(1);
    expect(main.replies).toHaveLength(2);
    main.replies[1].resolve({ ok: true, checks: onChecks });
    await settle();
    expect(main.enabled.at(-1)).toBe(true);
  });

  it("asks again at once when a pause reply reaches the tab after the pause has ended", async () => {
    const main = createMainHarness();
    const pausedUntil = Date.now() + HOUR;
    // The clock passes the end while the background's reply is still in flight.
    await settle(HOUR + 1);
    main.replies[0].resolve({ ok: true, checks: pausedChecks(pausedUntil) });
    await settle();
    expect(main.replies).toHaveLength(2);

    main.replies[1].resolve({ ok: true, checks: onChecks });
    await settle();
    expect(main.enabled.at(-1)).toBe(true);
  });

  it("keeps a paused site off when the pause ends and the site is also off", async () => {
    const main = createMainHarness();
    main.replies[0].resolve({ ok: true, checks: pausedChecks(Date.now() + HOUR) });
    await settle();

    await settle(HOUR);
    expect(main.replies).toHaveLength(2);
    main.replies[1].resolve({ ok: true, checks: offChecks });
    await settle();
    expect(main.enabled.at(-1)).toBe(false);

    await settle(24 * HOUR);
    expect(main.replies).toHaveLength(2);
  });

  it("drops the older resume timer when a newer answer replaces the pause", async () => {
    const main = createMainHarness();
    main.replies[0].resolve({ ok: true, checks: pausedChecks(Date.now() + HOUR) });
    await settle();

    main.storageChanged({ checksPausedSites: { newValue: { "site.invalid": Date.now() + 2 * HOUR } } }, "local");
    expect(main.replies).toHaveLength(2);

    // The first pause's end passes while the replacing answer is still in
    // flight: the older timer must not ask again.
    await settle(HOUR);
    expect(main.replies).toHaveLength(2);
    main.replies[1].resolve({ ok: true, checks: pausedChecks(Date.now() + HOUR) });
    await settle();

    // The replacing pause ends: one ask, which resumes checks.
    await settle(HOUR);
    expect(main.replies).toHaveLength(3);
    main.replies[2].resolve({ ok: true, checks: onChecks });
    await settle();
    expect(main.enabled.at(-1)).toBe(true);

    await settle(5 * HOUR);
    expect(main.replies).toHaveLength(3);
  });
});
