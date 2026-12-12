import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import "../extension/packaging/writing-api";

// The test harness mirrors loosely typed DOM and extension message envelopes.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Message = Record<string, any>;
type Identity = { learnerId: string; origin: string } | null;
type TimerRecord = { id: number; at: number; callback: () => unknown; cancelled: boolean };
type Handler = (message: Message) => unknown;

class FakeElement {
  tagName: string;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  parentElement: FakeElement | null = null;
  isConnected = true;
  readOnly = false;
  disabled = false;
  isContentEditable = false;
  height = 40;

  constructor(tagName = "DIV") { this.tagName = tagName; }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  closest(selector: string): FakeElement | null {
    if (selector.includes("[hidden]") && this.attributes.hidden !== undefined) return this;
    if (selector.includes("aria-hidden") && this.attributes["aria-hidden"] === "true") return this;
    if (selector.includes("data-gloss") && this.attributes["data-gloss"] === "off") return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  getBoundingClientRect() { return { left: 30, top: 40, right: 300, bottom: 80, width: 270, height: this.height }; }
  focus(): void { /* Focus is controlled by the test document. */ }
}

class FakeInput extends FakeElement {
  value: string;
  selectionStart = 0;
  selectionEnd = 0;
  constructor(value: string, height = 40) { super("INPUT"); this.value = value; this.height = height; }
  setSelectionRange(start: number, end: number): void { this.selectionStart = start; this.selectionEnd = end; }
}

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() {
    this.promise = new Promise<T>((resolve) => { this.resolve = resolve; });
  }
}

function harness(options: {
  identity?: Identity;
  handler?: Handler;
  localSuggestions?: (text: string) => unknown[];
  learningResponse?: Message;
  expressions?: unknown[];
  todayWords?: Message[];
  ownWords?: Message[];
  geometryRects?: boolean;
  randomUUID?: boolean;
  fieldKind?: "input" | "textarea" | "editable";
} = {}) {
  let currentIdentity = options.identity === undefined ? { learnerId: "learner-a", origin: "https://gloss.test" } : options.identity;
  let now = 1_800_000_000_000;
  let timerId = 0;
  let fieldId = 0;
  const timers: TimerRecord[] = [];
  const messages: Message[] = [];
  const listeners = new Map<string, ((event: any) => void)[]>();
  const windowListeners = new Map<string, ((event: any) => void)[]>();
  const observers: FakeMutationObserver[] = [];
  const resizeObservers: Array<{ targets: Set<unknown>; disconnected: boolean }> = [];
  const lines: unknown[][] = [];
  const ownUseMarks: unknown[][] = [];
  const reminders: Message[][] = [];
  const todayTips: Message[][] = [];
  const toasts: Message[] = [];
  const panel = {
    field: null as FakeElement | null,
    open: false,
    model: null as Message | null,
    handlers: {} as Record<string, (...args: any[]) => unknown>,
    setEnabled(value: boolean) { if (!value) this.close(); },
    setField(field: FakeElement | null) { this.field = field; if (!field && this.open) this.close(); },
    widgetElement() { return { isConnected: true, hidden: false, getBoundingClientRect: () => ({ left: 100, top: 100, right: 134, bottom: 134 }) }; },
    render(model: Message, handlers: Record<string, (...args: any[]) => unknown>) { this.model = model; this.handlers = handlers; },
    isOpen() { return this.open; },
    isOwnNode(node: unknown) { return node === this; },
    openRail() { this.handlers.onOpen?.(); this.open = true; },
    close() { if (!this.open) return; this.open = false; this.handlers.onClose?.(); },
    tab(tab: string) { this.handlers.onTab?.(tab); },
  };
  const document = {
    activeElement: null as FakeElement | null,
    hidden: false,
    documentElement: new FakeElement("HTML"),
    addEventListener(type: string, listener: (event: any) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener));
    },
  };
  const setTimer = (callback: () => unknown, delay = 0) => {
    const timer = { id: ++timerId, at: now + delay, callback, cancelled: false };
    timers.push(timer);
    return timer.id;
  };
  class FakeMutationObserver {
    constructor(private readonly callback: (records: any[]) => void) { observers.push(this); }
    options: Record<string, unknown> | null = null;
    connected = false;
    observe(_target: unknown, optionsValue: Record<string, unknown>) { this.options = optionsValue; this.connected = true; }
    disconnect() { this.connected = false; }
    trigger(records: any[]) { this.callback(records); }
  }
  class FakeResizeObserver {
    readonly targets = new Set<unknown>();
    disconnected = false;
    constructor() { resizeObservers.push(this); }
    observe(target: unknown) { this.targets.add(target); this.disconnected = false; }
    unobserve(target: unknown) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); this.disconnected = true; }
  }
  const addWindowListener = (type: string, listener: (event: any) => void) => {
    windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
  };
  const removeWindowListener = (type: string, listener: (event: any) => void) => {
    windowListeners.set(type, (windowListeners.get(type) ?? []).filter((item) => item !== listener));
  };
  const context: Record<string, any> = {
    Element: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: class extends FakeElement {},
    document,
    window: {
      addEventListener: addWindowListener, removeEventListener: removeWindowListener,
      setTimeout: setTimer,
      clearTimeout(id: number) { const timer = timers.find((item) => item.id === id); if (timer) timer.cancelled = true; },
      requestAnimationFrame(callback: () => unknown) { return setTimer(callback, 16); },
      cancelAnimationFrame(id: number) { const timer = timers.find((item) => item.id === id); if (timer) timer.cancelled = true; },
      innerWidth: 1200, innerHeight: 900,
    },
    Date: class extends Date { static now() { return now; } },
    crypto: options.randomUUID === false ? {} : { randomUUID: () => `00000000-0000-4000-8000-${String(++fieldId).padStart(12, "0")}` },
    setTimeout: setTimer,
    clearTimeout(id: number) { const timer = timers.find((item) => item.id === id); if (timer) timer.cancelled = true; },
    requestAnimationFrame(callback: () => unknown) { return setTimer(callback, 16); },
    cancelAnimationFrame(id: number) { const timer = timers.find((item) => item.id === id); if (timer) timer.cancelled = true; },
    getComputedStyle(element: FakeElement) { return { display: element.style.display ?? "block", visibility: element.style.visibility ?? "visible" }; },
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
    glossUi: {
      isOwnNode: () => false,
      setLines(_state: unknown, next: unknown[]) { lines.push(next); },
      setOwnUseMarks(_state: unknown, next: unknown[]) { ownUseMarks.push(next); },
      showTodayReminder(_anchor: unknown, words: Message[]) { todayTips.length = 0; reminders.push(words); return words.length > 0; },
      showTodayWords(_anchor: unknown, words: Message[]) { reminders.length = 0; todayTips.push(words); },
      hideDailyTip() { todayTips.length = 0; },
      hideTodayReminder() { reminders.length = 0; },
      setNotice() {},
      showCard() {},
      hideCard() {},
      showToast(data: Message) { toasts.push(data); setTimer(() => undefined, 5_000); },
      hideToast() {},
    },
    glossPanel: panel,
  };
  const handles = new WeakMap<FakeInput, any>();
  const versions = new WeakMap<FakeInput, { rawText: string; version: number }>();
  const fieldApi: Record<string, any> = {
    resolve(target: unknown) {
      if (!(target instanceof FakeInput) || !target.isConnected || target.disabled || target.readOnly
        || target.getAttribute("type") === "password" || target.closest('[data-gloss="off"]')) return null;
      const autocomplete = target.getAttribute("autocomplete");
      if (autocomplete && !["on", "off"].includes(autocomplete)) return null;
      let field = handles.get(target);
      if (!field) {
        field = Object.freeze({ element: target, kind: options.fieldKind ?? "input", adapter: {} });
        handles.set(target, field);
      }
      return field;
    },
    unsupportedEditorIn() { return null; },
    snapshot(field: { element: FakeInput; kind: string }) {
      if (!fieldApi.resolve(field.element)) return null;
      const rawText = field.element.value;
      const old = versions.get(field.element);
      const version = old ? old.version + Number(old.rawText !== rawText) : 1;
      versions.set(field.element, { rawText, version });
      const text = rawText.normalize("NFC").replace(/\r\n?/g, "\n");
      return {
        element: field.element, kind: field.kind, rawText, text, version,
        map: {
          normalizedToRaw: Array.from({ length: text.length + 1 }, (_item, index) => index),
          rawToNormalized: Array.from({ length: rawText.length + 1 }, (_item, index) => index),
        },
        segments: [],
      };
    },
    selectionOffset(field: { element: FakeInput }) { return field.element.selectionStart; },
    async apply(field: { element: FakeInput; kind: string }, snapshot: { text: string }, range: Message): Promise<any> {
      const expected = snapshot.text.slice(0, range.start) + range.replacement + snapshot.text.slice(range.end);
      field.element.value = expected;
      return { ok: true, snapshot: fieldApi.snapshot(field) };
    },
  };
  context.glossFields = fieldApi;
  context.glossGeometry = { measure: options.geometryRects
    ? (_field: unknown, _snapshot: unknown, range: Message) => [{
      left: Number(range.start) * 8, top: 42, right: Number(range.end) * 8,
      bottom: 58, width: (Number(range.end) - Number(range.start)) * 8, height: 16,
    }]
    : () => [] };
  const shared = (globalThis as typeof globalThis & { GlossWriting: Record<string, any> }).GlossWriting;
  const detectors: FakeDetector[] = [];
  class FakeDetector {
    private readonly detect: (sentences: Message[]) => Promise<Message>;
    private readonly listeners = new Set<() => void>();
    private readonly handled = new Set<string>();
    // Mirrors the real detector: a sentence is asked about once per session
    // and its answer survives a pause, so hiding the page does not resend it.
    private readonly cache = new Map<string, Message>();
    private timer = 0;
    private status = "idle";
    constructor(config: { detect: (sentences: Message[]) => Promise<Message>; pauseMs: number }) {
      this.detect = config.detect;
      this.pauseMs = config.pauseMs;
      detectors.push(this);
    }
    private readonly pauseMs: number;
    subscribe(listener: () => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    private emit() { for (const listener of this.listeners) listener(); }
    getStatus() { return this.status; }
    stop() { context.clearTimeout(this.timer); this.status = "idle"; }
    markHandled(id: string) { this.handled.add(id); this.emit(); }
    knownCount() { return this.cache.size; }
    flagsFor(text: string, holds: { start: number; end: number }[]) {
      return shared.splitSentences(text).flatMap((sentence: Message) => {
        const id = `${sentence.start}:${sentence.text}`;
        const scores = this.cache.get(id);
        if (!scores || this.handled.has(id)) return [];
        if (holds.some((range) => range.start < sentence.end && sentence.start < range.end)) return [];
        const categories = Object.keys(scores).filter((category) => scores[category] >= 0.5);
        return categories.length ? [{ id, start: sentence.start, end: sentence.end, text: sentence.text, scores, categories }] : [];
      });
    }
    schedule(read: () => Message) {
      context.clearTimeout(this.timer);
      this.timer = context.setTimeout(() => { void this.run(read); }, this.pauseMs);
    }
    private async run(read: () => Message) {
      const input = read();
      const candidates = shared.detectableSentences(input.text).filter((sentence: Message) =>
        !input.holdRanges.some((range: Message) => range.start < sentence.end && sentence.start < range.end)
        && !this.cache.has(`${sentence.start}:${sentence.text}`));
      if (!candidates.length) return;
      this.status = "scanning";
      this.emit();
      const items = candidates.map((sentence: Message) => ({ hash: `${sentence.start}:${sentence.text}`, text: sentence.text, localRanges: [] }));
      const answer = await this.detect(items);
      if (answer.ok) {
        const resultByHash = new Map((answer.results ?? []).map((item: Message) => [item.hash, item.scores]));
        for (const sentence of candidates) {
          const scores = resultByHash.get(`${sentence.start}:${sentence.text}`) as Message | undefined;
          if (scores) this.cache.set(`${sentence.start}:${sentence.text}`, scores);
        }
      }
      this.status = "idle";
      this.emit();
    }
  }
  context.GlossWriting = { ...shared, SentenceDetector: FakeDetector };
  context.panel = panel;
  const source = readFileSync("extension/content/writing-controller.js", "utf8");
  runInNewContext(source, context);
  const controller = context.glossWritingChecks as {
    setEnabled(value: boolean, send: (message: Message) => unknown): void;
    isEnabled(): boolean;
    unsupportedEditorOnPage(): string | null;
  };
  const field = (value: string, height = 40) => {
    const element = new FakeInput(value, height);
    element.parentElement = document.documentElement;
    document.activeElement = element;
    fire("focusin", element);
    return element;
  };
  const defaultResponse = (message: Message): any => {
    const identity = currentIdentity ? { ...currentIdentity } : undefined;
    if (message.type === "status") return currentIdentity ? { ok: true, identity } : { ok: false, error: "signed_out" };
    if (message.type === "words") return currentIdentity ? { ok: true, identity, expressions: options.expressions ?? [] } : { ok: false, error: "signed_out" };
    if (message.type === "today-words") return currentIdentity ? {
      ok: true, identity, day: "2026-11-17", words: options.todayWords ?? [], ownWords: options.ownWords ?? [],
    } : { ok: false, error: "signed_out" };
    if (message.type === "own-use") return currentIdentity ? {
      ok: true, identity, day: "2026-11-17", recorded: message.wordIds,
      words: (options.todayWords ?? []).map((word) => ({ ...word, usedToday: message.wordIds.includes(word.id) || word.usedToday })),
    } : { ok: false, error: "signed_out" };
    if (message.type === "local-check") {
      const suggestions = options.localSuggestions?.(message.text) ?? [];
      return { ok: true, fieldId: message.fieldId, text: message.text, suggestions };
    }
    if (message.type === "detect") return {
      ok: true, identity,
      sentences: message.sentences.map((sentence: Message) => ({ hash: sentence.hash, needs_correction: 1, needs_clarity: 0, needs_word_choice: 0 })),
    };
    if (message.type === "analyze") {
      const original = message.text.slice(0, 1);
      return {
        ok: true, identity, textHash: "text-hash", contextToken: `context-${message.fieldId}`,
        suggestions: [{ id: `ai-${message.fieldId}-${message.text}`, category: "error", start: 0, end: 1, original, replacement: "W", meaningChange: false }],
      };
    }
    if (message.type === "learning") return options.learningResponse ?? { ok: true, identity, textHash: "learning-hash", contextToken: "learning-context", suggestions: [] };
    if (message.type === "writing-evidence") return { ok: true, identity, expressionIds: [] };
    return { ok: true };
  };
  let handler = options.handler;
  const send = (message: Message) => {
    messages.push(message);
    const response = handler?.(message);
    return response === undefined ? defaultResponse(message) : response;
  };
  controller.setEnabled(true, send);

  async function flush() {
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
  }
  async function advance(ms: number) {
    const target = now + ms;
    for (let index = 0; index < 100; index += 1) {
      const next = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cancelled = true;
      now = next.at;
      next.callback();
      await flush();
    }
    now = target;
    await flush();
  }
  function fire(type: string, target: FakeElement, detail: Record<string, unknown> = {}) {
    const event = { target, isTrusted: false, composedPath: () => [target], preventDefault() {}, ...detail };
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  }
  function fireDocument(type: string) {
    const event = { target: document, composedPath: () => [], preventDefault() {} };
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  }
  function focus(target: FakeInput) {
    document.activeElement = target;
    fire("focusin", target);
  }
  function change(target: FakeInput, value: string, inputType = "insertText") {
    fire("beforeinput", target, { isTrusted: true, inputType });
    target.value = value;
    target.selectionStart = value.length;
    target.selectionEnd = value.length;
    fire("input", target, { isTrusted: true, inputType });
  }
  function mutate(records: any[]) { observers.at(-1)?.trigger(records); }

  return {
    controller, context, document, field, focus, change, fire, fireDocument, advance, flush, send, messages, panel, lines, ownUseMarks, reminders, todayTips, toasts, observers, resizeObservers, detectors, timers, listeners, windowListeners,
    time: () => now,
    setIdentity(value: Identity) { currentIdentity = value; },
    setHandler(value: Handler) { handler = value; },
    fieldApi,
    mutate,
  };
}

