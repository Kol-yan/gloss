import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

type Message = Record<string, unknown>;
type FieldKindApi = { fieldKind(field: unknown): string | null };
type Suggestion = {
  id: string;
  category: string;
  start: number;
  end: number;
  original: string;
  replacement: string;
};
type FieldState = {
  element: FakeInput;
  field: unknown;
  fieldId: string | null;
  text: string;
  checked: string | null;
  suggestions: Suggestion[];
  suggestionContexts: Map<Suggestion, { fieldId: string; contextToken: string; textHash: string }>;
  timer: number;
};
type Internals = {
  track(target: FakeInput): FieldState | null;
  runCheck(state: FieldState): Promise<void>;
  schedule(state: FieldState, delay?: number, options?: Record<string, boolean>): void;
  apply(state: FieldState, suggestion: Suggestion): Promise<void>;
  dismiss(state: FieldState, suggestion: Suggestion): void;
  onFocus(event: { target: FakeInput }): void;
  fields: Map<FakeInput, FieldState>;
};
type Timer = { id: number; delay: number; callback: () => unknown; cancelled: boolean };

class FakeElement {
  readonly tagName: string;
  readonly attributes: Record<string, string> = {};
  readOnly = false;
  disabled = false;
  isContentEditable = false;
  isConnected = true;
  parentElement: FakeElement | null = null;
  constructor(tagName: string) { this.tagName = tagName; }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  closest(selector: string): FakeElement | null {
    return selector === '[data-gloss="off"]' && this.attributes["data-gloss"] === "off" ? this : null;
  }
}

class FakeInput extends FakeElement {
  value: string;
  selectionStart = 0;
  selectionEnd = 0;
  rejectRangeText = false;
  constructor(value: string) {
    super("INPUT");
    this.value = value;
  }
  focus(): void { /* Focus has no host side effects in this fixture. */ }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  setRangeText(replacement: string, start: number, end: number): void {
    if (this.rejectRangeText) return;
    this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
  }
  dispatchEvent(): boolean { return true; }
}

const TEXT = "I goed home.";
const HASH = "a".repeat(64);
const suggestion: Suggestion = {
  id: "suggestion-1", category: "error", start: 2, end: 6,
  original: "goed", replacement: "went",
};
const success = (contextToken = "context-1") => ({
  ok: true,
  textHash: HASH,
  contextToken,
  suggestions: [{ ...suggestion }],
});

