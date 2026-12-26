import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { PROVIDER_CATALOG } from "@/server/models/catalog";
import * as mockProvider from "@/server/models/mock-provider";
import { handleTestKey, type HandlerOptions } from "@/server/models/screen-handlers";
import { saveProviderKey } from "@/server/models/key-store";
import type { Learner } from "@/server/auth/sessions";
import { createTempDb } from "./server/helpers/db";
import { renderAddKey, renderModels } from "../desktop/src/ai-view";
import type { AiSettingsView } from "@/shared/ai-settings";

const KEY = `fake-key-${"z".repeat(14)}`;
const MODEL = "microsoft/mai-transcribe-2-streaming";

function source(path: string): string {
  return readFileSync(path, "utf8");
}

class FakeVercelLiveSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  readonly url: string;
  readonly sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: Event) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  private closed = false;

  constructor(url: string) {
    super();
    this.url = url;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      const event = new Event("open");
      this.dispatchEvent(event);
      this.onopen?.();
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data !== "string") {
      setTimeout(() => this.emitText({ type: "transcript-final", text: "hello" }), 0);
      return;
    }
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === "transcription-stream.audio-done") {
      setTimeout(() => {
        this.emitText({ type: "finish", text: "hello", segments: [] });
        this.close(1000);
      }, 0);
    }
  }

  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
    this.onclose?.({ code });
  }

  private emitText(value: unknown): void {
    if (this.closed) return;
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }
}

afterEach(() => vi.unstubAllEnvs());

describe("desktop provider readiness regressions", () => {
  it("opens every listed key page and data policy, and reports an opener refusal", () => {
    const commands = source("desktop/src-tauri/src/commands.rs");
    const allowlist = commands.match(/const KEY_PAGE_HOSTS:[^=]*=\s*\[([\s\S]*?)\];/);
    expect(allowlist, "the Rust command has a bounded key-page allowlist").not.toBeNull();
    const allowedHosts = [...allowlist![1]!.matchAll(/"([a-z0-9.-]+)"/g)].map((match) => match[1]!).sort();
    const listedHosts = [...new Set(PROVIDER_CATALOG
      .flatMap((provider) => [provider.screen.keyPage, provider.screen.data.page])
      .filter(Boolean)
      .map((page) => new URL(`https://${page}`).hostname))]
      .sort();
    expect(allowedHosts).toEqual(listedHosts);

    const provider = {
      id: "soniox", name: "Soniox", group: "Dictation" as const, recommended: true, serves: "Dictation", phrase: "",
      tooltip: "", keyAdded: false, more: false, keyPage: "console.soniox.com",
    };
    const addKey = renderAddKey(provider, {
      provider: "soniox", error: null, busy: false,
      linkError: "Could not open this page. Copy https://console.soniox.com into your browser.",
    });
    expect(addKey).toContain("Could not open this page.");
    expect(addKey).toContain("https://console.soniox.com");
    expect(source("desktop/src/ai-settings.ts")).toMatch(/openKeyPage[\s\S]*?if\s*\(!opened\)/);
  });

  it("sends the selected Dictation model through the model check", async () => {
    const view: AiSettingsView = {
      providers: [{ id: "vercel", name: "Vercel AI Gateway", group: "Dictation", recommended: false,
        serves: "Dictation", phrase: "Speech to text", tooltip: "", keyAdded: true, more: false, keyPage: "vercel.com" }],
      tasks: {
        dictation: { models: [{ provider: "vercel", providerName: "Vercel AI Gateway", model: MODEL,
          name: "MAI-Transcribe 2 Streaming", recommended: false, phrase: "", tooltip: "", preview: false, mode: "Live" }],
          fallbackModels: [], selected: { provider: "vercel", model: MODEL }, backup: null },
        writing: { models: [], fallbackModels: [], selected: null, backup: null },
        practice: { models: [], fallbackModels: [], selected: null, backup: null },
      },
    };
    const button = renderModels(view, "dictation");
    expect(button).toContain(`data-action="test-model" data-provider="vercel" data-model="${MODEL}"`);
    expect(source("desktop/src/ai-api.ts")).toMatch(/testKey:\s*\(provider: string, model\?: string\)/);
    expect(source("desktop/src/ai-api.ts")).toMatch(/\{\s*model\s*\}/);
    expect(source("src/shared/ai-settings.ts")).toMatch(/AiTestKeyRequest/);
    const route = source("src/app/api/ai-settings/keys/[provider]/test/route.ts");
    expect(route).toContain("TestKeyRequest.parse(await readBoundedJson(request)).model");
    expect(route).toContain("handleTestKey(await requireLearner(), provider, undefined, model)");

    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const secret = randomBytes(32);
    const options = { db: temp.db, secret };
    const sockets: FakeVercelLiveSocket[] = [];
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    try {
      saveProviderKey(learner.id, "vercel", KEY, {}, options);
      const callWithModel = handleTestKey as unknown as (
        learner: Learner,
        provider: string,
        options: HandlerOptions,
        model: string,
      ) => Promise<Response>;
      const selectedModelResult = await (await callWithModel(learner, "vercel", {
        ...options,
        realtimeSocketFactory: (url) => {
          const socket = new FakeVercelLiveSocket(url);
          sockets.push(socket);
          return socket;
        },
      }, MODEL)).json();
      expect(selectedModelResult).toEqual({ ok: true });
      expect(sockets).toHaveLength(1);
      const liveUrl = new URL(sockets[0]!.url);
      expect(liveUrl.protocol).toBe("wss:");
      expect(liveUrl.searchParams.get("ai-model-id")).toBe(MODEL);
      expect(sockets[0]!.sent.some((item) => typeof item !== "string")).toBe(true);
      expect(await (await callWithModel(learner, "vercel", options, "unverified-model")).json())
        .toEqual({ ok: false, message: "Choose a Dictation model from this provider." });
      expect(providerCall).not.toHaveBeenCalled();
    } finally {
      providerCall.mockRestore();
      temp.cleanup();
    }
  });
});