describe("active writing controller", () => {
  it("records typed forms for saved, starter and Word check entries with the panel closed", async () => {
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      todayWords: [{ id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: false }],
      ownWords: [
        { id: "saved-id", text: "bottleneck" },
        { id: "starter-id", text: "take off" },
        { id: "word-check-id", text: "leave" },
      ],
    });
    const input = h.field("");
    await h.flush();
    const text = "Bottlenecks took off; leaves soon.";
    h.change(input, text);
    await h.flush();
    const report = h.messages.find((message) => message.type === "own-use");
    expect(h.panel.open).toBe(false);
    expect(report).toMatchObject({ wordIds: ["saved-id", "starter-id", "word-check-id"] });
    expect(report).not.toHaveProperty("text");
    expect(JSON.stringify(report)).not.toContain(text);
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0].map((word) => word.text)).toEqual(["bottleneck"]);

    await h.advance(16);
    expect(h.ownUseMarks.at(-1)).toEqual(expect.arrayContaining([expect.objectContaining({ today: true })]));
    expect(input.value).toBe(text);
    expect(input.selectionStart).toBe(text.length);
    await h.advance(2000);
    await h.advance(16);
    expect(h.ownUseMarks.at(-1)).toEqual([]);
    expect(input.value).toBe(text);
    expect(input.selectionStart).toBe(text.length);
  });

  it("never tracks a field shorter than the 38px minimum", async () => {
    const h = harness();
    const input = h.field("A short single-line field.", 28);
    await h.flush();
    h.change(input, "A short single-line field changed.");
    await h.advance(2000);

    expect(h.panel.field).toBeNull();
    expect(h.panel.model).toBeNull();
    expect(h.messages).toEqual([]);
    expect(h.resizeObservers.every((observer) => observer.targets.size === 0)).toBe(true);
  });

  it("limits the first-typing reminder to long-form writing fields", async () => {
    const h = harness({
      todayWords: [{ id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: false }],
      ownWords: [{ id: "saved-id", text: "bottleneck" }],
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "bottleneck ");
    await h.flush();
    expect(h.reminders).toHaveLength(0);
  });

  it("batches own-use IDs without sending the field text", async () => {
    const suffix = (number: number) => {
      let value = number;
      let result = "";
      do {
        result = String.fromCharCode(97 + value % 26) + result;
        value = Math.floor(value / 26) - 1;
      } while (value >= 0);
      return result;
    };
    const ownWords = Array.from({ length: 51 }, (_, index) => ({
      id: `word-${index}`,
      text: `entry${suffix(index)}`,
    }));
    const h = harness({ ownWords });
    const input = h.field("");
    await h.flush();
    const text = `${ownWords.map((word) => word.text).join(" ")} `;
    h.change(input, text);
    await h.flush();

    const reports = h.messages.filter((message) => message.type === "own-use");
    expect(reports.map((report) => report.wordIds?.length)).toEqual([50, 1]);
    expect(reports.flatMap((report) => report.wordIds).sort()).toEqual(ownWords.map((word) => word.id).sort());
    expect(reports.every((report) => !Object.hasOwn(report, "text") && !JSON.stringify(report).includes(text))).toBe(true);
  });

  it("does not count pasted words or a word supplied by a gloss suggestion", async () => {
    const ownWord = { id: "saved-id", text: "bottleneck" };
    const pasted = harness({ ownWords: [ownWord] });
    const pastedInput = pasted.field("");
    await pasted.flush();
    pasted.change(pastedInput, "bottleneck", "insertFromPaste");
    pasted.change(pastedInput, "bottlenecks", "insertText");
    await pasted.flush();
    expect(pasted.messages.some((message) => message.type === "own-use")).toBe(false);

    const suggested = harness({
      ownWords: [ownWord],
      localSuggestions: (text) => text === "bottlneck" ? [{
        id: "suggested-word", category: "error", start: 0, end: 9,
        original: "bottlneck", replacement: "bottleneck", reason: "Use the saved word.", meaningChange: false,
      }] : [],
    });
    const suggestedInput = suggested.field("");
    await suggested.flush();
    suggested.change(suggestedInput, "bottlneck");
    await suggested.advance(280);
    suggested.panel.openRail();
    await suggested.advance(16);
    suggested.panel.handlers.onApply("suggested-word");
    await suggested.flush();
    expect(suggestedInput.value).toBe("bottleneck");
    expect(suggested.messages.some((message) => message.type === "own-use")).toBe(false);
  });

  it("keeps ready and pasted text out of paid requests and detects only a typed sentence", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    expect(h.messages.map((message) => message.type)).toEqual(["status", "today-words", "words"]);
    h.change(input, "First sentence. Second sentence. Third sentence.", "insertFromPaste");
    await h.advance(800);
    expect(h.messages.filter((message) => ["detect", "analyze", "learning", "writing-evidence"].includes(message.type))).toHaveLength(0);

    h.change(input, "First sentence. Second sentence changed. Third sentence.");
    await h.advance(800);
    const detect = h.messages.find((message) => message.type === "detect");
    expect(detect?.sentences.map((sentence: Message) => sentence.text)).toEqual(["Second sentence changed."]);
    // A likely correction is proofread on its own while the panel stays closed.
    const analyzed = h.messages.find((message) => message.type === "analyze");
    expect(analyzed?.text).toBe("Second sentence changed.");
    expect(h.panel.open).toBe(false);
    await h.advance(16);
    expect(h.panel.model?.counts?.ai).toBe(1);
  });

  it("bounds local checks to 6,000 characters and reports local failure without cloud fallback", async () => {
    const h = harness({ handler: (message) => message.type === "local-check"
      ? { ok: false, error: "unavailable" }
      : undefined });
    const input = h.field(`${"First sentence. ".repeat(600)}caret here.`);
    input.selectionStart = 7000;
    await h.advance(280);
    const local = h.messages.find((message) => message.type === "local-check");
    expect(local?.text).toHaveLength(6000);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Device checks off");
    expect(h.messages.some((message) => ["detect", "analyze", "learning"].includes(message.type))).toBe(false);
  });

  it("sends decomposed field text to the active local checker in NFC", async () => {
    const h = harness();
    const input = h.field("Cafe\u0301 is fine.");
    await h.advance(280);
    const local = h.messages.find((message) => message.type === "local-check");
    expect(local?.text).toBe("Café is fine.");
    expect(input.isConnected).toBe(true);
    expect(h.panel.field).toBe(input);
  });

  it("untracks a field that becomes a password and drops its delayed local reply", async () => {
    const reply = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "local-check" ? reply.promise : undefined });
    const input = h.field("A normal typed sentence.");
    await h.advance(280);
    expect(h.messages.some((message) => message.type === "local-check")).toBe(true);
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    expect(h.panel.field).toBeNull();
    reply.resolve({ ok: true, fieldId: "old-field", text: input.value, suggestions: [] });
    await h.flush();
    h.change(input, "New password value.");
    await h.advance(2000);
    expect(h.messages.filter((message) => message.type === "local-check")).toHaveLength(1);
    expect(h.messages.some((message) => ["detect", "analyze", "learning", "writing-evidence"].includes(message.type))).toBe(false);
  });

  it("honors a site opt-out before its local debounce fires", async () => {
    const h = harness();
    const input = h.field("A normal sentence on an opted out site.");
    input.setAttribute("data-gloss", "off");
    h.mutate([{ type: "attributes", target: input, attributeName: "data-gloss" }]);
    await h.advance(2000);
    expect(h.messages.some((message) => ["local-check", "detect", "analyze", "learning", "writing-evidence"].includes(message.type))).toBe(false);
    expect(h.panel.field).toBeNull();
  });

  it("drops a late detector reply when a field becomes a password or site checks stop", async () => {
    const answer = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "detect" ? answer.promise : undefined });
    const input = h.field("A sentence to change.");
    await h.flush();
    h.change(input, "A sentence to change safely.");
    await h.advance(800);
    expect(h.messages.some((message) => message.type === "detect")).toBe(true);
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    answer.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      sentences: h.messages.find((message) => message.type === "detect")?.sentences.map((sentence: Message) => ({
        hash: sentence.hash, needs_correction: 1, needs_clarity: 0, needs_word_choice: 0,
      })),
    });
    await h.flush();
    expect(h.messages.some((message) => message.type === "analyze" || message.type === "decide")).toBe(false);

    const pending = new Deferred<Message>();
    const stopped = harness({ handler: (message) => message.type === "detect" ? pending.promise : undefined });
    const second = stopped.field("A different sentence.");
    await stopped.flush();
    stopped.change(second, "A different sentence changed.");
    await stopped.advance(800);
    stopped.controller.setEnabled(false, stopped.send);
    pending.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      sentences: stopped.messages.find((message) => message.type === "detect")?.sentences.map((sentence: Message) => ({
        hash: sentence.hash, needs_correction: 1, needs_clarity: 0, needs_word_choice: 0,
      })),
    });
    await stopped.flush();
    expect(stopped.controller.isEnabled()).toBe(false);
    expect(stopped.messages.some((message) => message.type === "analyze" || message.type === "decide")).toBe(false);
  });

  it("keeps zero-width local suggestions and marks trusted deletions for detection", async () => {
    const h = harness({ localSuggestions: (text) => [{
      id: "insert-comma", category: "error", start: text.length, end: text.length,
      original: "", replacement: ",", reason: "Add punctuation.", meaningChange: false,
    }] });
    h.field("A short sentence.");
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions.some((item: Message) => item.id === "insert-comma")).toBe(true);

    const deletion = harness();
    const second = deletion.field("Sentence with deletion.");
    await deletion.flush();
    deletion.change(second, "Sentence with .", "deleteContentBackward");
    await deletion.advance(800);
    const detected = deletion.messages.find((message) => message.type === "detect");
    expect(detected?.sentences.map((sentence: Message) => sentence.text)).toEqual(["Sentence with ."]);
  });

  it("keeps an applied-and-undone phrase excluded from Learning evidence", async () => {
    const phrase = "sampleword";
    const initial = `I used ${phrase} here.`;
    const firstStart = initial.indexOf(phrase);
    const h = harness({
      randomUUID: false,
      expressions: [{ id: "saved-word", text: phrase, meaning: "A saved word", ipa: null }],
      localSuggestions: (text) => {
        const start = text.indexOf(phrase);
        return start < 0 ? [] : [{
          id: "replace-saved-word", category: "error", start, end: start + phrase.length,
          original: phrase, replacement: "otherword", reason: "Test replacement.", meaningChange: false,
        }];
      },
    });
    const input = h.field(initial);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.[0]?.id).toBe("replace-saved-word");
    h.panel.handlers.onApply("replace-saved-word");
    await h.flush();
    expect(input.value).toBe("I used otherword here.");

    h.change(input, initial, "historyUndo");
    h.change(input, `${initial} ${phrase}`, "insertText");
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);

    const newPhraseStart = input.value.lastIndexOf(phrase);
    const learningItems = h.panel.model?.suggestions ?? [];
    expect(learningItems.filter((item: Message) => item.origin === "learning").map((item: Message) => item.start)).toEqual([newPhraseStart]);
    const evidence = h.messages.find((message) => message.type === "writing-evidence");
    expect(evidence?.documentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(evidence?.text).toBe(input.value);
    expect(evidence?.assistedRanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) }),
    ]));
    const oldPhraseRange = { start: firstStart, end: firstStart + phrase.length };
    const newPhraseRange = { start: newPhraseStart, end: newPhraseStart + phrase.length };
    expect(evidence?.assistedRanges.some((range: Message) => range.start <= oldPhraseRange.start && range.end >= oldPhraseRange.end)).toBe(true);
    expect(evidence?.assistedRanges.some((range: Message) => range.start < newPhraseRange.end && newPhraseRange.start < range.end)).toBe(false);
  });

  it("keeps help assisted when native Undo and later typing arrive before Apply confirmation", async () => {
    const initial = "The opening sentence.";
    const pasted = `${initial} Pasted sentence.`;
    const beforeApply = `${pasted} I goed.`;
    const finalText = `${beforeApply} I also used goed and trulytyped.`;
    const h = harness({
      expressions: [
        { id: "saved-goed", text: "goed", meaning: "A saved word", ipa: null },
        { id: "saved-trulytyped", text: "trulytyped", meaning: "A typed token", ipa: null },
      ],
      localSuggestions: (text) => {
        const start = text.indexOf("goed");
        return start < 0 ? [] : [{
          id: "fix-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "good", reason: "Test correction.", meaningChange: false,
        }];
      },
    });
    const input = h.field(initial);
    h.change(input, pasted, "insertFromPaste");
    await h.advance(280);
    await h.flush();
    h.change(input, beforeApply, "insertText");
    await h.advance(280);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.id === "fix-goed")).toBe(true);

    h.panel.handlers.onApply("fix-goed");
    expect(input.value).toBe(beforeApply.replace("goed", "good"));
    h.change(input, beforeApply, "historyUndo");
    h.change(input, finalText, "insertText");
    await h.flush();
    expect(input.value).toBe(finalText);
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);

    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    const evidence = h.messages.find((message) => message.type === "writing-evidence");
    expect(evidence?.text).toBe(finalText);
    const ranges = evidence?.assistedRanges as { start: number; end: number }[];
    const restoredStart = finalText.indexOf("goed");
    const laterStart = finalText.lastIndexOf("goed");
    const newTokenStart = finalText.indexOf("trulytyped");
    expect(ranges.some((range) => range.start <= restoredStart && range.end >= restoredStart + 4)).toBe(true);
    expect(ranges.some((range) => range.start < laterStart + 4 && laterStart < range.end)).toBe(false);
    expect(ranges.some((range) => range.start < newTokenStart + "trulytyped".length && newTokenStart < range.end)).toBe(false);
  });

  it("keeps an AI queue from sending its second sentence after the panel closes", async () => {
    const firstAnalysis = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "analyze" ? firstAnalysis.promise : undefined });
    const input = h.field("First sentence. Second sentence.");
    await h.flush();
    h.change(input, "First sentence changed. Second sentence changed.");
    await h.advance(800);
    // The first flagged sentence is proofread on its own; the panel stays closed.
    expect(h.panel.open).toBe(false);
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(1);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(2);
    h.panel.close();
    firstAnalysis.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token", suggestions: [],
    });
    await h.flush();
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(2);
  });

  it("checks identity again before applying cached AI help and never accepts a rejected apply", async () => {
    const h = harness();
    const input = h.field("Bad sentence.");
    await h.flush();
    h.change(input, "Bad sentence typed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const suggestion = h.panel.model?.suggestions?.[0];
    expect(suggestion?.source).toBe("ai");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    h.panel.handlers.onApply(suggestion.id);
    await h.flush();
    expect(input.value).toBe("Bad sentence typed.");
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);

    // Recreate an A-bound suggestion, then let the native adapter reject it.
    h.setIdentity({ learnerId: "learner-a", origin: "https://gloss.test" });
    h.focus(input);
    await h.flush();
    h.change(input, "Bad sentence typed again.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const again = h.panel.model?.suggestions?.[0];
    expect(again?.source).toBe("ai");
    h.fieldApi.apply = async () => ({ ok: false, reason: "rejected" });
    h.panel.handlers.onApply(again.id);
    await h.flush();
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);
  });

  it("rejects writing replies that put identity only at the top level", async () => {
    const h = harness({ handler: (message) => message.type === "analyze" ? {
      ok: true, learnerId: "learner-a", origin: "https://gloss.test",
      textHash: "hash", contextToken: "token", suggestions: [],
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions).toEqual([]);
    expect(h.panel.model?.statusLine?.text).toBe("Check didn't finish");
    expect(h.panel.model?.statusLine?.action?.label).toBe("Try again");
    expect(h.panel.model?.flags).toEqual([]);
  });

  it("shows the provider pause and offers the existing Providers page when no fallback is set", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "analyze" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine?.text).toBe("AI paused");
    expect(h.panel.model?.statusLine?.reason).toMatch(/no fallback is set/i);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Set a fallback");
    expect(h.panel.model?.problem).toBe(true);
    h.panel.handlers.onStatusAction();
    expect(h.messages.some((message) => message.type === "open" && message.target === "fallback")).toBe(true);
    expect(h.messages.some((message) => message.type === "open" && message.target === "settings")).toBe(false);
  });

  it("tells the toolbar icon about a lasting problem and takes the dot off when it is gone", async () => {
    const retryAt = 1_800_000_060_000;
    let paused = true;
    const h = harness({ handler: (message) => message.type === "analyze" && paused ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const dots = () => h.messages.filter((message) => message.type === "problem-dot").map((message) => message.on);
    expect(dots()).toEqual([true]);
    expect(h.panel.model?.problem).toBe(true);
    paused = false;
    h.panel.tab("checks");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine ?? null).toBeNull();
    // The pause itself outlives the tab: the dot stays until it ends.
    expect(dots().at(-1)).toBe(true);
  });

  it("does not show a fallback link when one is already configured", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "analyze" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine?.text).toBe("AI paused");
    expect(h.panel.model?.statusLine?.reason).not.toMatch(/no fallback is set/i);
    expect(h.panel.model?.statusLine?.action).toBeNull();
  });

  it("does not show a pause notice when a fallback returns an AI check", async () => {
    const text = "A typed sentence changed.";
    const start = text.indexOf("changed");
    const h = harness({ handler: (message) => message.type === "analyze" ? {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token",
      suggestions: [{ id: "fallback-result", category: "error", start, end: start + "changed".length,
        original: "changed", replacement: "updated", reason: "A clearer word.", meaningChange: false }],
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, text);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine ?? null).toBeNull();
    expect(h.panel.model?.problem).toBe(false);
    expect(h.panel.model?.suggestions?.some((suggestion: Message) => suggestion.id === "fallback-result")).toBe(true);
  });

  it("shows the pause when automatic sentence detection hits the provider limit", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "detect" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A sentence.");
    await h.flush();
    h.change(input, "A sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.messages.some((message) => message.type === "detect")).toBe(true);
    expect(h.panel.model?.statusLine?.text).toBe("AI paused");
    expect(h.panel.model?.statusLine?.action?.label).toBe("Set a fallback");
  });

  it("shows the same actionable setup sentence in the AI tab and drops provider text", async () => {
    const cases = [
      ["provider_key_missing", "Key missing"],
      ["model_not_selected", "No model chosen"],
      ["provider_key_rejected", "Key not working"],
    ];
    for (const [error, message] of cases) {
      const h = harness({ handler: (request) => request.type === "analyze"
        ? { ok: false, error, providerMessage: "raw provider error with key sk-secret" }
        : undefined });
      const input = h.field("A typed sentence.");
      await h.flush();
      h.change(input, "A typed sentence changed.");
      await h.advance(800);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);

      expect(h.panel.model?.statusLine?.text).toBe(message);
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("raw provider error");
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("sk-secret");
    }
  });

  it("keeps setup causes from detection in the AI tab without displaying provider text", async () => {
    for (const [error, message] of [
      ["provider_key_missing", "Key missing"],
      ["model_not_selected", "No model chosen"],
      ["provider_key_rejected", "Key not working"],
    ]) {
      const h = harness({ handler: (request) => request.type === "detect"
        ? { ok: false, error, providerMessage: "provider raw error sk-secret" }
        : undefined });
      const input = h.field("A typed sentence.");
      await h.flush();
      h.change(input, "A typed sentence changed.");
      await h.advance(800);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);

      expect(h.panel.model?.statusLine?.text).toBe(message);
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("provider raw error");
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("sk-secret");
    }
  });

  it("does not accept an AI suggestion after the field changes to password", async () => {
    const h = harness();
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const suggestion = h.panel.model?.suggestions?.[0];
    expect(suggestion?.source).toBe("ai");
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    h.panel.handlers.onApply(suggestion.id);
    await h.flush();
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);
  });

  it("caps remote Learning suggestions at two and displays model failure plainly", async () => {
    const h = harness({ learningResponse: {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "learning-hash", contextToken: "learning-context",
      suggestions: [
        { id: "learn-1", start: 15, end: 20, original: "typed", replacement: "phrase one" },
        { id: "learn-2", start: 15, end: 20, original: "typed", replacement: "phrase two" },
      ],
    } });
    const input = h.field("First sentence. Second sentence. Third sentence.");
    await h.flush();
    h.change(input, "First sentence typed. Second sentence typed. Third sentence typed.");
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    expect(h.messages.filter((message) => message.type === "learning")).toHaveLength(1);

    const failed = harness({ handler: (message) => message.type === "learning"
      ? { ok: false, error: "unavailable" }
      : undefined });
    const second = failed.field("First sentence.");
    await failed.flush();
    failed.change(second, "First sentence typed.");
    failed.panel.openRail();
    failed.panel.tab("learning");
    await failed.flush();
    await failed.advance(16);
    expect(failed.panel.model?.statusLine?.text).toBe("Offline");
    expect(failed.panel.model?.statusLine?.action?.label).toBe("Try again");
    failed.panel.handlers.onStatusAction();
    expect(failed.messages.some((message) => message.type === "open")).toBe(false);
    expect(failed.messages.some((message) => message.type === "analyze")).toBe(false);
  });

  it("reports an exhausted daily allowance in Learning without an address hint", async () => {
    const h = harness({ handler: (message) => message.type === "learning"
      ? { ok: false, error: "quota" }
      : undefined });
    const input = h.field("A sentence typed by the learner.");
    await h.flush();
    h.change(input, "A sentence the learner typed today.");
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine?.text).toBe("Checks used up");
    expect(h.panel.model?.statusLine?.action?.label).toBe("Open gloss");
    h.panel.handlers.onStatusAction();
    expect(h.messages.some((message) => message.type === "open" && message.target === "app")).toBe(true);
    expect(h.messages.some((message) => message.type === "open" && message.target === "options")).toBe(false);
  });

  it("keeps the Learning quota message across tab switches and panel reopen", async () => {
    const h = harness({ handler: (message) => message.type === "learning"
      ? { ok: false, error: "quota" }
      : undefined });
    const input = h.field("A sentence typed by the learner.");
    await h.flush();
    h.change(input, "A sentence the learner typed today.");
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);

    const quota = "Checks used up";
    expect(h.panel.model?.statusLine?.text).toBe(quota);
    expect(h.messages.filter((message) => message.type === "learning")).toHaveLength(1);

    h.panel.tab("checks");
    await h.flush();
    await h.advance(16);
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe(quota);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Open gloss");
    expect(h.messages.filter((message) => message.type === "learning")).toHaveLength(1);

    h.panel.close();
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe(quota);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Open gloss");
    expect(h.messages.filter((message) => message.type === "learning")).toHaveLength(1);
  });

  it("clears the Learning quota message after a successful allowance refresh", async () => {
    let exhausted = true;
    const h = harness({ handler: (message) => {
      if (message.type !== "learning") return undefined;
      return exhausted
        ? { ok: false, error: "quota" }
        : {
          ok: true,
          identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "learning-hash",
          contextToken: "learning-context",
          suggestions: [],
        };
    } });
    const input = h.field("A sentence typed by the learner.");
    await h.flush();
    h.change(input, "A sentence the learner typed today.");
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);

    const quota = "Checks used up";
    expect(h.panel.model?.statusLine?.text).toBe(quota);

    exhausted = false;
    h.change(input, "A different sentence typed after the allowance refresh.");
    await h.flush();
    await h.advance(16);
    expect(h.messages.filter((message) => message.type === "learning")).toHaveLength(2);
    expect(h.panel.model?.statusLine?.text).not.toBe(quota);
    expect(h.panel.model?.statusLine?.action?.label).not.toBe("Open gloss");
  });

  it("gives one next step for signed-out, unreachable, and failed AI states", async () => {
    const signedOut = harness({ identity: null });
    signedOut.field("A sentence.");
    await signedOut.flush();
    signedOut.panel.openRail();
    signedOut.panel.tab("ai");
    await signedOut.flush();
    await signedOut.advance(16);
    expect(signedOut.panel.model?.statusLine?.text).toBe("Signed out");
    expect(signedOut.panel.model?.statusLine?.action?.label).toBe("Open gloss");
    expect(signedOut.panel.model?.empty).toBe("");
    signedOut.panel.handlers.onStatusAction();
    expect(signedOut.messages.some((message) => message.type === "open" && message.target === "sign-in")).toBe(true);

    const unreachable = harness({ handler: (message) => message.type === "status"
      ? { ok: false, error: "unreachable" }
      : undefined });
    unreachable.field("A sentence.");
    await unreachable.flush();
    unreachable.panel.openRail();
    unreachable.panel.tab("ai");
    await unreachable.flush();
    await unreachable.advance(16);
    expect(unreachable.panel.model?.statusLine?.text).toBe("Offline");
    expect(unreachable.panel.model?.statusLine?.action?.label).toBe("Try again");
    expect(unreachable.panel.model?.statusLine?.reason).toMatch(/extension settings/u);
    expect(unreachable.panel.model?.empty).toBe("");
    const statusRequests = unreachable.messages.filter((message) => message.type === "status").length;
    unreachable.panel.handlers.onStatusAction();
    await unreachable.flush();
    expect(unreachable.messages.filter((message) => message.type === "status").length).toBeGreaterThan(statusRequests);

    const refused = harness({ handler: (message) => message.type === "analyze"
      ? { ok: false, error: "unavailable" }
      : undefined });
    const field = refused.field("");
    await refused.flush();
    refused.change(field, "A typed sentence.");
    await refused.advance(800);
    refused.panel.openRail();
    refused.panel.tab("ai");
    await refused.flush();
    await refused.advance(16);
    expect(refused.panel.model?.statusLine?.text).toBe("Check didn't finish");
    expect(refused.panel.model?.statusLine?.action?.label).toBe("Try again");
    expect(refused.panel.model?.flags).toEqual([]);
    expect(refused.panel.model?.empty).toBe("");
    refused.panel.handlers.onStatusAction();
    await refused.flush();
    expect(refused.messages.filter((message) => message.type === "analyze")).toHaveLength(2);
  });

  it("caps local Learning matches at two after typing, a local rerun, and reopening the tab", async () => {
    const expressions = ["alpha", "bravo", "charlie", "delta"].map((text) => ({
      id: `saved-${text}`, text, meaning: `Meaning of ${text}`, ipa: null,
    }));
    const h = harness({ expressions });
    const input = h.field("");
    await h.flush();
    const text = "I typed alpha, bravo, charlie and delta.";
    h.change(input, text);
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    await h.advance(280);

    const learningItems = () => (h.panel.model?.suggestions ?? [])
      .filter((item: Message) => item.origin === "learning");
    expect(learningItems()).toHaveLength(2);
    expect(learningItems().every((item: Message) => item.source === "local")).toBe(true);

    h.change(input, `${text} I also used alpha.`);
    await h.advance(280);
    expect(learningItems()).toHaveLength(2);

    h.panel.tab("checks");
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(learningItems()).toHaveLength(2);
  });

  it("keeps remote Learning suggestions within the shared cap ahead of local matches", async () => {
    const text = "I typed alpha, used bravo, saw charlie and named delta.";
    const expressions = ["alpha", "bravo", "charlie", "delta"].map((word) => ({
      id: `saved-${word}`, text: word, meaning: `Meaning of ${word}`, ipa: null,
    }));
    const h = harness({ expressions, learningResponse: {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "learning-hash", contextToken: "learning-context",
      suggestions: [
        { id: "remote-typed", category: "expression", start: text.indexOf("typed"), end: text.indexOf("typed") + 5, original: "typed", replacement: "remote guidance", reason: "A contextual phrase.", meaningChange: false },
        { id: "remote-used", category: "expression", start: text.indexOf("used"), end: text.indexOf("used") + 4, original: "used", replacement: "remote option", reason: "Another contextual phrase.", meaningChange: false },
      ],
    } });
    const input = h.field("");
    await h.flush();
    h.change(input, text);
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    await h.advance(280);

    const learningItems = () => (h.panel.model?.suggestions ?? [])
      .filter((item: Message) => item.origin === "learning");
    expect(learningItems()).toHaveLength(2);
    expect(learningItems().map((item: Message) => item.id)).toEqual(["remote-typed", "remote-used"]);
    expect(learningItems().every((item: Message) => item.source === "ai")).toBe(true);

    h.panel.tab("checks");
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(learningItems()).toHaveLength(2);
    expect(learningItems().map((item: Message) => item.id)).toEqual(["remote-typed", "remote-used"]);
  });

  it("keeps appendLearning capped while a later sentence response is pending", async () => {
    const laterResponse = new Deferred<Message>();
    const expressions = ["wordone", "wordtwo", "wordthree", "wordfour", "wordfive"].map((word) => ({
      id: `saved-${word}`, text: word, meaning: `Meaning of ${word}`, ipa: null,
    }));
    let learningRequests = 0;
    const h = harness({ expressions, handler: (message) => {
      if (message.type !== "learning") return undefined;
      learningRequests += 1;
      if (learningRequests === 2) return laterResponse.promise;
      const start = message.text.indexOf("typed");
      return {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
        textHash: "learning-hash", contextToken: "learning-context",
        suggestions: [{ id: "remote-first", category: "expression", start, end: start + 5, original: "typed", replacement: "remote phrase", reason: "A contextual phrase.", meaningChange: false }],
      };
    } });
    const input = h.field("");
    await h.flush();
    const text = "I typed today. I used wordtwo, wordthree, wordfour and wordfive.";
    h.change(input, text);
    h.panel.openRail();
    h.panel.tab("learning");
    await h.flush();
    expect(learningRequests).toBe(2);

    await h.advance(16);
    const learningItems = () => (h.panel.model?.suggestions ?? [])
      .filter((item: Message) => item.origin === "learning");
    expect(learningItems()).toHaveLength(2);
    expect(learningItems().some((item: Message) => item.id === "remote-first")).toBe(true);
    expect(learningItems().some((item: Message) => item.source === "local")).toBe(true);

    const secondSentence = "I used wordtwo, wordthree, wordfour and wordfive.";
    const start = secondSentence.indexOf("used");
    laterResponse.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "learning-hash", contextToken: "learning-context",
      suggestions: [{ id: "remote-second", category: "expression", start, end: start + 4, original: "used", replacement: "another phrase", reason: "A later contextual phrase.", meaningChange: false }],
    });
    await h.flush();
    await h.advance(16);
    expect(learningItems()).toHaveLength(2);
    expect(new Set(learningItems().map((item: Message) => item.id))).toEqual(new Set(["remote-first", "remote-second"]));
  });

  it("untracks removed or hidden fields and observes eligibility and layout attributes", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    const observer = h.observers.at(-1)!;
    const attributes = observer.options?.attributeFilter as string[];
    expect(attributes).toEqual(expect.arrayContaining(["contenteditable", "hidden", "class", "style"]));
    const parent = new FakeElement("DIV");
    parent.parentElement = h.document.documentElement;
    input.parentElement = parent;
    parent.style.display = "none";
    h.mutate([{ type: "attributes", target: parent, attributeName: "style" }]);
    expect(h.panel.field).toBeNull();

    const attached = h.field("Another sentence.");
    await h.flush();
    attached.isConnected = false;
    h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [parent] }]);
    expect(h.panel.field).toBeNull();
  });

  it("clears a removed field's timer and resize observation", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    const localTimer = h.timers.find((timer) => !timer.cancelled && timer.at === 1_800_000_000_280);
    const resizeObserver = h.resizeObservers[0];
    expect(localTimer).toBeDefined();
    expect(resizeObserver?.targets.has(input)).toBe(true);

    input.isConnected = false;
    h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
    await h.advance(16);
    expect(localTimer?.cancelled).toBe(true);
    expect(resizeObserver?.targets.has(input)).toBe(false);
    expect(h.panel.field).toBeNull();
  });

  it("suspends field work while hidden and resumes on visibility", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    expect(h.listeners.get("input")).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.listeners.get("input")).toHaveLength(0);
    expect(h.listeners.get("focusin")).toHaveLength(0);
    expect(h.listeners.get("visibilitychange")).toHaveLength(1);
    expect(h.windowListeners.get("scroll") ?? []).toHaveLength(0);
    expect(h.observers.every((observer) => !observer.connected)).toBe(true);
    expect(h.resizeObservers.every((observer) => observer.targets.size === 0)).toBe(true);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
    expect(h.panel.field).toBeNull();

    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    expect(h.listeners.get("input")).toHaveLength(1);
    expect(h.panel.field).toBe(input);
  });

  it("keeps finished detection and analysis through a focus loss and a hidden visit", async () => {
    const h = harness();
    const input = h.field("The first sentence stays the same.");
    await h.flush();
    h.change(input, "The first sentence stays the same. A second sentence arrives.");
    await h.advance(800);
    await h.flush();

    const detects = h.messages.filter((message) => message.type === "detect");
    const analyzes = h.messages.filter((message) => message.type === "analyze");
    expect(detects).toHaveLength(1);
    expect(analyzes).toHaveLength(1);
    const detectorsBefore = h.detectors.length;
    const detector = h.detectors.at(-1);
    const known = detector?.knownCount() ?? 0;
    expect(known).toBeGreaterThan(0);

    // Leaving the field and hiding the tab pauses the visit, not the session.
    h.fire("focusout", input);
    h.document.activeElement = null;
    await h.advance(0);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();

    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    h.focus(input);
    await h.flush();
    await h.advance(800);
    await h.flush();

    expect(h.messages.filter((message) => message.type === "detect")).toHaveLength(detects.length);
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(analyzes.length);
    expect(h.detectors).toHaveLength(detectorsBefore);
    expect(detector?.knownCount()).toBe(known);

    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.counts?.ai).toBe(1);
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai")).toBe(true);
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(analyzes.length);
  });

  it("lets a pending analysis ask again after a hidden visit instead of staying busy", async () => {
    const reply = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "analyze" ? reply.promise : undefined });
    const input = h.field("A sentence.");
    await h.flush();
    h.change(input, "A sentence before hiding.");
    await h.advance(800);
    await h.flush();
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    h.focus(input);
    await h.flush();
    h.panel.openRail();
    await h.flush();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    // The paused request was forgotten, so the same flag may be asked again;
    // the router still holds its in-flight answer, so no provider call repeats.
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(2);
    expect(h.panel.model?.flags?.some((flag: Message) => flag.busy)).toBe(true);

    reply.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash",
      contextToken: "context-after-resume",
      suggestions: [{ id: "ai-after-resume", category: "error", start: 0, end: 1, original: "A", replacement: "W", meaningChange: false }],
    });
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.flags?.some((flag: Message) => flag.busy)).toBe(false);
    expect(h.panel.model?.counts?.ai).toBe(1);
  });

  it("hides learner A's saved AI suggestions and My words meaning after a hidden-tab resume until identity is confirmed", async () => {
    const privateMeaning = "A private meaning for learner A";
    const h = harness({
      expressions: [{ id: "saved-private", text: "alpha", meaning: privateMeaning, ipa: null }],
      geometryRects: true,
    });
    const statusReply = new Deferred<Message>();
    let deferStatus = false;
    let returnLearnerB = false;
    let deferredStatusRequests = 0;
    h.setHandler((message) => {
      if (message.type === "status" && deferStatus) {
        deferredStatusRequests += 1;
        return statusReply.promise;
      }
      if (message.type === "words" && returnLearnerB) {
        return { ok: true, identity: { learnerId: "learner-b", origin: "https://gloss.test" }, expressions: [] };
      }
      return undefined;
    });

    const input = h.field("");
    await h.flush();
    h.change(input, "I typed alpha. A second sentence changed.");
    await h.advance(800);
    await h.flush();

    // Learner A's saved AI suggestion and My words meaning are visible before hiding.
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai")).toBe(true);
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.meaning === privateMeaning)).toBe(true);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();
    // Someone else may have signed in while the tab was away.
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    deferStatus = true;
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // The status identity check is still pending, so no learner A data may show.
    expect(deferredStatusRequests).toBeGreaterThan(0);
    const aiSuggestionVisible = Boolean(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai"));
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.status).toBe("Checking your account…");
    const privateMeaningVisible = Boolean(h.panel.model?.suggestions?.some((item: Message) => item.meaning === privateMeaning));
    expect({ aiSuggestionVisible, privateMeaningVisible }).toEqual({ aiSuggestionVisible: false, privateMeaningVisible: false });
    const cards: Message[] = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message) => { cards.push(suggestion); };
    h.fire("pointermove", input, { clientX: 4, clientY: 50 });
    await h.advance(16);
    expect((h.lines.at(-1) as Message[]).some((line) => line.kind === "ai" || line.kind === "learning")).toBe(false);
    expect(cards.some((suggestion) => suggestion.source === "ai" || suggestion.origin === "learning")).toBe(false);

    returnLearnerB = true;
    statusReply.resolve({ ok: true, identity: { learnerId: "learner-b", origin: "https://gloss.test" } });
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai" || item.meaning === privateMeaning)).toBe(false);
  });

  it("applies the complete verb pair in Fix all without leaving a new finding", async () => {
    const text = "I typed somthing. He don't likes pizza.";
    const h = harness({
      // Like the real checker: the contraction and verb form are one correction.
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const typo = checked.indexOf("somthing");
        if (typo >= 0) found.push({ id: "fix-somthing", category: "error", start: typo, end: typo + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false });
        const verb = checked.indexOf("don't");
        if (verb >= 0) found.push({ id: "fix-dont", category: "error", start: verb, end: verb + 5, original: "don't", replacement: "doesn't", reason: "The form of the verb must agree with the pronoun.", meaningChange: false });
        const pair = checked.indexOf("doesn't likes");
        if (pair >= 0) found.push({ id: "pair", category: "error", start: pair, end: pair + 13, original: "doesn't likes", replacement: "doesn't like", reason: "Test grammar.", meaningChange: false });
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-dont"]);
    await h.flush();
    await h.advance(100);
    expect(input.value).toBe("I typed something. He doesn't like pizza.");
    expect(h.messages.filter((message) => message.type === "local-check").some((message) => message.text.includes("doesn't likes"))).toBe(false);
  });

  it("fixes the whole third-person negative pair when Fix all runs", async () => {
    const text = "She go home. He don't likes pizza.";
    const h = harness({
      // Like the real engine: it flags the contraction and misses the verb
      // form after that contraction is changed.
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const go = checked.indexOf("go home");
        if (go >= 0) found.push({ id: "fix-go", category: "error", start: go, end: go + 2, original: "go", replacement: "goes", reason: "Test grammar.", meaningChange: false });
        const verb = checked.indexOf("don't");
        if (verb >= 0) found.push({ id: "fix-dont", category: "error", start: verb, end: verb + 5, original: "don't", replacement: "doesn't", reason: "The form of the verb must agree with the pronoun.", meaningChange: false });
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-go", "fix-dont"]);
    await h.flush();
    await h.advance(100);
    expect(input.value).toBe("She goes home. He doesn't like pizza.");
    expect(h.messages.filter((message) => message.type === "local-check").some((message) => message.text.includes("doesn't likes"))).toBe(false);
  });

  it.each([
    ["He don't always like pizza.", "He doesn't always like pizza."],
    ["She don't sometimes eat meat.", "She doesn't sometimes eat meat."],
    ["He don't perhaps know.", "He doesn't perhaps know."],
    ["She don't nowadays cook.", "She doesn't nowadays cook."],
  ] as const)("does not expand a contraction fix over a non-verb form in %s", async (sourceText, correctedText) => {
    const text = `I typed somthing. ${sourceText}`;
    const expected = `I typed something. ${correctedText}`;
    const h = harness({
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const typo = checked.indexOf("somthing");
        if (typo >= 0) found.push({ id: "fix-somthing", category: "error", start: typo, end: typo + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false });
        const start = checked.indexOf("don't");
        if (start >= 0) found.push({
          id: "fix-dont",
          category: "error",
          start,
          end: start + 5,
          original: "don't",
          replacement: "doesn't",
          reason: "The form of the verb must agree with the pronoun.",
          meaningChange: false,
        });
        const misspelledAdverb = /\b(?:alway|sometime|perhap|nowaday)\b/u.exec(checked);
        if (misspelledAdverb) {
          const adverbStart = checked.indexOf(misspelledAdverb[0]);
          found.push({
            id: "fix-adverb",
            category: "error",
            start: adverbStart,
            end: adverbStart + misspelledAdverb[0].length,
            original: misspelledAdverb[0],
            replacement: sourceText.includes("always") ? "always" : sourceText.includes("sometimes") ? "sometimes" : sourceText.includes("perhaps") ? "perhaps" : "nowadays",
            reason: "Test spelling correction.",
            meaningChange: false,
          });
        }
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-dont"]);
    await h.flush();
    await h.advance(100);

    expect(input.value).toBe(expected);
    expect(h.messages.filter((message) => message.type === "local-check").some((message) =>
      /doesn't (?:alway|sometime|perhap|nowaday)\b/u.test(message.text))).toBe(false);
  });

  it.each(["hidden", "removed"] as const)("does not schedule another Undo settle wait when the field is %s", async (stopMode) => {
    const text = "I typed somthing and definately.";
    const firstStart = text.indexOf("somthing");
    const secondStart = text.indexOf("definately");
    const h = harness({
      // Like the real checker, report only what the text it is given still contains.
      localSuggestions: (checked) => [
        { id: "fix-somthing", category: "error", start: firstStart, end: firstStart + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false },
        { id: "fix-definately", category: "error", start: secondStart, end: secondStart + 10, original: "definately", replacement: "definitely", reason: "Test correction.", meaningChange: false },
      ].filter((item) => checked.slice(item.start, item.end) === item.original),
    });
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-definately"]);
    await h.flush();
    expect(input.value).toBe("I typed something and definitely.");

    const beforeUndo = h.time();
    h.panel.handlers.onUndoFixAll();
    await h.flush();
    expect(h.timers.filter((timer) => !timer.cancelled && timer.at === beforeUndo + 20)).toHaveLength(1);

    if (stopMode === "hidden") {
      h.document.hidden = true;
      h.fireDocument("visibilitychange");
    } else {
      input.isConnected = false;
      h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
      await h.advance(16);
    }
    const timerCountAtStop = h.timers.length;
    await h.flush();

    expect(h.timers).toHaveLength(timerCountAtStop);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
  });

  it.each(["hidden", "removed"] as const)("does not show a toast or start a timer for a dictionary reply after the field is %s", async (stopMode) => {
    const pending = new Deferred<Message>();
    const h = harness({
      handler: (message) => message.type === "dictionary.add" ? pending.promise : undefined,
      localSuggestions: (text) => {
        const start = text.indexOf("somthing");
        return [{
          id: "fix-somthing", category: "error", start, end: start + 8,
          original: "somthing", replacement: "something", candidates: ["something"],
          reason: "Test correction.", meaningChange: false,
        }];
      },
    });
    const input = h.field("I typed somthing.");
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onAddToDictionary("fix-somthing");
    await h.flush();
    expect(h.messages.some((message) => message.type === "dictionary.add")).toBe(true);

    if (stopMode === "hidden") {
      h.document.hidden = true;
      h.fireDocument("visibilitychange");
    } else {
      input.isConnected = false;
      h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
      await h.advance(16);
    }
    const timerCountAtStop = h.timers.length;
    pending.resolve({ ok: true });
    await h.flush();

    expect(h.toasts).toHaveLength(0);
    expect(h.timers).toHaveLength(timerCountAtStop);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
  });

  it("groups three AI hunks of one sentence into one Correct the sentence card", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const corrected = "She went to work yesterday and bought an apple.";
    const hunk = (original: string, replacement: string) => {
      const start = S1.indexOf(original);
      return {
        id: `ai-${start}`, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "analyze"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [hunk("go", "went"), hunk("buyed", "bought"), hunk("a apple", "an apple")],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, S1);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions).toHaveLength(3);

    const seen: Array<{ suggestion: Message; handlers: Record<string, (...args: never[]) => unknown> }> = [];
    h.context.glossUi.showCard = (anchor: unknown, suggestion: Message, handlers: Message) => {
      seen.push({ suggestion, handlers: handlers as Record<string, (...args: never[]) => unknown> });
    };
    // Hover over "go" (offset 4, rect left 32 with geometryRects).
    h.fire("pointermove", input, { clientX: 34, clientY: 50 });
    await h.advance(16);
    expect(seen).toHaveLength(1);
    expect(seen[0].suggestion.sentenceGroup).toBe(true);
    expect(seen[0].suggestion.memberIds).toHaveLength(3);
    expect(seen[0].suggestion.replacement).toBe(corrected);

    await (seen[0].handlers.apply as () => Promise<unknown>)();
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(corrected);
  });

  it.each(["card", "panel"] as const)("flashes the accepted sentence correction at its exact range from the %s", async (surface) => {
    const firstSentence = "First.";
    const targetSentence = "Very interesting.";
    const nextSentence = "Thnks!";
    const originalText = `${firstSentence} ${targetSentence} ${nextSentence}`;
    const correctedText = `${firstSentence} Very compelling. ${nextSentence}`;
    const targetStart = originalText.indexOf(targetSentence);
    const changedStart = targetStart + "Very ".length;
    const changedEnd = changedStart + "compelling".length;
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const finding = (sentence: string, original: string, replacement: string, id: string) => {
      const start = sentence.indexOf(original);
      return {
        id, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        const suggestions = message.text === targetSentence
          ? [finding(targetSentence, "interesting", "compelling", "ai-interesting")]
          : message.text === nextSentence
            ? [finding(nextSentence, "Thnks", "Thanks", "ai-thnks")]
            : [];
        return { ok: true, identity, textHash: "hash", contextToken: "token", suggestions };
      },
    });
    const flashes: Message[][] = [];
    const postApplyMeasurements: Array<{ snapshotText: string; start: number; end: number }> = [];
    h.context.glossUi.flashRanges = (rects: Message[]) => { flashes.push(rects); };
    const measure = h.context.glossGeometry.measure;
    const input = h.field("");
    h.context.glossGeometry.measure = (field: unknown, snapshot: Message, range: Message) => {
      if (input.value === correctedText) {
        postApplyMeasurements.push({
          snapshotText: String(snapshot.text), start: Number(range.start), end: Number(range.end),
        });
      }
      return measure(field, snapshot, range);
    };
    await h.flush();
    h.change(input, originalText);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    const compactItems = h.panel.model?.compactItems as Message[];
    const grouped = compactItems.find((item) => item.group === true && item.suggestion.original === targetSentence);
    expect(grouped).toBeDefined();
    expect(grouped?.suggestion.sentenceStart).toBe(targetStart);

    if (surface === "panel") {
      h.panel.handlers.onApply(String(grouped?.id));
    } else {
      h.panel.close();
      const cards: Array<{ suggestion: Message; handlers: Message }> = [];
      h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
        cards.push({ suggestion, handlers });
      };
      h.fire("pointermove", input, { clientX: changedStart * 8 + 4, clientY: 50 });
      await h.advance(16);
      const card = cards.find((item) => item.suggestion.sentenceGroup === true);
      expect(card).toBeDefined();
      await (card?.handlers.apply as () => Promise<unknown>)();
    }

    await h.flush();
    expect(input.value).toBe(correctedText);
    expect(flashes).toEqual([[{
      left: changedStart * 8,
      top: 42,
      right: changedEnd * 8,
      bottom: 58,
      width: (changedEnd - changedStart) * 8,
      height: 16,
    }]]);
    expect(postApplyMeasurements).toContainEqual({
      snapshotText: correctedText, start: changedStart, end: changedEnd,
    });
  });

  describe.each(["card", "panel"] as const)("accepting from the %s", (surface) => {
    it.each([
      {
        original: "Look,owl is watching the gardn.",
        corrected: "Look, an owl is watching the garden.",
        hunks: [[5, "", " an "], [25, "gardn", "garden"]] as const,
        highlighted: ["an", "garden"],
      },
      {
        original: "We goed  buyed food near the libary.",
        corrected: "We went  bought food near the library.",
        hunks: [[3, "goed", "went"], [9, "buyed", "bought"], [29, "libary", "library"]] as const,
        highlighted: ["went  bought", "library"],
      },
      {
        original: "This is vary interesting",
        corrected: "This is very interesting.",
        hunks: [[8, "vary", "very"], [24, "", "."]] as const,
        highlighted: ["very", "."],
      },
    ])("flashes only the separate changed phrases in $corrected", async ({ original, corrected, hunks, highlighted }) => {
      const prefix = "First. ";
      const h = harness({
        geometryRects: true,
        handler: (message) => message.type === "analyze" ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: message.text === original ? hunks.map(([start, text, replacement]) => ({
            id: `fix-${start}`, category: "error", start, end: start + text.length,
            original: text, replacement, reason: "Grammar.", meaningChange: false,
          })) : [],
        } : undefined,
      });
      const flashes: Message[][] = [];
      h.context.glossUi.flashRanges = (rects: Message[]) => { flashes.push(rects); };
      const input = h.field("");
      await h.flush();
      h.change(input, prefix + original);
      await h.advance(800);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);
      const group = (h.panel.model?.compactItems as Message[]).find((item) => item.group);
      expect(group?.suggestion.replacement).toBe(corrected);

      if (surface === "panel") {
        h.panel.handlers.onApply(group?.id);
      } else {
        h.panel.close();
        let apply: (() => void) | undefined;
        h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
          if (suggestion.sentenceGroup) apply = handlers.apply;
        };
        const [start] = hunks.find(([, text]) => text)!;
        h.fire("pointermove", input, { clientX: (prefix.length + start) * 8 + 4, clientY: 50 });
        await h.advance(16);
        expect(apply).toBeTypeOf("function");
        apply?.();
      }
      await h.flush();
      expect(input.value).toBe(prefix + corrected);
      expect(flashes.map((rects) => rects.map((r) => input.value.slice(r.left / 8, r.right / 8)))).toEqual([highlighted]);
    });

    it.each([
      { original: "Hello  world.", corrected: "Hello world.", before: "Hello", after: "world." },
      { original: "We are done.  ", corrected: "We are done. ", before: "We are done.", after: "" },
    ])("shows and applies a single extra space in $original", async ({ original, corrected, before, after }) => {
      const start = original.indexOf("  ");
      const h = harness({
        identity: null,
        geometryRects: true,
        localSuggestions: (value) => value === original ? [{
          id: "extra-space", category: "error", start, end: start + 2,
          original: "  ", replacement: " ", reason: "Remove the extra space.", meaningChange: false,
        }] : [],
      });
      const input = h.field(original);
      await h.advance(300);
      if (surface === "panel") {
        h.panel.openRail();
        await h.advance(16);
        const item = (h.panel.model?.compactItems as Message[]).find((row) => row.id === "extra-space");
        expect.soft(item?.suggestion).toMatchObject({ contextBefore: before, contextAfter: after });
        h.panel.handlers.onApply("extra-space");
      } else {
        let card: Message | undefined;
        let apply: (() => void) | undefined;
        h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
          card = suggestion;
          apply = handlers.apply;
        };
        h.fire("pointermove", input, { clientX: start * 8 + 4, clientY: 50 });
        await h.advance(16);
        expect.soft(card).toMatchObject({ contextBefore: before, contextAfter: after });
        expect(apply).toBeTypeOf("function");
        apply?.();
      }
      await h.flush();
      expect(input.value).toBe(corrected);
    });
  });

  it("keeps an AI wording suggestion as its own AI item inside its sentence next to a sentence fix", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const S2 = "The meeting was moved to a later time because of the fact that the manager was not able to come.";
    const text = `${S1} ${S2}`;
    const span = "moved to a later time because of the fact that the manager was not able to come";
    // Each sentence is analysed on its own; offsets are within the sentence.
    const finding = (sentence: string, original: string, replacement: string, category: string) => {
      const start = sentence.indexOf(original);
      return {
        id: `ai-${category}-${start}`, category, start, end: start + original.length,
        original, replacement, reason: "Reason.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "analyze"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: message.text === S1
            ? [finding(S1, "go", "went", "error"), finding(S1, "buyed a", "bought an", "error")]
            : [finding(S2, span, "postponed because the manager couldn't come", "style")],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, text);
    await h.advance(800);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    const items = h.panel.model?.compactItems as Message[];
    expect(items).toHaveLength(2);
    // The two error hunks of the first sentence are one correction...
    expect(items[0].group).toBe(true);
    expect(h.context.GlossWriting.itemKind(items[0])).toBe("correction");
    // ...and the wording suggestion stays an AI item with its sentence around it.
    expect(items[1].group).toBe(false);
    expect(h.context.GlossWriting.itemKind(items[1])).toBe("ai");
    expect(items[1].suggestion.contextBefore).toBe("The meeting was ");
    expect(items[1].suggestion.contextAfter).toBe(".");
    expect(h.context.GlossWriting.kindCounters(items)).toEqual([
      { kind: "correction", count: 1 }, { kind: "ai", count: 1 },
    ]);
  });

  it("tints the sentence after its card opens, so opening the card does not clear the tint", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const hunk = (original: string, replacement: string) => {
      const start = S1.indexOf(original);
      return {
        id: `ai-${start}`, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "analyze"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [hunk("go", "went"), hunk("buyed", "bought")],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, S1);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    h.panel.close();
    const calls: string[] = [];
    let tint: unknown = null;
    // Like the real card, opening one first clears the previous card's tint.
    h.context.glossUi.showCard = () => {
      calls.push("card");
      tint = null;
    };
    h.context.glossUi.showSentenceHighlight = (rects: unknown) => {
      calls.push("tint");
      tint = rects;
    };
    h.fire("pointermove", input, { clientX: 34, clientY: 50 });
    await h.advance(16);
    expect(calls).toEqual(["card", "tint"]);
    expect(Array.isArray(tint) && tint.length > 0).toBe(true);
  });

  it("withdraws overlapped local guesses on AI sentence hunks; compact accept-all reproduces the corrected text", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const S2 = "I want to explain you the situation.";
    const S3 = "Their is many reasons why we should of left earlier.";
    const FULL = `${S1} ${S2} ${S3}`;
    const C1 = "She went to work yesterday and bought an apple.";
    const C2 = "I want to explain the situation to you.";
    const C3 = "There are many reasons why we should have left earlier.";
    const hunk = (base: string, original: string, replacement: string) => {
      const start = base.indexOf(original);
      return {
        id: `ai-${base.length}-${start}`, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    };
    const aiBySentence: Record<string, unknown[]> = {
      [S1]: [hunk(S1, "go", "went"), hunk(S1, "buyed", "bought"), hunk(S1, "a apple", "an apple")],
      [S2]: [hunk(S2, "explain you the situation", "explain the situation to you")],
      [S3]: [hunk(S3, "Their is", "There are"), hunk(S3, "should of", "should have")],
    };
    // The instant local checker: five word guesses, two of them wrong in
    // context (go->goes leaves tense broken, Their->There leaves "is many").
    const localPairs: Array<[string, string]> = [
      ["go", "goes"],
      ["buyed", "bought"],
      ["a apple", "an apple"],
      ["Their", "There"],
      ["should of", "should have"],
    ];
    const h = harness({
      geometryRects: true,
      localSuggestions: (text) => localPairs.flatMap(([original, replacement], index) => {
        const start = text.indexOf(original);
        return start < 0 ? [] : [{
          id: `local-${index}`, category: "error", start, end: start + original.length,
          original, replacement, reason: "Local guess.", meaningChange: false,
        }];
      }),
      handler: (message) => message.type === "analyze"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: aiBySentence[message.text] ?? [],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, FULL);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    await h.advance(16);

    const compact = () => h.panel.model?.compactItems as Message[];
    expect(compact()).toHaveLength(3);
    expect(compact().every((item: Message) => item.group === true)).toBe(true);
    expect(compact().map((item: Message) => item.suggestion.replacement)).toEqual([C1, C2, C3]);

    h.panel.tab("checks");
    await h.flush();
    await h.advance(16);
    // Every local guess overlapped an AI hunk, so none survive on this text.
    expect(h.panel.model?.suggestions).toEqual([]);
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // A later local re-run must not re-add overlapped guesses while AI hunks stay open.
    h.change(input, `${FULL} `);
    await h.advance(280);
    await h.flush();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(compact()).toHaveLength(3);
    expect(compact().every((item: Message) => item.group === true)).toBe(true);
    expect(JSON.stringify(h.panel.model)).not.toContain("goes");
    h.change(input, FULL);
    await h.advance(280);
    await h.flush();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // Accept-all from the last sentence keeps earlier offsets valid.
    const ids = [...compact()]
      .sort((left: Message, right: Message) => right.suggestion.sentenceStart - left.suggestion.sentenceStart)
      .map((item: Message) => item.id);
    expect(ids).toHaveLength(3);
    // Accepting the first sentence first rebases the later groups instead of
    // leaving them at stale offsets.
    const forward = [...compact()]
      .sort((left: Message, right: Message) => left.suggestion.sentenceStart - right.suggestion.sentenceStart)
      .map((item: Message) => item.id);
    h.panel.handlers.onApply(forward[0]);
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(`${C1} ${S2} ${S3}`);
    expect(compact()).toHaveLength(2);
    expect(compact().map((item: Message) => item.suggestion.replacement)).toEqual([C2, C3]);
    expect(JSON.stringify(h.panel.model)).not.toContain("goes");
    const rest = () => [...compact()]
      .sort((left: Message, right: Message) => right.suggestion.sentenceStart - left.suggestion.sentenceStart)
      .map((item: Message) => item.id);
    h.panel.handlers.onApply(rest()[0]);
    await h.flush();
    await h.advance(16);
    expect(compact()).toHaveLength(1);
    h.panel.handlers.onApply(rest()[0]);
    await h.flush();
    await h.advance(16);
    await h.advance(280);
    await h.flush();
    expect(input.value).toBe(`${C1} ${C2} ${C3}`);
    expect(compact()).toHaveLength(0);
  });

  it("previews the compact item sentence and clears the highlight on close", async () => {
    const highlights: Array<unknown> = [];
    let cleared = 0;
    const h = harness({ geometryRects: true });
    h.context.glossUi.showSentenceHighlight = (rect: unknown) => { highlights.push(rect); };
    h.context.glossUi.hideSentenceHighlight = () => { cleared += 1; };
    const input = h.field("");
    await h.flush();
    h.change(input, "A typed sentence.");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const item = (h.panel.model?.compactItems as Message[])?.[0];
    expect(item).toBeDefined();
    h.panel.handlers.onCompactPreview(item.id);
    expect(highlights).toHaveLength(1);
    expect(highlights[0]).toMatchObject([{ top: 42, bottom: 58 }]);
    h.panel.handlers.onCompactPreview(null);
    expect(cleared).toBe(1);
    h.panel.handlers.onCompactPreview(item.id);
    h.panel.close();
    // Closing clears the highlight without recording any learner decision.
    expect(cleared).toBe(2);
    expect(h.messages.some((message) => message.type === "decide")).toBe(false);
  });
});

