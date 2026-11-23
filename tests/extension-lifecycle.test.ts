import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { accountLines, checksLine, highlightLine } from "../extension/lib/status.mjs";
import { DEFAULT_SETTINGS, MAX_OFF_SITES, pageChecks, readSettings } from "../extension/lib/settings.mjs";
import { describe, expect, it } from "vitest";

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
  const listeners: {
    onChanged?: (changes: Record<string, unknown>, area: string) => void;
    onMessage?: (message: { type: string }, sender: { id: string }, sendResponse: (value: unknown) => void) => boolean;
  } = {};
  const extension = {
    runtime: {
      id: "test-extension",
      onMessage: { addListener(listener: NonNullable<typeof listeners.onMessage>) { listeners.onMessage = listener; } },
      sendMessage(message: { type: string }) {
        if (message.type !== "page") return Promise.resolve({ ok: true });
        const reply = deferred<PageAnswer>();
        replies.push(reply);
        return reply.promise;
      },
    },
    storage: { onChanged: { addListener(listener: NonNullable<typeof listeners.onChanged>) { listeners.onChanged = listener; } } },
  };
  runInNewContext(readFileSync("extension/content/main.js", "utf8"), {
    GlossExtensionApi: { api: extension },
    location: { hostname: "site.invalid", origin: "https://site.invalid" },
    glossUi: { showToast() {} },
    glossHighlight: { stop() { stopCount++; }, state: () => ({ on: false }) },
    glossWritingChecks: {
      setEnabled(value: boolean) { enabled.push(value); },
      unsupportedEditorOnPage: () => null,
    },
  });
  return {
    replies,
    enabled,
    get stopCount() { return stopCount; },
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
  }
}

function createPopupHarness(
  initiallyOff: boolean,
  offSites = initiallyOff ? ["site.invalid"] : [],
  status: { ok: boolean; error?: string; checks?: { limit: number; used: number } } = { ok: true, checks: { limit: 30, used: 0 } },
) {
  const elements = new Map<string, PopupElement>();
  for (const id of [
    "controls-section", "site", "site-off", "checks-status", "highlight", "highlight-status",
    "account", "account-note", "open-app-row", "settings", "open-app",
  ]) elements.set(id, new PopupElement());
  const page = {
    ok: true,
    host: "site.invalid",
    checks: { on: !initiallyOff, offHere: initiallyOff, globalOff: false, isApp: false },
    highlight: { on: false },
    editor: null,
  };
  const stored = { ...DEFAULT_SETTINGS, checksOffSites: offSites };
  const save = deferred<{ ok: boolean; settings?: ReturnType<typeof readSettings>; error?: string }>();
  const saved: unknown[] = [];
  const extension = {
    runtime: {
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
    document: { getElementById: (id: string) => elements.get(id) },
    window: { close() {} },
    DEFAULT_SETTINGS,
    MAX_OFF_SITES,
    readSettings,
    accountLines,
    checksLine,
    highlightLine,
    brandFragment: (value: unknown) => value,
  };
  runInNewContext(source, realm);
  return (async () => {
    await (realm.__popupInit as Promise<void>);
    await turn();
    return {
      page,
      elements,
      saved,
      save,
      siteToggle: elements.get("site-off") as PopupElement,
      checksStatus: elements.get("checks-status") as PopupElement,
      change: elements.get("site-off")?.listeners.get("change") as () => Promise<void>,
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
    { initiallyOff: false, nextChecked: false, label: "turning checks off" },
    { initiallyOff: true, nextChecked: true, label: "turning checks on" },
  ])("restores the previous site switch after a rejected background write while $label", async ({ initiallyOff, nextChecked }) => {
    const popup = await createPopupHarness(initiallyOff);
    const previousChecked = !initiallyOff;
    expect(popup.siteToggle.checked).toBe(previousChecked);

    popup.siteToggle.checked = nextChecked;
    const saving = popup.change();
    expect(popup.siteToggle.disabled).toBe(true);
    await turn();
    expect(popup.saved).toHaveLength(1);
    expect(popup.saved[0]).toMatchObject({
      type: "settings.write",
      patch: { checksOffSite: { host: "site.invalid", off: initiallyOff ? false : true } },
    });
    popup.save.reject(new Error("synthetic storage failure"));
    await saving;

    expect(popup.siteToggle.checked).toBe(previousChecked);
    expect(popup.siteToggle.disabled).toBe(false);
    expect(popup.page.checks.offHere).toBe(initiallyOff);
    expect(popup.page.checks.on).toBe(!initiallyOff);
    expect(popup.checksStatus.textContent).toBe("The setting could not be saved. Please try again.");
  });

  it("updates the current page after the background confirms the site setting", async () => {
    const popup = await createPopupHarness(false);
    popup.siteToggle.checked = false;
    const saving = popup.change();
    await turn();
    popup.save.resolve({
      ok: true,
      settings: readSettings({ ...DEFAULT_SETTINGS, checksOffSites: ["site.invalid"] }),
    });
    await saving;

    expect(popup.siteToggle.checked).toBe(false);
    expect(popup.page.checks.offHere).toBe(true);
    expect(popup.page.checks.on).toBe(false);
  });

  it("shows a visible refusal when a new site would exceed the 500-site limit", async () => {
    const sites = Array.from({ length: 500 }, (_, index) => `a${String(index).padStart(3, "0")}.invalid`);
    const popup = await createPopupHarness(false, sites);
    popup.siteToggle.checked = false;

    const saving = popup.change();
    await turn();
    popup.save.resolve({ ok: false, error: "limit" });
    await saving;

    expect(popup.siteToggle.checked).toBe(true);
    expect(popup.siteToggle.disabled).toBe(false);
    expect(popup.saved).toHaveLength(1);
    expect(popup.checksStatus.textContent).toContain("maximum of 500 sites");
  });

  it("keeps site controls available without a gloss session", async () => {
    const popup = await createPopupHarness(false, [], { ok: false, error: "signed_out" });
    await turn();

    expect(popup.elements.get("controls-section")?.hidden).toBe(false);
    expect(popup.siteToggle.disabled).toBe(false);
    expect(popup.elements.get("highlight")?.disabled).toBe(true);
    expect(popup.elements.get("highlight-status")?.textContent).toContain("Open gloss");
    expect(popup.elements.get("open-app-row")?.hidden).toBe(false);
  });

  it("keeps site and global controls ahead of field-specific CodeMirror status", () => {
    const checks = pageChecks({ ...DEFAULT_SETTINGS }, {
      host: "site.invalid",
      origin: "https://site.invalid",
    });

    expect(checksLine(checks, "CodeMirror")).toBe("This kind of editor is not supported yet");
  });
});
