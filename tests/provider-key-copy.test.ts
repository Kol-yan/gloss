import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyHint } from "@/components/key-hint";
import { SettingsPanel } from "@/components/provider-access";
import { CheckBar } from "@/features/editor/check-bar";
import { keyProblem, serverHasNoKey } from "@/features/editor/cloud-access";
import * as access from "@/features/api/use-access";
import * as copy from "@/shared/provider-key-copy";
import type { MeResponse } from "@/shared/contracts";

function session(keySource: MeResponse["keySource"]): MeResponse {
  return {
    learner: { id: "copy-learner", displayName: "You" },
    accessMode: keySource === "hosted" ? "hosted" : "byok",
    keySource,
    aiEnabled: true,
    quotas: { proofread: { used: 0, limit: 20 }, detect: { used: 0, limit: 20 }, evaluate: { used: 0, limit: 30 }, asrSeconds: { used: 0, limit: 600 } },
  };
}

function render(component: ComponentType, keySource: MeResponse["keySource"]): string {
  vi.spyOn(access, "useAccess").mockReturnValue({
    session: session(keySource), checked: true, hasKey: false, keyRejected: false, keyDoubt: null, storageNotice: null, sessionRevision: 0, learnerRevision: 0,
  });
  return renderToStaticMarkup(createElement(component));
}

describe("what the website says about provider keys", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("offers a key field in Settings only when the key belongs in this browser", () => {
    expect(render(SettingsPanel, "browser")).toContain('type="password"');
    const server = render(SettingsPanel, "server");
    expect(server).not.toContain("<input");
    expect(server).toContain("Settings → Providers");
  });

  it("never tells a learner with keys on the server to add one", () => {
    expect(render(KeyHint, "browser")).toContain("Add your own provider key");
    expect(render(KeyHint, "server")).toBe(copy.SERVER_KEY_HINT);
  });

  it("names the key, not a general failure, under the editor", () => {
    const bar = (keyProblem: copy.KeyProblem | null, status: "failed" | "unavailable", keysOnServer = false) =>
      renderToStaticMarkup(createElement(CheckBar, { keyProblem, status, keysOnServer, checksLeft: null, textIsEmpty: false,
        length: 5, suggestionCount: 0, onCheck: () => {}, onOpenSheet: () => {} })).replaceAll("&#x27;", "'");
    expect(bar("provider_key_missing", "unavailable")).toContain("AI checking needs your provider key.");
    expect(bar("provider_key_rejected", "failed")).toContain("Your provider key isn't working.");
    expect(bar("provider_key_rejected", "failed", true)).not.toContain("Update key");
    expect(bar(null, "failed")).toContain("We couldn't check your text just now.");
    expect(keyProblem({ ...session("browser"), aiEnabled: false }, { hasKey: false, keyRejected: false })).toBeNull();
    expect(keyProblem(session("browser"), { hasKey: false, keyRejected: false })).toBe("provider_key_missing");
    expect(keyProblem(session("server"), { hasKey: false, keyRejected: false })).toBeNull();
  });

  it("asks for a key on a server without one instead of calling a demo used up", () => {
    const task = { ready: false, provider: null, model: null, reason: "missing_key" as const };
    const noKey = { ...session("hosted"), aiEnabled: false, aiTasks: { writing: task, practice: task } };
    expect(serverHasNoKey(noKey)).toBe(true);
    expect(keyProblem(noKey, { hasKey: false, keyRejected: false })).toBe("provider_key_missing");
    const paused = { ...task, reason: "ai_disabled" as const };
    expect(serverHasNoKey({ ...noKey, aiTasks: { writing: paused, practice: paused } })).toBe(false);
    vi.spyOn(access, "useAccess").mockReturnValue({
      session: noKey, checked: true, hasKey: false, keyRejected: false, keyDoubt: null, storageNotice: null, sessionRevision: 0, learnerRevision: 0,
    });
    const settings = renderToStaticMarkup(createElement(SettingsPanel));
    expect(settings).toContain(copy.SERVER_HAS_NO_KEY);
    expect(settings).not.toContain("demo");
  });

  it("keeps the sentences in one module and does not promise OpenRouter only", () => {
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/u.test(file));
    const strays = sources.filter((file) => /(?:own|your) (?:OpenRouter|provider|AI) key/iu
      .test(readFileSync(path.join("src", file), "utf8").replace(/^\s*(?:\/\/|\*).*$/gmu, "")));
    expect(strays.sort()).toEqual([
      // Where the Mac app keeps keys, the public page's one-line pitch, and an
      // API answer that only the app's own key screen shows.
      "app/privacy/page.tsx",
      "features/landing/landing.tsx",
      "server/models/key-test.ts",
      "shared/provider-key-copy.ts",
    ]);
  });
});
