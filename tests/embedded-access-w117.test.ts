import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddedSettingsPanel, SettingsPanel } from "@/components/provider-access";
import { setCurrentSession } from "@/features/api/access-store";
import { learnerStatus } from "@/server/auth/status";
import { MeResponse, type MeResponse as MeResponseT } from "@/shared/contracts";
import { cloudAiAvailable } from "@/features/editor/cloud-access";
import { isEmbeddedLocalModeActive } from "@/server/config";

const ME_EMBEDDED: MeResponseT = {
  learner: { id: "embedded-learner", displayName: "Owner" },
  accessMode: "byok",
  localDesktop: true,
  aiEnabled: true,
  aiReady: true,
  quotas: { proofread: { used: 0, limit: 0, unlimited: true }, detect: { used: 0, limit: 0, unlimited: true }, evaluate: { used: 0, limit: 0, unlimited: true }, asrSeconds: { used: 0, limit: 0, unlimited: true } },
};

const ME_HOSTED_BYOK: MeResponse = {
  ...ME_EMBEDDED,
  learner: { id: "hosted-learner", displayName: "Guest" },
  localDesktop: undefined,
};

describe("embedded (Mac app) local mode never asks the browser for a key", () => {
  afterEach(() => { vi.unstubAllGlobals(); setCurrentSession(null); });

  it("SettingsPanel in embedded mode points to Mac → Providers and offers no key form", () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    }));
    const html = renderToStaticMarkup(createElement(EmbeddedSettingsPanel, { aiEnabled: true }));
    expect(html).toContain("A configured provider is ready");
    expect(html).toContain("Mac → Providers");
    expect(html).toContain("no key needs to be entered in this browser");
    expect(html).not.toContain("OpenRouter key</label>");
    expect(html).not.toContain("Paste your OpenRouter key");
    expect(html).not.toContain("Start with my key");
  });

  it("SettingsPanel in hosted BYOK mode still offers the browser key form", () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    }));
    setCurrentSession(ME_HOSTED_BYOK);
    const html = renderToStaticMarkup(createElement(SettingsPanel));
    expect(html).toContain("Paste your OpenRouter key");
  });

  it("editor does not gate Check with AI on a browser key in embedded mode", () => {
    const source = readFileSync(new URL("../src/features/editor/editor-session.tsx", import.meta.url), "utf8");
    expect(source).toContain('cloudAiAvailable(me.data, access.hasKey, "writing")');
  });

  it("editor unavailable state in embedded mode points to Settings → Mac → Providers, without a browser key ask", () => {
    const source = readFileSync(new URL("../src/features/editor/check-bar.tsx", import.meta.url), "utf8");
    expect(source).toContain("localDesktop");
    expect(source).toContain("Mac → Providers");
    expect(source).toContain('href="/settings"');
    expect(source).toContain("Checks on this device still work");
  });

  it("practice setup error offers both Retry and a Settings path", () => {
    const source = readFileSync(new URL("../src/features/practice/practice-session.tsx", import.meta.url), "utf8");
    expect(source).toContain("Open Settings");
    expect(source).toContain("Try again");
    expect(source).toContain('href="/settings"');
    const written = readFileSync(new URL("../src/features/practice/written-practice.tsx", import.meta.url), "utf8");
    expect(written).toContain('href="/settings"');
  });

  it("provider readiness survives /me parsing and drives embedded availability (W117 regression)", () => {
    // Server computes aiReady (status.ts); the shared schema must not drop it.
    const ready = MeResponse.parse({ ...ME_EMBEDDED, aiReady: true });
    expect(ready.aiReady).toBe(true);
    expect(cloudAiAvailable(ready, false)).toBe(true);

    const notReady = MeResponse.parse({ ...ME_EMBEDDED, aiReady: false });
    expect(notReady.aiReady).toBe(false);
    expect(notReady.aiEnabled).toBe(true);
    // Not ready in the browser even though aiEnabled (kill switch) is on —
    // and still without asking the browser for a key.
    expect(cloudAiAvailable(notReady, false)).toBe(false);
    // Per-task: practice-ready must not enable Writing, and vice versa.
    const practiceOnly = MeResponse.parse({ ...ME_EMBEDDED, aiReady: true, aiTasks: {
      writing: { ready: false, provider: "groq", model: "openai/gpt-oss-120b", reason: "missing_key" },
      practice: { ready: true, provider: "groq", model: "openai/gpt-oss-120b", reason: null } } });
    expect(cloudAiAvailable(practiceOnly, false, "writing")).toBe(false);
    expect(cloudAiAvailable(practiceOnly, false, "practice")).toBe(true);
    const html = renderToStaticMarkup(createElement(EmbeddedSettingsPanel, { aiEnabled: notReady.aiReady ?? notReady.aiEnabled }));
    expect(html).toContain("No usable provider is synced yet");
    expect(html).not.toContain("A configured provider is ready");
  });

  it("server /me status flags embedded local mode only when the engine is embedded", () => {
    // Pure config predicate: no DB learner needed.
    expect(isEmbeddedLocalModeActive({ embeddedLocalMode: true, publicUrl: "http://127.0.0.1:3717" } as never)).toBe(true);
    expect(isEmbeddedLocalModeActive({ embeddedLocalMode: false, publicUrl: "http://127.0.0.1:3717" } as never)).toBe(false);
    expect(learnerStatus).toBeTypeOf("function");
  });
});
