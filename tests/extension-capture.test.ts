import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADD_MENU_ID,
  buildCaptureUrl,
  DEFAULT_ORIGIN,
  MAX_CAPTURE_SENTENCE_LENGTH,
  MAX_SELECTION_LENGTH,
  MAX_WORD_LENGTH,
  MENU_ID,
  originPermission,
  parseAppOrigin,
  prepareCaptureSentence,
  prepareWord,
  PRODUCTION_ORIGIN,
} from "../extension/capture.mjs";

describe("extension capture boundaries", () => {
  it("defaults to the hosted server for unpacked installations too", () => {
    expect(DEFAULT_ORIGIN).toBe("https://gloss.li");
    expect(PRODUCTION_ORIGIN).toBe("https://gloss.li");
  });

  it("keeps the hosted default when Chrome reports an unpacked manifest", async () => {
    vi.stubGlobal("chrome", { runtime: { getManifest: () => ({ manifest_version: 3 }) } });
    try {
      vi.resetModules();
      const capture = await import("../extension/capture.mjs");
      expect(capture.DEFAULT_ORIGIN).toBe("https://gloss.li");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps selected text in a fragment and does not include its source page", () => {
    const selected = "A phrase with & symbols # and a question?";
    const url = new URL(buildCaptureUrl(selected)!);
    expect(url.origin).toBe(DEFAULT_ORIGIN);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("");
    expect(new URLSearchParams(url.hash.slice(1)).get("text")).toBe(selected);
  });

  it("preserves whitespace, normalizes accents and line endings, and keeps emoji intact", () => {
    const selected = "  café\r\n😀\rsecond line  ";
    const url = new URL(buildCaptureUrl(selected, "http://localhost:13320/")!);
    expect(new URLSearchParams(url.hash.slice(1)).get("text")).toBe("  café\n😀\nsecond line  ");
  });

  it("accepts the exact UTF-16 limit and rejects oversized text without exposing it", () => {
    const exact = "a".repeat(MAX_SELECTION_LENGTH - 2) + "😀";
    expect(new URLSearchParams(new URL(buildCaptureUrl(exact)!).hash.slice(1)).get("text")).toBe(exact);
    const tooLong = new URL(buildCaptureUrl(exact + "b")!);
    expect(tooLong.hash).toBe("#capture=too-long");
    expect(tooLong.href).not.toContain("aaa");
  });

  it("does nothing with empty selections", () => {
    for (const text of ["", " \r\n\t "]) expect(buildCaptureUrl(text)).toBeNull();
  });

  it("allows secure origins and HTTP loopback only", () => {
    expect(parseAppOrigin(" https://gloss.example/ ")).toBe("https://gloss.example");
    expect(parseAppOrigin("https://example.com:8443")).toBe("https://example.com:8443");
    expect(parseAppOrigin("http://127.0.0.1:3200")).toBe("http://127.0.0.1:3200");
    expect(parseAppOrigin("http://localhost:13320/")).toBe("http://localhost:13320");
    for (const origin of ["http://example.com", "javascript:alert(1)", "ftp://gloss.example", "gloss.example",
      "https://user:pass@gloss.example", "https://@gloss.example", "https://gloss.example/editor", "https://gloss.example/./",
      "https://gloss.example?", "https://gloss.example/#", "https://gloss.example?text=secret", "https://gloss.example/#text=secret",
      "https://glo\tss.example", "https://gloss.example\\", "https://gloss.example:invalid"]) {
      expect(parseAppOrigin(origin), origin).toBeNull();
      expect(buildCaptureUrl("Example", origin), origin).toBeNull();
    }
  });

  it("asks for a port-free host permission for the server origin only", () => {
    expect(originPermission("http://localhost:3000")).toBe("http://localhost/*");
    expect(originPermission("http://127.0.0.1:3200/")).toBe("http://127.0.0.1/*");
    expect(originPermission("https://gloss.example:8443")).toBe("https://gloss.example/*");
    expect(originPermission("http://example.com")).toBeNull();
    expect(originPermission(undefined)).toBeNull();
  });

  it("keeps a complete source sentence within the server limit and never truncates it", () => {
    const exact = "s".repeat(MAX_CAPTURE_SENTENCE_LENGTH);
    expect(prepareCaptureSentence(exact)).toBe(exact);
    expect(prepareCaptureSentence(`${exact}x`)).toBeNull();
    expect(prepareCaptureSentence("  A\nshort sentence.  ")).toBe("A short sentence.");
    expect(prepareCaptureSentence(" \n ")).toBeNull();
  });
});

describe("words for Add to My words", () => {
  it("keeps one line without the punctuation a selection picks up", () => {
    expect(prepareWord("  serendipity, ")).toEqual({ ok: true, text: "serendipity" });
    expect(prepareWord("“get the ball\n rolling.”")).toEqual({ ok: true, text: "get the ball rolling" });
    expect(prepareWord("(rock 'n' roll)")).toEqual({ ok: true, text: "rock 'n' roll" });
    expect(prepareWord("well-known")).toEqual({ ok: true, text: "well-known" });
    expect(prepareWord("café")).toEqual({ ok: true, text: "café" });
  });

  it("refuses empty, letterless and overlong selections", () => {
    for (const text of [undefined, "", "  ", "...", "2026", "— 42 —"]) {
      expect(prepareWord(text), String(text)).toEqual({ ok: false, reason: "empty" });
    }
    expect(prepareWord("a".repeat(MAX_WORD_LENGTH))).toEqual({ ok: true, text: "a".repeat(MAX_WORD_LENGTH) });
    expect(prepareWord("a".repeat(MAX_WORD_LENGTH + 1))).toEqual({ ok: false, reason: "too_long" });
  });
});

describe("extension manifest", () => {
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));

  it("grants web access at installation without per-site prompts", () => {
    expect(manifest.manifest_version).toBe(3);
    expect([...manifest.permissions].sort()).toEqual(["alarms", "contextMenus", "nativeMessaging", "scripting", "storage"]);
    // Checks run on HTTP(S) sites by default, with a per-site opt-out.
    expect([...manifest.host_permissions].sort()).toEqual(["http://*/*", "https://*/*"]);
    expect(manifest).not.toHaveProperty("optional_host_permissions");
    for (const forbidden of ["history", "cookies", "webRequest", "<all_urls>"]) {
      expect(JSON.stringify(manifest.permissions)).not.toContain(forbidden);
    }
  });

  it("runs content scripts in matching frames of web pages, with browser helpers loaded first", () => {
    expect(manifest.content_scripts).toHaveLength(2);
    const [script, early] = manifest.content_scripts;
    expect(early).toEqual({
      matches: script.matches,
      all_frames: true,
      js: ["lib/extension-api.js", "content/field-policy.js", "content/early-typing.js"],
      run_at: "document_start",
    });
    expect(() => readFileSync("extension/content/early-typing.js")).not.toThrow();
    expect(script.matches).toEqual(["http://*/*", "https://*/*"]);
    expect(script.all_frames).toBe(true);
    expect(script.js[0]).toBe("lib/extension-api.js");
    expect(script.js[1]).toBe("content/words.js");
    expect(script.js).toContain("content/browser-ownership.js");
    expect(script.js.indexOf("content/browser-ownership.js")).toBeLessThan(script.js.indexOf("content/main.js"));
    expect(script.js.at(-1)).toBe("content/main.js");
    for (const file of [...script.js, ...(script.css ?? [])]) expect(() => readFileSync(`extension/${file}`)).not.toThrow();
  });

  it("uses a Chrome service worker without the Manifest V2 background scripts entry", () => {
    expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
    expect(manifest.browser_specific_settings.gecko.id).toMatch(/^\{[0-9a-f-]{36}\}$/);
    expect(manifest).not.toHaveProperty("web_accessible_resources");
    expect(manifest).not.toHaveProperty("externally_connectable");
  });
});