function createHarness(answer: (message: Message) => unknown = () => success()) {
  let now = 1_800_000_000_000;
  let timerId = 0;
  let fieldId = 0;
  const timers: Timer[] = [];
  const messages: Message[] = [];
  const toasts: { tone: string; text: string; action?: string }[] = [];
  const listeners: { target: object; type: string; listener: (...args: never[]) => void }[] = [];
  const document = {
    activeElement: null as FakeElement | null,
    body: new FakeElement("BODY"),
    addEventListener(type: string, listener: (...args: never[]) => void) { listeners.push({ target: document, type, listener }); },
    removeEventListener() { /* No browser event loop is needed. */ },
    execCommand() { return false; },
  };
  const fieldHandles = new Map<FakeInput, { element: FakeInput; kind: string; adapter: object }>();
  const snapshots = new WeakMap<FakeInput, { rawText: string; version: number }>();
  class ClockDate extends Date {
    static now(): number { return now; }
  }
  const context: Record<string, unknown> = {
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: class extends FakeElement {},
    InputEvent: class {},
    ResizeObserver: class { observe() {} unobserve() {} },
    Date: ClockDate,
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++fieldId).padStart(12, "0")}` },
    document,
    window: { addEventListener() {}, removeEventListener() {}, innerHeight: 900, innerWidth: 1200 },
    glossUi: {
      isOwnNode: () => false,
      setLines() {},
      setNotice() {},
      showToast: (toast: { tone: string; text: string; action?: string }) => toasts.push(toast),
      showCard() {},
      hideCard() {},
      mirrorElement: () => ({ style: {}, append() {}, replaceChildren() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) }),
    },
    requestAnimationFrame: () => 1,
    setTimeout: (callback: () => unknown, delay = 0) => {
      const timer = { id: ++timerId, delay, callback, cancelled: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id: number) => {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cancelled = true;
    },
    getComputedStyle: () => ({}),
  };
  const scheduleTimer = context.setTimeout as (callback: () => unknown, delay?: number) => number;
  runInNewContext(readFileSync("extension/content/edits.js", "utf8"), context);
  context.glossFields = {
    resolve(target: unknown) {
      if (!(target instanceof FakeInput)) return null;
      const kind = (context.glossEdits as FieldKindApi).fieldKind({
        tag: target.tagName,
        type: target.getAttribute("type") ?? "text",
        readOnly: target.readOnly,
        disabled: target.disabled,
        isContentEditable: target.isContentEditable,
        attributes: target.attributes,
      });
      if (!kind) return null;
      let field = fieldHandles.get(target);
      if (!field || field.kind !== kind) {
        field = { element: target, kind, adapter: {} };
        fieldHandles.set(target, field);
      }
      return field;
    },
    unsupportedEditorIn() { return null; },
    snapshot(field: { element: FakeInput; kind: string }) {
      const rawText = field.element.value;
      const previous = snapshots.get(field.element);
      const version = previous ? previous.version + Number(previous.rawText !== rawText) : 1;
      snapshots.set(field.element, { rawText, version });
      const text = rawText.normalize("NFC").replace(/\r\n?/g, "\n");
      const normalizedToRaw = Array.from({ length: text.length + 1 }, (_v, i) => i);
      const rawToNormalized = Array.from({ length: rawText.length + 1 }, (_v, i) => i);
      return { element: field.element, kind: field.kind, rawText, text, version, map: { normalizedToRaw, rawToNormalized }, segments: [] };
    },
    selectionOffset(field: { element: FakeInput }, snapshot: { map: { rawToNormalized: number[] } }) {
      return snapshot.map.rawToNormalized[field.element.selectionStart] ?? null;
    },
    async apply(field: { element: FakeInput; kind: string }, snapshot: { rawText: string; text: string }, range: Suggestion) {
      const input = field.element;
      const expected = snapshot.text.slice(0, range.start) + range.replacement + snapshot.text.slice(range.end);
      if (input.value !== snapshot.rawText || input.rejectRangeText) return { ok: false, reason: "rejected" };
      input.setRangeText(range.replacement, range.start, range.end);
      return await new Promise<{ ok: boolean; reason?: string; snapshot?: unknown }>((resolve) => {
        scheduleTimer(() => {
          if (input.value !== expected) {
            resolve({ ok: false, reason: "rejected" });
            return;
          }
          const next = (context.glossFields as { snapshot(field: { element: FakeInput; kind: string }): unknown }).snapshot(field);
          resolve({ ok: true, snapshot: next });
        }, 60);
      });
    },
  };
  context.glossGeometry = { measure: () => [] };
  const source = readFileSync("extension/content/checks.js", "utf8").replace(
    "globalThis.glossChecks = Object.freeze({ setEnabled, isEnabled: () => enabled, unsupportedEditorOnPage });",
    "globalThis.__checkInternals = { track, runCheck, schedule, apply, dismiss, onFocus, fields }; globalThis.glossChecks = Object.freeze({ setEnabled, isEnabled: () => enabled, unsupportedEditorOnPage });",
  );
  runInNewContext(source, context);
  const internals = context.__checkInternals as Internals;
  const checks = context.glossChecks as { setEnabled(next: boolean, send: (message: Message) => unknown, handlers: object): void };
  const send = (message: Message) => {
    messages.push(message);
    return answer(message);
  };
  checks.setEnabled(true, send, {});

  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }
  async function fireTimer(id?: number): Promise<Timer | undefined> {
    const timer = timers.find((item) => !item.cancelled && (id === undefined || item.id === id));
    if (!timer) return undefined;
    timer.cancelled = true;
    timer.callback();
    await flush();
    return timer;
  }

  return {
    checks, internals, messages, timers, toasts,
    fireTimer,
    advance(ms: number) { now += ms; },
    input(value = TEXT) { return new FakeInput(value); },
    track(input: FakeInput) { return internals.track(input); },
    async flush() { await flush(); },
  };
}

function installSuggestion(state: FieldState, contextToken = "context-1"): Suggestion {
  const item = { ...suggestion };
  state.suggestions = [item];
  state.suggestionContexts.set(item, { fieldId: state.fieldId as string, contextToken, textHash: HASH });
  return item;
}

describe("extension field safety", () => {
  it("does not read or dispatch a tracked field that becomes a password before its timer fires", async () => {
    const harness = createHarness();
    const input = harness.input();
    const state = harness.track(input);
    expect(state).not.toBeNull();
    harness.internals.schedule(state as FieldState, 0);
    const timerId = (state as FieldState).timer;

    input.attributes.type = "password";
    await harness.fireTimer(timerId);

    expect(harness.messages).toEqual([]);
    expect(harness.internals.fields.has(input)).toBe(false);
    expect((state as FieldState).text).toBe("");
    expect((state as FieldState).fieldId).toBeNull();
  });

  it("untracks an opted-out field before checking and scrubs its cached text", async () => {
    const harness = createHarness();
    const input = harness.input();
    const state = harness.track(input) as FieldState;
    input.attributes["data-gloss"] = "off";

    await harness.internals.runCheck(state);

    expect(harness.messages).toEqual([]);
    expect(state.text).toBe("");
    expect(state.suggestions).toEqual([]);
    expect(harness.internals.fields.has(input)).toBe(false);
  });

  it("does not let a late response attach to a removed and retracked field", async () => {
    let resolveCheck!: (value: unknown) => void;
    const harness = createHarness(() => new Promise((resolve) => { resolveCheck = resolve; }));
    const input = harness.input();
    const oldState = harness.track(input) as FieldState;
    const oldFieldId = oldState.fieldId;
    const request = harness.internals.runCheck(oldState);
    expect(harness.messages[0]).toEqual({ type: "check", text: TEXT, fieldId: oldFieldId });

    input.isConnected = false;
    expect(harness.track(input)).toBeNull();
    input.isConnected = true;
    const newState = harness.track(input) as FieldState;
    expect(newState.fieldId).not.toBe(oldFieldId);

    resolveCheck(success("old-context"));
    await request;

    expect(oldState.text).toBe("");
    expect(newState.suggestions).toEqual([]);
    expect(newState.suggestionContexts.size).toBe(0);
    expect(harness.internals.fields.get(input)).toBe(newState);
  });

  it("carries the check field and result context into its decision", async () => {
    const harness = createHarness(() => success("result-context"));
    const input = harness.input();
    const state = harness.track(input) as FieldState;

    await harness.internals.runCheck(state);
    const item = state.suggestions[0];
    harness.internals.dismiss(state, item);

    expect(harness.messages).toEqual([
      { type: "check", text: TEXT, fieldId: state.fieldId },
      {
        type: "decide", id: item.id, decision: "rejected", textHash: HASH,
        fieldId: state.fieldId, contextToken: "result-context",
      },
    ]);
  });

  it("drops an in-flight result when checks are disabled while the response is waiting", async () => {
    let resolveCheck!: (value: unknown) => void;
    const harness = createHarness(() => new Promise((resolve) => { resolveCheck = resolve; }));
    const input = harness.input();
    const state = harness.track(input) as FieldState;
    const request = harness.internals.runCheck(state);

    harness.checks.setEnabled(false, () => undefined, {});
    resolveCheck(success());
    await request;

    expect(state.text).toBe("");
    expect(state.suggestions).toEqual([]);
    expect(harness.messages.filter((message) => message.type === "decide")).toEqual([]);
  });

  it("does not apply or report a fix after the field becomes a password", () => {
    const harness = createHarness();
    const input = harness.input();
    const state = harness.track(input) as FieldState;
    const item = installSuggestion(state);
    input.attributes.type = "password";

    harness.internals.apply(state, item);

    expect(input.value).toBe(TEXT);
    expect(harness.messages).toEqual([]);
    expect(state.text).toBe("");
    expect(state.suggestions).toEqual([]);
  });

  it("reports accepted only after the adapter confirms the expected replacement", async () => {
    const harness = createHarness();
    const input = harness.input();
    const state = harness.track(input) as FieldState;
    const item = installSuggestion(state, "apply-context");

    const applying = harness.internals.apply(state, item);
    expect(harness.messages.filter((message) => message.type === "decide")).toEqual([]);
    expect(input.value).toBe("I went home.");
    const confirmation = harness.timers.find((timer) => !timer.cancelled && timer.delay === 60);
    expect(confirmation).toBeDefined();
    await harness.fireTimer(confirmation?.id);
    await applying;

    const decisions = harness.messages.filter((message) => message.type === "decide");
    expect(decisions).toEqual([{
      type: "decide", id: item.id, decision: "accepted", textHash: HASH,
      fieldId: state.fieldId, contextToken: "apply-context",
    }]);
    expect(state.checked).toBe("I went home.");
  });

  it("sends no accepted decision when the host refuses or rolls back the DOM edit", async () => {
    const harness = createHarness();
    const input = harness.input();
    input.rejectRangeText = true;
    const state = harness.track(input) as FieldState;
    const item = installSuggestion(state);

    await harness.internals.apply(state, item);

    expect(input.value).toBe(TEXT);
    expect(harness.messages.filter((message) => message.type === "decide" && message.decision === "accepted")).toEqual([]);
    expect(harness.toasts.some((toast) => toast.text.includes("did not accept the change"))).toBe(true);
  });

  it("sends no accepted decision when the host rolls back a DOM edit before confirmation", async () => {
    const harness = createHarness();
    const input = harness.input();
    const state = harness.track(input) as FieldState;
    const item = installSuggestion(state);

    const applying = harness.internals.apply(state, item);
    expect(input.value).toBe("I went home.");
    input.value = TEXT;
    const confirmation = harness.timers.find((timer) => !timer.cancelled && timer.delay === 60);
    await harness.fireTimer(confirmation?.id);
    await applying;

    expect(harness.messages.filter((message) => message.type === "decide" && message.decision === "accepted")).toEqual([]);
    expect(state.checked).toBeNull();
    expect(harness.toasts.some((toast) => toast.text.includes("did not accept the change"))).toBe(true);
  });

  it.each(["password", "opt-out", "disabled"] as const)(
    "sends no accepted decision and scrubs state when Apply is invalidated by %s before confirmation",
    async (invalidation) => {
      const harness = createHarness();
      const input = harness.input();
      const state = harness.track(input) as FieldState;
      const item = installSuggestion(state);

      const applying = harness.internals.apply(state, item);
      expect(input.value).toBe("I went home.");
      const confirmation = harness.timers.find((timer) => !timer.cancelled && timer.delay === 60);
      if (invalidation === "password") input.attributes.type = "password";
      else if (invalidation === "opt-out") input.attributes["data-gloss"] = "off";
      else harness.checks.setEnabled(false, () => undefined, {});
      await harness.fireTimer(confirmation?.id);
      await applying;

      expect(harness.messages.filter((message) => message.type === "decide" && message.decision === "accepted")).toEqual([]);
      expect(state.text).toBe("");
      expect(state.suggestions).toEqual([]);
      expect(state.fieldId).toBeNull();
    },
  );

  it("keeps the deferred normalization policy: non-NFC text remains uncheckable", async () => {
    // Deferred normalization policy: keep excluding non-NFC text until ranges can be mapped safely.
    const harness = createHarness();
    const input = harness.input("Cafe\u0301 and tea.");
    const state = harness.track(input) as FieldState;

    await harness.internals.runCheck(state);

    expect(harness.messages).toEqual([]);
    expect(state.checked).toBeNull();
  });

  it("retries the same text a bounded number of times and can recover after another failure", async () => {
    let attempts = 0;
    const harness = createHarness(() => {
      attempts += 1;
      return attempts <= 4 ? { ok: false, error: "unreachable" } : success("recovered-context");
    });
    const input = harness.input();
    const state = harness.track(input) as FieldState;

    await harness.internals.runCheck(state);
    expect(state.checked).toBeNull();
    for (let retry = 0; retry < 3; retry += 1) {
      const timer = harness.timers.find((item) => !item.cancelled);
      expect(timer).toBeDefined();
      await harness.fireTimer(timer?.id);
    }
    expect(attempts).toBe(4);
    expect(state.checked).toBeNull();
    expect(harness.timers.some((timer) => !timer.cancelled)).toBe(false);
    expect(harness.toasts.at(-1)?.text).toContain("Focus this field again after a minute to retry.");

    harness.internals.onFocus({ target: input });
    expect(harness.timers.some((timer) => !timer.cancelled)).toBe(false);
    harness.advance(60_001);
    harness.internals.onFocus({ target: input });
    const retry = harness.timers.find((timer) => !timer.cancelled);
    expect(retry).toBeDefined();
    await harness.fireTimer(retry?.id);

    expect(attempts).toBe(5);
    expect(state.checked).toBe(TEXT);
    expect(state.suggestions).toHaveLength(1);
  });
});
