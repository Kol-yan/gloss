import { describe, expect, it, vi } from "vitest";
import { createRouter } from "../extension/lib/router.mjs";
import { readSettings } from "../extension/lib/settings.mjs";
import { harness, type Message } from "./helpers/writing-controller-harness";

// What AI already found stays on the page until the text or the account changes.
const home = { learnerId: "learner-a", origin: "http://127.0.0.1:41001" };
const withFix = (message: Message, identity: Message = home) => {
  const start = String(message.text).indexOf("go");
  return {
    ok: true, identity, textHash: "hash", contextToken: "token",
    suggestions: start < 0 ? [] : [{ id: "fix", category: "error", start, end: start + 2, original: "go", replacement: "went", meaningChange: false }],
  };
};

async function checked(over: { revision?: string; epoch?: number } = {}) {
  let status: Message = {};
  const online = (identity: Message = home, extra: Message = {}) => {
    status = { ok: true, ...identity, identity, settingsRevision: over.revision ?? "model-1|en", textEpoch: over.epoch ?? 0, ...extra };
  };
  online();
  const h = harness({ identity: home, geometryRects: true, handler: (message) => {
    if (message.type === "status") return status;
    if (message.type !== "check" || message.memoryOnly) return undefined;
    return status.ok ? withFix(message, status.identity) : { ok: false, error: status.error };
  } });
  const drawn = new Map<unknown, Message[]>();
  h.context.glossUi.setLines = (state: Message, lines: Message[]) => { drawn.set(state.element, lines); };
  const input = h.field("");
  await h.flush();
  h.change(input, "She go home yesterday.");
  await h.advance(3_000);
  const shown = () => (drawn.get(input) ?? []).filter((line) => line.kind === "correction").length;
  const listed = () => h.panel.model?.compactItems.map((item: Message) => item.suggestion.replacement);
  const paid = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly).length;
  expect(shown()).toBe(1);
  expect(paid()).toBe(1);
  return { h, input, shown, listed, paid, online, offline: (error: string) => { status = { ok: false, error }; } };
}

