// A page, its timers and the extension messages around the real writing
// controller, for tests that watch what the controller sends and shows.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import "../../extension/packaging/writing-api";

// The test harness mirrors loosely typed DOM and extension message envelopes.
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Message = Record<string, any>;
export type Identity = { learnerId: string; origin: string } | null;
type TimerRecord = { id: number; at: number; callback: () => unknown; cancelled: boolean };
type Handler = (message: Message) => unknown;

export class FakeElement {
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
  contains(other: FakeElement | null): boolean {
    for (let node = other; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  getBoundingClientRect() { return { left: 30, top: 40, right: 300, bottom: 80, width: 270, height: this.height }; }
  focus(): void { /* Focus is controlled by the test document. */ }
}

export class FakeInput extends FakeElement {
  value: string;
  selectionStart = 0;
  selectionEnd = 0;
  constructor(value: string, height = 40) { super("INPUT"); this.value = value; this.height = height; }
  setSelectionRange(start: number, end: number): void { this.selectionStart = start; this.selectionEnd = end; }
}

export class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() {
    this.promise = new Promise<T>((resolve) => { this.resolve = resolve; });
  }
}

export function harness(options: {
  identity?: Identity;
  handler?: Handler;
  localSuggestions?: (text: string) => unknown[];
  expressions?: unknown[];
  learningResponse?: Message;
  todayWords?: Message[];
  ownWords?: Message[];
  geometryRects?: boolean;
  randomUUID?: boolean;
  fieldKind?: "input" | "textarea" | "editable";
  /** The answer the extension's own memory holds for a cache-only question. */
  cached?: Handler;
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
    GlossExtensionApi: { api: { runtime: { id: "gloss-extension", onMessage: { addListener(fn: (...args: any[]) => void) { extMessageListeners.push(fn); } } } } },
  };
  const extMessageListeners: ((...args: any[]) => void)[] = [];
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
    selectionKeeper() { return () => undefined; },
    undo(): boolean { return context.document.execCommand("undo") === true; },
    async apply(field: { element: FakeInput; kind: string }, snapshot: { text: string }, range: Message): Promise<any> {
      const expected = snapshot.text.slice(0, range.start) + range.replacement + snapshot.text.slice(range.end);
      field.element.value = expected;
      return { ok: true, snapshot: fieldApi.snapshot(field) };
    },
  };
  context.glossFields = fieldApi;
  const measure = options.geometryRects
    ? (_field: unknown, _snapshot: unknown, range: Message) => [{
      left: Number(range.start) * 8, top: 42, right: Number(range.end) * 8,
      bottom: 58, width: (Number(range.end) - Number(range.start)) * 8, height: 16,
    }]
    : () => [];
  context.glossGeometry = {
    measure,
    measureAll: (field: unknown, snapshot: unknown, ranges: Message[]) => ranges.map((range) => measure(field, snapshot, range)),
  };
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
  runInNewContext(readFileSync("extension/content/check-memory-watch.js", "utf8"), context);
  const source = readFileSync("extension/content/writing-controller.js", "utf8");
  runInNewContext(source, context);
  const controller = context.glossWritingChecks as {
    setEnabled(value: boolean, send: (message: Message) => unknown): void;
    isEnabled(): boolean;
    unsupportedEditorOnPage(): string | null;
    refreshLocalChecks(): void;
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
    if (message.type === "check") {
      // The automatic core path is one batch per pause: by default the model
      // finds nothing, so device-local findings stay independent.
      if (!message.text) return { ok: false, error: "unavailable" };
      return {
        ok: true, identity, textHash: "text-hash", contextToken: `context-${message.fieldId}`,
        suggestions: [],
      };
    }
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
    if (message.cacheOnly) return options.cached?.(message) ?? { ok: false, error: "not_cached" };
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
    controller, context, document, field, focus, change, fire, fireDocument, advance, flush, send, messages, panel, extMessageListeners,
    deliverExt(message: Message) { for (const fn of [...extMessageListeners]) fn(message, { id: "gloss-extension" }, () => undefined); }, lines, ownUseMarks, reminders, todayTips, toasts, observers, resizeObservers, detectors, timers, listeners, windowListeners,
    time: () => now,
    setIdentity(value: Identity) { currentIdentity = value; },
    setHandler(value: Handler) { handler = value; },
    fieldApi,
    mutate,
  };
}