describe("window decisions and Undo", () => {
  const text = "I typed somthing here.";
  const start = text.indexOf("somthing");
  const fixed = "I typed something here.";
  function withFinding() {
    return harness({
      geometryRects: true,
      localSuggestions: (checked) => [
        { id: "fix-somthing", category: "error", start, end: start + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false },
      ].filter((item) => checked.slice(item.start, item.end) === item.original),
    });
  }
  const ids = (h: ReturnType<typeof harness>) => (h.panel.model?.compactItems ?? []).map((item: Message) => item.id);

  it("offers one Undo after an Accept and writes the original words back", async () => {
    const h = withFinding();
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.lastAction).toBeNull();

    h.panel.handlers.onApply("fix-somthing");
    await h.flush();
    expect(input.value).toBe(fixed);
    await h.advance(16);
    expect(h.panel.model?.lastAction).toEqual({ kind: "fixed", count: 1 });

    h.panel.handlers.onUndo();
    await h.advance(400);
    expect(input.value).toBe(text);
    expect(h.panel.model?.lastAction).toBeNull();
  });

  it("offers one Undo after a Dismiss and brings the suggestion back", async () => {
    const h = withFinding();
    h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    expect(ids(h)).toContain("fix-somthing");

    h.panel.handlers.onDismiss("fix-somthing");
    await h.advance(16);
    expect(ids(h)).not.toContain("fix-somthing");
    expect(h.panel.model?.lastAction).toEqual({ kind: "dismissed", count: 1 });
    expect(h.panel.model?.dismissedAll.map((item: Message) => item.id)).toEqual(["fix-somthing"]);

    h.panel.handlers.onUndo();
    await h.advance(16);
    expect(ids(h)).toContain("fix-somthing");
    expect(h.panel.model?.lastAction).toBeNull();
  });

  it("drops the Undo line once the learner types or after a while", async () => {
    const h = withFinding();
    const input = h.field(text);
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onDismiss("fix-somthing");
    await h.advance(16);
    expect(h.panel.model?.lastAction?.kind).toBe("dismissed");
    h.change(input, `${text} More`);
    await h.advance(16);
    expect(h.panel.model?.lastAction).toBeNull();

    const later = withFinding();
    later.field(text);
    await later.advance(280);
    later.panel.openRail();
    await later.advance(16);
    later.panel.handlers.onApply("fix-somthing");
    await later.flush();
    await later.advance(16);
    expect(later.panel.model?.lastAction?.kind).toBe("fixed");
    await later.advance(10_100);
    expect(later.panel.model?.lastAction).toBeNull();
  });

  it("shows a sentence still being checked as a dashed line and a card with nothing to accept", async () => {
    const pending = new Deferred<Message>();
    const sentence = "Their is many reasons.";
    const h = harness({
      geometryRects: true,
      handler: (message) => (message.type === "analyze" ? pending.promise : undefined),
    });
    const cards: Array<{ suggestion: Message; handlers: Record<string, unknown> }> = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, unknown>) => {
      cards.push({ suggestion, handlers });
    };
    const input = h.field("");
    await h.flush();
    h.change(input, sentence);
    await h.advance(3000);
    await h.advance(16);
    expect(h.messages.some((message) => message.type === "analyze")).toBe(true);
    const lines = h.lines.at(-1) as Message[];
    expect(lines.some((line) => line.kind === "waiting")).toBe(true);
    expect(h.panel.model?.scanning).toBe(true);

    h.fire("pointermove", input, { clientX: 40, clientY: 50 });
    await h.advance(16);
    const card = cards.at(-1);
    expect(card?.suggestion.checking).toBe(true);
    expect(card?.handlers.apply).toBeUndefined();
    expect(card?.handlers.dismiss).toBeUndefined();
  });

  it("keeps an AI fix from being accepted while its sentence is checked again", async () => {
    const pending = new Deferred<Message>();
    let analyses = 0;
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        analyses += 1;
        if (analyses > 1) return pending.promise;
        const text = String(message.text);
        const start = text.indexOf("go");
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [{
            id: "ai-go", category: "error", start, end: start + 2,
            original: "go", replacement: "went", reason: "Grammar.", meaningChange: false,
          }],
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work.");
    await h.advance(3000);
    await h.advance(16);
    const first = h.panel.model?.compactItems as Message[];
    expect(first).toHaveLength(1);
    expect(first[0].suggestion.checking).not.toBe(true);

    // The sentence changes elsewhere: its AI check runs again.
    h.change(input, "She go to work today.");
    await h.advance(3000);
    await h.advance(16);
    expect(analyses).toBe(2);
    const items = h.panel.model?.compactItems as Message[];
    const fix = items.find((item) => item.suggestion.replacement === "went");
    // While it is checked again the old fix shows but cannot be accepted.
    expect(fix?.suggestion.checking).toBe(true);
    (h.panel.handlers?.onApply as (id: string) => void)(String(fix?.id));
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She go to work today.");
  });

  // Two AI hunks of one sentence: the second check of that sentence is held
  // open, so the grouped fix shows as checking until its answer arrives.
  function groupedRecheck() {
    const pending = new Deferred<Message>();
    const analyzed: string[] = [];
    const hunks = (text: string) => [["go", "went"], ["buy", "bought"]].map(([original, replacement]) => {
      const start = text.indexOf(original);
      return {
        id: `ai-${original}`, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    });
    const answer = (text: string) => ({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token", suggestions: hunks(text),
    });
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        analyzed.push(String(message.text));
        return analyzed.length > 1 ? pending.promise : answer(String(message.text));
      },
    });
    return { h, pending, analyzed, answer };
  }

  it("keeps a grouped AI sentence fix from being accepted while its sentence is checked again", async () => {
    const { h, pending, analyzed, answer } = groupedRecheck();
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work and buy an apple.");
    await h.advance(3000);
    await h.advance(16);
    const before = (h.panel.model?.compactItems as Message[]).find((item) => item.group === true);
    expect(before?.suggestion.memberIds).toHaveLength(2);
    expect(before?.suggestion.checking).not.toBe(true);

    // The sentence changes elsewhere: its AI check runs again.
    h.change(input, "She go to work and buy an apple today.");
    await h.advance(3000);
    await h.advance(16);
    expect(analyzed).toHaveLength(2);
    const fix = (h.panel.model?.compactItems as Message[]).find((item) => item.group === true);
    expect(fix?.suggestion.checking).toBe(true);

    // An Accept from the window, and a click that began before the window
    // redrew (it still carries the id captured before the check started).
    h.panel.handlers.onApply(String(fix?.id));
    await h.flush();
    await h.advance(16);
    h.panel.handlers.onApply(String(before?.id));
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She go to work and buy an apple today.");
    expect(h.panel.model?.lastAction).toBeNull();

    // Once the answer arrives the same fix can be accepted.
    pending.resolve(answer(analyzed[1]) as Message);
    await h.flush();
    await h.advance(16);
    const confirmed = (h.panel.model?.compactItems as Message[]).find((item) => item.group === true);
    expect(confirmed?.suggestion.checking).not.toBe(true);
    h.panel.handlers.onApply(String(confirmed?.id));
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She went to work and bought an apple today.");
  });

  it("keeps a card opened during the new check from writing a grouped AI fix", async () => {
    const { h, analyzed } = groupedRecheck();
    const cards: Array<{ suggestion: Message; handlers: Record<string, unknown> }> = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, unknown>) => {
      cards.push({ suggestion, handlers });
    };
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work and buy an apple.");
    await h.advance(3000);
    await h.advance(16);
    h.change(input, "She go to work and buy an apple today.");
    await h.advance(3000);
    await h.advance(16);
    expect(analyzed).toHaveLength(2);

    // Hover over "go" (offset 4, rect left 32 with geometryRects).
    h.fire("pointermove", input, { clientX: 34, clientY: 50 });
    await h.advance(16);
    const card = cards.at(-1);
    expect(card?.suggestion.sentenceGroup).toBe(true);
    expect(card?.suggestion.checking).toBe(true);
    // The card shows the fix greyed out; even a saved handler (keyboard or a
    // held pointer) must not write it.
    if (typeof card?.handlers.apply === "function") {
      await (card.handlers.apply as () => Promise<unknown>)();
      await h.flush();
      await h.advance(16);
    }
    expect(input.value).toBe("She go to work and buy an apple today.");
  });

  it("underlines a word from My words dotted and opens its card without any apply", async () => {
    const h = harness({
      geometryRects: true,
      expressions: [{ id: "saved-bottleneck", text: "bottleneck", meaning: "A narrow point", ipa: null }],
    });
    const cards: Array<{ suggestion: Message; handlers: Record<string, unknown> }> = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, unknown>) => {
      cards.push({ suggestion, handlers });
    };
    const input = h.field("");
    await h.flush();
    h.change(input, "The bottleneck is here.");
    await h.advance(300);
    await h.advance(16);
    const lines = h.lines.at(-1) as Message[];
    expect(lines.some((line) => line.kind === "learning")).toBe(true);

    h.fire("pointermove", input, { clientX: 4 * 8 + 4, clientY: 50 });
    await h.advance(16);
    const card = cards.at(-1);
    expect(card?.suggestion.origin).toBe("learning");
    expect(card?.handlers.apply).toBeUndefined();
    expect(typeof card?.handlers.dismiss).toBe("function");
    expect(typeof card?.handlers.openWords).toBe("function");
    (card?.handlers.openWords as () => void)();
    await h.flush();
    expect(h.messages.some((message) => message.type === "open" && message.target === "words")).toBe(true);
  });
});