describe("AI underlines stay", () => {
  for (const error of ["app_closed", "unavailable", "unreachable", "settings"]) {
    it(`through a lost connection (${error}) and after it, with no second request`, async () => {
      const { h, input, shown, listed, paid, online, offline } = await checked();
      offline(error);
      h.focus(input);
      await h.flush();
      await h.advance(100);
      expect(shown()).toBe(1);
      expect(listed()).toEqual(["went"]);
      expect(h.panel.model?.statusLine).toBeTruthy();
      online();
      h.focus(input);
      await h.flush();
      await h.advance(5_000);
      expect(shown()).toBe(1);
      expect(listed()).toEqual(["went"]);
      expect(paid()).toBe(1);
    });
  }

  it("when the look for decisions made elsewhere gets no answer, and that look goes on", async () => {
    let away = false;
    const h = harness({ identity: home, geometryRects: true, handler: (message) => {
      if (message.type === "check-memory.watch") return away ? { ok: false, error: "unavailable" } : { ok: true };
      return message.type === "check" && !message.memoryOnly ? withFix(message, home) : undefined;
    } });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go home yesterday.");
    await h.advance(3_000);
    const listed = () => h.panel.model?.compactItems.map((item: Message) => item.suggestion.replacement);
    expect(listed()).toEqual(["went"]);
    const looks = () => h.messages.filter((message) => message.type === "check-memory.watch").length;
    away = true;
    h.context.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.context.document.hidden = false;
    h.fireDocument("visibilitychange");
    h.focus(input);
    for (let second = 0; second < 20; second += 1) await h.advance(1_000);
    expect(listed()).toEqual(["went"]);
    const before = looks();
    expect(before).toBeGreaterThan(0);
    away = false;
    for (let second = 0; second < 10; second += 1) await h.advance(1_000);
    expect(looks()).toBeGreaterThan(before);
  });

  it("when the app on this computer comes back at another address", async () => {
    const { h, input, shown, paid, online, offline } = await checked({ epoch: 3 });
    offline("app_closed");
    h.focus(input);
    await h.flush();
    await h.advance(100);
    online({ ...home, origin: "http://127.0.0.1:52002" });
    h.focus(input);
    await h.flush();
    await h.advance(5_000);
    expect(shown()).toBe(1);
    expect(paid()).toBe(1);
  });

  it("when a setting changes that is not about this text", async () => {
    const { h, input, shown, listed, paid, online } = await checked();
    for (const settingsRevision of ["model-2|en", "model-2|en,de"]) {
      online(home, { settingsRevision });
      h.focus(input);
      await h.flush();
      await h.advance(5_000);
      expect(shown()).toBe(1);
      expect(listed()).toEqual(["went"]);
    }
    expect(paid()).toBe(1);
  });

  it("after the person comes back to a field, also when texts were cleared once", async () => {
    const { h, input, shown, listed, paid } = await checked({ epoch: 3 });
    h.field("");
    await h.advance(100);
    h.focus(input);
    await h.flush();
    await h.advance(5_000);
    expect(shown()).toBe(1);
    expect(listed()).toEqual(["went"]);
    expect(paid()).toBe(1);
  });

  it("and can be accepted while the connection is away", async () => {
    const { h, input, offline } = await checked();
    offline("app_closed");
    h.focus(input);
    await h.flush();
    await h.advance(100);
    h.panel.handlers.onApply(h.panel.model?.compactItems[0].id);
    await h.advance(1_000);
    expect(input.value).toBe("She went home yesterday.");
  });

  it("but not for another account, and not after the texts were cleared", async () => {
    for (const change of [{ learnerId: "learner-b" }, { textEpoch: 1 }]) {
      const { h, input, shown, online } = await checked();
      online({ ...home, ...change }, change);
      h.focus(input);
      await h.flush();
      await h.advance(200);
      expect(shown(), JSON.stringify(change)).toBe(0);
    }
  });
});

describe("the background keeps answers and questions on their way", () => {
  it("when a site is turned off for somebody else's page", async () => {
    const settings = readSettings({ appOrigin: home.origin, checksEnabled: true });
    let answer: (value: Message) => void = () => undefined;
    const router = createRouter({
      api: { check: vi.fn(() => new Promise<Message>((resolve) => { answer = resolve; })), me: vi.fn(async () => ({ ok: true, ...home })) },
      extensionId: "gloss-extension", getSettings: async () => settings, now: () => 1_000, randomToken: () => `context-${Math.random()}`,
    });
    const sender = { id: "gloss-extension", frameId: 0, documentId: "d", url: "https://mail.example/", tab: { id: 1, url: "https://mail.example/" } };
    const reply = router.handle({ type: "check", text: "She go home.", sentences: ["She go home."], fieldId: "field-1", expectedIdentity: home,
      intent: { kind: "human-edit", epoch: 0 } }, sender);
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    router.sitesChanged();
    answer({ ok: true, textHash: "a".repeat(64), suggestions: [] });
    expect(await reply).toMatchObject({ ok: true });
  });
});

it("Dismiss can be taken back also when nobody is signed in", async () => {
  const h = harness({
    handler: (message) => message.type === "status" ? { ok: false, error: "signed_out" } : undefined,
    localSuggestions: (text) => text.includes("somthing") ? [{
      id: "spelling", category: "error", start: text.indexOf("somthing"), end: text.indexOf("somthing") + 8,
      original: "somthing", replacement: "something", reason: "", meaningChange: false,
    }] : [],
  });
  h.field("Here is somthing.");
  await h.flush();
  await h.advance(300);
  h.panel.openRail();
  await h.advance(16);
  h.panel.handlers.onDismiss("spelling");
  await h.advance(16);
  expect(h.panel.model).toMatchObject({ lastAction: { kind: "dismissed", count: 1 } });
  h.panel.handlers.onToggleDismissed();
  await h.advance(16);
  expect(h.panel.model?.showDismissed).toBe(true);
});