describe("extension background wiring", () => {
  type MenuInfo = { menuItemId: string; selectionText?: string; pageUrl?: string; frameId?: number };
  type Tab = { id: number; url?: string };
  let clicked: (info: MenuInfo, tab?: Tab) => void;
  let installed: () => Promise<void>;
  let startInOpenTabs: () => void;
  const queryTabs = vi.fn();
  const executeScript = vi.fn();
  let onMessage: (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
  const get = vi.fn();
  const createTab = vi.fn();
  const sendToTab = vi.fn();
  const openOptions = vi.fn();
  const createMenu = vi.fn();
  const contains = vi.fn();
  const setBadgeText = vi.fn();
  const fetchMock = vi.fn();
  const tab = { id: 7, url: "https://private.example/secret" };

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  beforeEach(async () => {
    vi.resetModules();
    get.mockReset().mockImplementation(async (defaults: Record<string, unknown>) => ({ ...defaults, checksEnabled: true, appOrigin: "http://localhost:13320" }));
    createTab.mockReset().mockResolvedValue({});
    sendToTab.mockReset().mockResolvedValue({ ok: true });
    openOptions.mockReset().mockResolvedValue(undefined);
    createMenu.mockReset().mockImplementation((_item, done) => done());
    contains.mockReset().mockResolvedValue(true);
    setBadgeText.mockReset().mockResolvedValue(undefined);
    fetchMock.mockReset();
    queryTabs.mockReset().mockResolvedValue([]);
    executeScript.mockReset().mockResolvedValue([]);
    let menusAdded = false;
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("chrome", {
      runtime: {
        id: "gloss-extension",
        getURL: (file: string) => `chrome-extension://gloss-extension/${file}`,
        lastError: undefined,
        openOptionsPage: openOptions,
        getManifest: () => ({ content_scripts: [{ js: ["content/words.js", "content/main.js"] }] }),
        // The menus register first, the open tabs second.
        onInstalled: { addListener: (fn: typeof installed) => { if (menusAdded) startInOpenTabs = fn; else { installed = fn; menusAdded = true; } } },
        onStartup: { addListener: () => undefined },
        onMessage: { addListener: (fn: typeof onMessage) => { onMessage = fn; } },
      },
      contextMenus: {
        removeAll: async () => undefined,
        create: createMenu,
        onClicked: { addListener: (fn: typeof clicked) => { clicked = fn; } },
      },
      storage: { local: { get }, onChanged: { addListener: () => undefined } },
      permissions: { contains },
      tabs: { create: createTab, sendMessage: sendToTab, query: queryTabs },
      scripting: { executeScript },
      action: {
        setBadgeText,
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setTitle: vi.fn().mockResolvedValue(undefined),
      },
    });
    await import("../extension/background.js");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("registers Add to My words and Check with gloss for selections only", async () => {
    await installed();
    expect(createMenu.mock.calls.map(([item]) => item)).toEqual([
      { id: ADD_MENU_ID, title: "Add to My words", contexts: ["selection"] },
      { id: MENU_ID, title: "Check with gloss", contexts: ["selection"] },
    ]);
  });

  it("starts in tabs that were open before the installation, and only once in each", async () => {
    queryTabs.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3, discarded: true }, { id: 4 }]);
    // Tab 2 already runs the scripts; the browser protects tab 4.
    sendToTab.mockImplementation(async (id: number) => { if (id === 2) return { ok: true }; throw new Error("no receiver"); });
    executeScript.mockImplementation(async ({ target }) => { if (target.tabId === 4) throw new Error("protected"); return []; });
    startInOpenTabs();
    await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(2));
    expect(queryTabs).toHaveBeenCalledWith({ url: ["http://*/*", "https://*/*"] });
    expect(executeScript.mock.calls.map(([call]) => call)).toEqual([1, 4].map((tabId) => ({
      target: { tabId, allFrames: true }, files: ["content/words.js", "content/main.js"],
    })));
  });

  it("opens only the encoded selection for Check with gloss", async () => {
    clicked({ menuItemId: MENU_ID, selectionText: "A sample", pageUrl: tab.url }, tab);
    await vi.waitFor(() => expect(createTab).toHaveBeenCalledOnce());
    expect(createTab.mock.calls[0][0]).toEqual({ url: "http://localhost:13320/#text=A+sample" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const noServer = () => get.mockImplementation(async (defaults: Record<string, unknown>) => ({ ...defaults, checksEnabled: true }));

  it("stays on the page and offers the Mac app when Check with gloss has nowhere to go", async () => {
    noServer();
    clicked({ menuItemId: MENU_ID, selectionText: "A private sample", pageUrl: tab.url }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledOnce());
    expect(sendToTab.mock.calls[0]).toEqual([7, {
      type: "toast",
      toast: { tone: "info", text: "Checking a selection needs gloss for Mac.", action: "get-mac" },
    }, { frameId: 0 }]);
    expect(createTab).not.toHaveBeenCalled();
    onMessage({ type: "open", target: "get-mac" }, { id: "gloss-extension" }, vi.fn());
    await vi.waitFor(() => expect(createTab).toHaveBeenCalledWith({ url: "https://gloss.li/install#mac" }));
  });

  it("marks the toolbar button where the page cannot show that message", async () => {
    noServer();
    sendToTab.mockRejectedValue(new Error("Receiving end does not exist."));
    clicked({ menuItemId: MENU_ID, selectionText: "A sample" }, tab);
    await vi.waitFor(() => expect(setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: "!" }));
  });

  it("tells the popup that the app is missing, and a page only what it knows", async () => {
    noServer();
    fetchMock.mockImplementation(async () => json({ error: { code: "unauthorized", message: "" } }, 401));
    const ask = async (url: string) => {
      const respond = vi.fn();
      onMessage({ type: "status" }, { id: "gloss-extension", url, tab: url.startsWith("http") ? tab : undefined, frameId: 0 }, respond);
      await vi.waitFor(() => expect(respond).toHaveBeenCalled());
      return respond.mock.calls[0][0].error;
    };
    expect(await ask("chrome-extension://gloss-extension/popup.html")).toBe("no_app");
    expect(await ask("https://private.example/secret")).not.toBe("no_app");
  });

  it("offers the Mac app when a word could not be saved without it", async () => {
    noServer();
    fetchMock.mockImplementation(async () => json({ error: { code: "unauthorized", message: "" } }, 401));
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word" }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledTimes(2));
    expect(sendToTab.mock.calls[1][1].toast).toEqual({ tone: "error", text: "Saving a word needs gloss for Mac.", action: "get-mac" });
  });

  it("saves a selected word with its sentence from the same frame, then shows a toast", async () => {
    fetchMock.mockImplementation(async () => json({ expression: { id: "e1", text: "serendipity", meaning: "", familiarity: "new" }, created: true }));
    sendToTab.mockResolvedValueOnce({ sentence: "The selected word belongs here." });
    clicked({ menuItemId: ADD_MENU_ID, selectionText: " serendipity, ", pageUrl: tab.url, frameId: 4 }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledTimes(2));

    const [url, init] = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/api/expressions/capture"))!;
    expect(url).toBe("http://localhost:13320/api/expressions/capture");
    expect(init).toMatchObject({ method: "POST", credentials: "include", referrerPolicy: "no-referrer", redirect: "error" });
    expect(JSON.parse(init.body)).toEqual({ text: "serendipity", sentence: "The selected word belongs here." });
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("private.example");
    expect(createTab).not.toHaveBeenCalled();
    expect(sendToTab.mock.calls[0]).toEqual([7, {
      type: "capture-sentence",
      selectionText: " serendipity, ",
    }, { frameId: 4 }]);
    expect(sendToTab.mock.calls[1]).toEqual([7, {
      type: "toast",
      toast: { tone: "success", text: "Added “serendipity” to My words.", word: "serendipity", canAddMeaning: true },
    }, { frameId: 0 }]);
  });

  it("reports a missing session without other details", async () => {
    fetchMock.mockResolvedValue(json({ error: { code: "unauthorized", message: "Please sign in again." } }, 401));
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word" }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledTimes(2));
    expect(sendToTab.mock.calls[1][1].toast).toEqual({
      tone: "error",
      text: "The word was not saved. Open gloss in this browser first, then add it again.",
      action: "app",
    });
  });

  it("sends nothing without host permission or a valid address", async () => {
    contains.mockResolvedValueOnce(false);
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word" }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledTimes(2));
    expect(sendToTab.mock.calls[1][1].toast.action).toBe("options");

    get.mockImplementation(async (defaults: Record<string, unknown>) => ({ ...defaults, checksEnabled: true, appOrigin: "http://remote.example" }));
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word" }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledTimes(4));
    expect(sendToTab.mock.calls[3][1].toast.text).toContain("address under Advanced");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a long selection before any request", async () => {
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word ".repeat(30) }, tab);
    await vi.waitFor(() => expect(sendToTab).toHaveBeenCalledOnce());
    expect(sendToTab.mock.calls[0][1].toast.text).toBe("Select a word or a short phrase (up to 80 characters).");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to a toolbar badge where the page has no content script", async () => {
    fetchMock.mockImplementation(async () => json({ expression: { id: "e1", text: "word", meaning: "m", familiarity: "new" }, created: false }));
    sendToTab.mockRejectedValue(new Error("Receiving end does not exist."));
    clicked({ menuItemId: ADD_MENU_ID, selectionText: "word" }, tab);
    await vi.waitFor(() => expect(setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: "✓" }));
    const [, init] = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/api/expressions/capture"))!;
    expect(JSON.parse(init.body)).toEqual({ text: "word" });
  });

  it("ignores unrelated actions and empty selections", async () => {
    clicked({ menuItemId: "another-action", selectionText: "A sample" }, tab);
    clicked({ menuItemId: MENU_ID, selectionText: " " }, tab);
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });

  it("opens settings without navigating text when settings are invalid or unavailable", async () => {
    for (const failure of ["invalid", "unavailable"]) {
      if (failure === "invalid") get.mockResolvedValue({ checksEnabled: true, appOrigin: "http://remote.example" });
      else get.mockRejectedValue(new Error("Storage unavailable"));
      clicked({ menuItemId: MENU_ID, selectionText: "A private sample" }, tab);
      await vi.waitFor(() => expect(openOptions).toHaveBeenCalledTimes(failure === "invalid" ? 1 : 2));
    }
    expect(createTab).not.toHaveBeenCalled();
  });

  it("answers messages asynchronously and only from this extension", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      return input.endsWith("/api/me")
        ? json({ learner: { id: "learner-1", displayName: "Ana" }, accessMode: "hosted", aiEnabled: true })
        : json({ expressions: [{ expression: { id: "e1", text: "ubiquitous", meaning: "everywhere" } }] });
    });
    const respond = vi.fn();
    expect(onMessage({ type: "words" }, { id: "gloss-extension" }, respond)).toBe(true);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({
      ok: true,
      identity: { learnerId: "learner-1", origin: "http://localhost:13320" },
      words: [{ id: "e1", text: "ubiquitous", meaning: "everywhere", ipa: null }],
    }));

    const stranger = vi.fn();
    onMessage({ type: "words" }, { id: "another-extension" }, stranger);
    await vi.waitFor(() => expect(stranger).toHaveBeenCalledWith({ ok: false, error: "invalid" }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:13320/api/me",
      "http://localhost:13320/api/meta",
      "http://localhost:13320/api/expressions",
      "http://localhost:13320/api/me",
    ]);
  });
});