describe("daily words identity privacy", () => {
  it("withholds the previous learner's daily words on badge hover while resume status is pending", async () => {
    const h = harness({ todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    h.field("");
    await h.flush();
    h.panel.handlers.onWidgetHover(h.panel.widgetElement());
    expect(h.todayTips).toHaveLength(1);
    h.panel.handlers.onWidgetLeave();
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();

    h.panel.handlers.onWidgetHover(h.panel.widgetElement());
    expect(h.todayTips).toEqual([]);
  });

  it("withholds the previous learner's daily reminder on typing while resume status is pending", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    expect(h.reminders).toEqual([]);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();

    expect(h.reminders).toEqual([]);
  });

  it("hides an open daily words tooltip when the page is suspended", async () => {
    const h = harness({ todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    h.field("");
    await h.flush();
    h.panel.handlers.onWidgetHover(h.panel.widgetElement());
    expect(h.todayTips).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.todayTips).toEqual([]);
  });

  it("hides an open daily reminder when the page is suspended", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.reminders).toEqual([]);
  });

  it("hides an open daily reminder when extension checks are disabled", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toHaveLength(1);

    h.controller.setEnabled(false, h.send);
    expect(h.reminders).toEqual([]);
  });

  it("drops a delayed reminder on suspension and retries after the same identity is confirmed", async () => {
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({
      fieldKind: "textarea",
      todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }],
    });
    const input = h.field("");
    await h.flush();
    const storageRead = new Deferred<Message>();
    h.context.GlossExtensionApi = {
      api: { storage: { local: { get: () => storageRead.promise, set: async () => undefined } } },
    };
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toEqual([]);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    storageRead.resolve({});
    await h.flush();
    expect(h.reminders).toEqual([]);

    status.resolve({ ok: true, identity });
    await h.flush();
    expect(h.reminders).toHaveLength(1);
  });

});

