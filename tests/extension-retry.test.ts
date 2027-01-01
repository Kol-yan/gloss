import { describe, expect, it, vi } from "vitest";
import { createRouter } from "../extension/lib/router.mjs";
import { readSettings } from "../extension/lib/settings.mjs";
import { harness, type Message } from "./helpers/writing-controller-harness";

const settings = readSettings({ appOrigin: "http://localhost:3000", checksEnabled: true });
const identity = { learnerId: "l1", origin: settings.appOrigin };
const START = Date.UTC(2026, 10, 4, 12, 0, 0);
const tab = (id: number) => ({
  id: "gloss-extension", frameId: 0, documentId: `document-${id}`,
  url: "https://mail.example/editor", tab: { id, url: "https://mail.example/editor" },
});
const ask = (text: string, over: Message = {}) => ({
  type: "check", text, sentences: [text], fieldId: "field-1", expectedIdentity: identity, intent: { kind: "human-edit", epoch: 0 }, ...over,
});
const again = (text: string) => ask(text, { intent: { kind: "explicit", epoch: 0 }, retry: true });

function background() {
  let time = START;
  const check = vi.fn(async (): Promise<Message> => ({ ok: true, textHash: "a".repeat(64), suggestions: [] }));
  const listWords = vi.fn(async (): Promise<Message> => ({ ok: true, words: [] }));
  const router = createRouter({
    api: { check, listWords, me: vi.fn(async () => ({ ok: true, ...identity })) },
    extensionId: "gloss-extension", getSettings: async () => settings, now: () => time, randomToken: () => `context-${Math.random()}`,
  });
  return { router, check, listWords, advance: (ms: number) => { time += ms; } };
}

describe("an error stays where it happened", () => {
  for (const error of ["unreachable", "signed_out", "settings", "paused", "update_app", "rate_limited"]) {
    it(`${error} in one tab does not stop another tab`, async () => {
      const { router, check } = background();
      check.mockResolvedValueOnce({ ok: false, error });
      expect(await router.handle(ask("She go home."), tab(1))).toMatchObject({ ok: false, error });
      expect(await router.handle(ask("He go home."), tab(2))).toMatchObject({ ok: true });
      expect(check).toHaveBeenCalledTimes(2);
    });
  }

  it("a word list that did not load does not stop the checks", async () => {
    const { router, check, listWords } = background();
    listWords.mockResolvedValueOnce({ ok: false, error: "unreachable" });
    expect(await router.handle({ type: "words" }, tab(1))).toMatchObject({ ok: false });
    expect(await router.handle(ask("She go home."), tab(1))).toMatchObject({ ok: true });
    expect(check).toHaveBeenCalledOnce();
  });

  it("a provider that asked to wait is left alone by every tab, and each says why", async () => {
    const { router, check } = background();
    const wait = { error: "rate_limited", retryAt: START + 600_000, task: "writing", fallbackConfigured: false };
    check.mockResolvedValueOnce({ ok: false, ...wait });
    await router.handle(ask("She go home."), tab(1));
    expect(await router.handle(ask("He go home."), tab(2))).toMatchObject({ ok: false, ...wait });
    expect(check).toHaveBeenCalledOnce();
  });
});

describe("Try again", () => {
  for (const failure of [
    { error: "unreachable" }, { error: "paused" },
    { error: "rate_limited", retryAt: START + 600_000, task: "writing", fallbackConfigured: false },
  ]) {
    it(`asks the server after ${failure.error}, and a good answer ends the wait for everybody`, async () => {
      const { router, check } = background();
      check.mockResolvedValueOnce({ ok: false, ...failure });
      await router.handle(ask("She go home."), tab(1));
      // The extension by itself does not repeat it so soon.
      expect(await router.handle(ask("She go home."), tab(1))).toMatchObject({ ok: false, error: failure.error });
      expect(check).toHaveBeenCalledOnce();
      expect(await router.handle(again("She go home."), tab(1))).toMatchObject({ ok: true });
      expect(check).toHaveBeenCalledTimes(2);
      for (const id of [1, 2]) expect(await router.handle(ask("He go home."), tab(id))).toMatchObject({ ok: true });
    });
  }

  it("works also when this browser has used up its checks for the minute", async () => {
    const { router, check } = background();
    for (let index = 0; index < 12; index += 1) await router.handle(ask(`Sentence number ${index}.`), tab(1));
    expect(await router.handle(ask("She go home."), tab(1))).toMatchObject({ error: "busy" });
    expect(await router.handle(again("She go home."), tab(1))).toMatchObject({ ok: true });
    expect(check).toHaveBeenCalledTimes(13);
  });

  it("is a request also while the page itself still waits for the provider", async () => {
    let paused = true;
    const h = harness({ handler: (message) => message.type !== "check" || message.cacheOnly ? undefined
      : paused ? { ok: false, error: "rate_limited", retryAt: h.time() + 40_000, task: "writing", fallbackConfigured: false }
        : { ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, textHash: "hash", contextToken: "token", suggestions: [] } });
    const paid = () => h.messages.filter((message) => message.type === "check" && !message.cacheOnly);
    const field = h.field("");
    await h.flush();
    h.change(field, "She go to school.");
    // Three waits in a row end the automatic attempts.
    for (let second = 0; second < 180 && h.panel.model?.statusLine?.action?.label !== "Try again"; second += 1) await h.advance(1_000);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Try again");
    const before = paid().length;
    paused = false;
    h.panel.handlers.onStatusAction();
    await h.advance(100);
    expect(paid()).toHaveLength(before + 1);
    expect(paid().at(-1)).toMatchObject({ retry: true });
    await h.advance(1_000);
    expect(h.panel.model?.statusLine).toBeNull();
  });
});