describe("stale sentence replies", () => {
  it("drops the reply when typing extends the flagged prefix (Very interest -> interesting.ing)", async () => {
    const pending = new Deferred<Message>();
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => (message.type === "analyze" ? pending.promise : undefined),
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Very interest");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const analyzed = h.messages.filter((message) => message.type === "analyze");
    expect(analyzed).toHaveLength(1);
    expect(analyzed[0].text).toBe("Very interest");
    // Trusted typing continues while the reply is in flight: the old flagged
    // sentence "Very interest" [0,13) is now a strict prefix of the current
    // first sentence "Very interesting.".
    h.change(input, "Very interesting. Thnks!");
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-interest", category: "error", start: 5, end: 13,
        original: "interest", replacement: "interesting.", reason: "Spelling.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("Very interesting. Thnks!");
    expect(h.panel.model?.suggestions ?? []).toEqual([]);
  });

  it.each([
    { name: "suffix punctuation", before: "Very interest", after: "Very interest!" },
    { name: "last-word extension", before: "I like appl", after: "I like apple" },
    { name: "repeated suffix", before: "Ha ha", after: "Ha ha ha" },
  ])("drops a stale reply for $name", async ({ before, after }) => {
    const pending = new Deferred<Message>();
    let analyzedText: unknown;
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        analyzedText = message.text;
        return pending.promise;
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, before);
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    // Every case must really execute: the flagged sentence is analyzed once.
    expect(h.messages.filter((message) => message.type === "analyze")).toHaveLength(1);
    expect(analyzedText).toBe(before);
    const flagText = String(analyzedText);
    h.change(input, after);
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-stale", category: "error", start: 0, end: flagText.length,
        original: flagText, replacement: `${flagText}!`, reason: "Stale.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(after);
    expect(h.panel.model?.suggestions ?? []).toEqual([]);
  });

  it("keeps the earlier sentence fix and accepts a fresh check once the next sentence is complete", async () => {
    const pending = new Deferred<Message>();
    const seen: unknown[] = [];
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        seen.push(message.text);
        // The finished first sentence answers at once; the edited second
        // sentence stays in flight while the user keeps typing.
        if (message.text === "She go home.") {
          const start = message.text.indexOf("go");
          return {
            ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
            textHash: "hash", contextToken: "token",
            suggestions: [{
              id: "ai-go", category: "error", start, end: start + 2,
              original: "go", replacement: "went", reason: "Grammar.", meaningChange: false,
            }],
          };
        }
        return pending.promise;
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go home. I read book");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(seen).toContain("She go home.");
    // The user finishes the second sentence while its first reply is pending.
    h.change(input, "She go home. I read books");
    const staleText = String(seen.find((text) => text !== "She go home."));
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-stale", category: "error", start: 0, end: staleText.length,
        original: staleText, replacement: `${staleText}!`, reason: "Stale.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    // The stale reply is dropped but the earlier sentence fix survives.
    const replacements = (h.panel.model?.suggestions as Message[] | undefined ?? []).map((item) => item.replacement);
    expect(replacements).toContain("went");
    expect(replacements).not.toContain(`${staleText}!`);
    // Typing a new next sentence lets the completed sentence be checked again.
    h.change(input, "She go home. I read books. Thnks!");
    await h.advance(800);
    await h.flush();
    await h.advance(16);
    expect(seen).toContain("I read books.");
  });

  it("accepts a valid reply for a complete sentence when a new next sentence is appended", async () => {
    const pending = new Deferred<Message>();
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      handler: (message) => (message.type === "analyze" ? pending.promise : undefined),
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Their is many reasons.");
    await h.advance(800);
    await h.flush();
    await h.advance(16);
    const analyzed = h.messages.filter((message) => message.type === "analyze");
    expect(analyzed).toHaveLength(1);
    expect(analyzed[0].text).toBe("Their is many reasons.");
    // Appending a NEW next sentence leaves the checked sentence complete
    // with the same start, end and text: the reply must still be accepted.
    h.change(input, "Their is many reasons. And more.");
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-their", category: "error", start: 0, end: 5,
        original: "Their", replacement: "There", reason: "Grammar.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    // Compact items are tab-independent; the AI fix must be there.
    const items = (h.panel.model?.compactItems as Message[] | undefined ?? []);
    const fix = items.find((item) => item.suggestion?.replacement === "There")?.suggestion as Message;
    expect(fix?.replacement).toBe("There");
    // Accept writes exactly the preview.
    const preview = input.value.slice(0, fix.start) + fix.replacement + input.value.slice(fix.end);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    (h.panel.handlers?.onApply as (id: string) => void)(String(fix.id));
    await h.flush();
    expect(input.value).toBe(preview);
    expect(input.value).toBe("There is many reasons. And more.");
  });

  it("owner sentence: stale first-sentence hunk dropped, fresh Thanks kept and applied exactly", async () => {
    const stalePending = new Deferred<Message>();
    const seen: unknown[] = [];
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "analyze") return undefined;
        seen.push(message.text);
        if (message.text === "Thnks!") {
          return {
            ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
            textHash: "hash", contextToken: "token",
            suggestions: [{
              id: "ai-thnks", category: "error", start: 0, end: 5,
              original: "Thnks", replacement: "Thanks", reason: "Spelling.", meaningChange: false,
            }],
          };
        }
        if (message.text === "Very interesting.") {
          return {
            ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
            textHash: "hash", contextToken: "token", suggestions: [],
          };
        }
        return stalePending.promise;
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Very interest");
    await h.advance(800);
    await h.flush();
    await h.advance(16);
    expect(seen).toContain("Very interest");
    // The suffix is typed while the first reply is still in flight.
    h.change(input, "Very interesting. Thnks!");
    await h.advance(800);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(seen).toContain("Very interesting.");
    expect(seen).toContain("Thnks!");
    stalePending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-interest", category: "error", start: 5, end: 13,
        original: "interest", replacement: "interesting.", reason: "Spelling.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    // No card may open over the first sentence once the stale hunk is gone.
    // On the buggy build the hover opens the grouped correction card whose
    // replacement is the duplicated "Very interesting.ing.".
    const cards: Array<{ suggestion: Message }> = [];
    h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message) => {
      cards.push({ suggestion });
    };
    h.fire("pointermove", input, { clientX: 66, clientY: 50 });
    await h.advance(16);
    expect(cards).toHaveLength(0);
    const suggestions = (h.panel.model?.suggestions as Message[] | undefined ?? []);
    const replacements = suggestions.map((item) => item.replacement);
    expect(replacements).toContain("Thanks");
    expect(replacements).not.toContain("interesting.");
    // Accepting Thanks writes exactly the preview.
    const thanks = suggestions.find((item) => item.replacement === "Thanks") as Message;
    const preview = input.value.slice(0, thanks.start) + thanks.replacement + input.value.slice(thanks.end);
    (h.panel.handlers?.onApply as (id: string) => void)(String(thanks.id));
    await h.flush();
    expect(input.value).toBe(preview);
    expect(input.value).toBe("Very interesting. Thanks!");
  });
});
