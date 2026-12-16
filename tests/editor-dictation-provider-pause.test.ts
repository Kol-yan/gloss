import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isAiOff as isAiOffClient, isQuota as isQuotaClient, isUnauthorized as isUnauthorizedClient } from "@/features/api/client";
import { ProviderPauseNotice } from "@/features/editor/provider-pause-notice";
import type { ApiResult } from "@/features/api/client";
import type { DictationResponse } from "@/shared/contracts";
import type { DictationOutcome, ProviderPause } from "@/features/editor/types";
import ts from "typescript";

const retryAt = Date.now() + 60_000;

function getDictateSpeech() {
  const source = readFileSync("src/features/editor/editor-session.tsx", "utf8");
  const start = source.indexOf("const dictateSpeech: Dictate = useCallback(");
  const bodyStart = source.indexOf("async (audio, signal): Promise<DictationOutcome> => {", start);
  const end = source.indexOf("\n  }, []);", bodyStart);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(bodyStart).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(bodyStart);

  const callback = `${source.slice(bodyStart, end)}\n  }`;
  const js = ts.transpileModule(`const dictateSpeech = ${callback}; return dictateSpeech;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(
    "dictate",
    "isUnauthorized",
    "getMe",
    "isQuota",
    "isAiOff",
    "setProviderPause",
    js,
  ) as (
    dictate: () => Promise<ApiResult<DictationResponse>>,
    isUnauthorized: typeof isUnauthorizedClient,
    getMe: () => void,
    isQuota: typeof isQuotaClient,
    isAiOff: typeof isAiOffClient,
    setProviderPause: (pause: ProviderPause | null) => void,
  ) => (audio: Blob, signal?: AbortSignal) => Promise<DictationOutcome>;
}

describe("web dictation provider pause", () => {
  it.each([false, true])("keeps the retry deadline and task when fallbackConfigured is %s", async (fallbackConfigured) => {
    const pauseChanges: Array<ProviderPause | null> = [];
    const failure: ApiResult<DictationResponse> = {
      ok: false,
      code: "rate_limited",
      message: "Please wait.",
      retryAt,
      task: "dictation",
      fallbackConfigured,
    };
    const dictateSpeech = getDictateSpeech()(
      async () => failure,
      isUnauthorizedClient,
      () => undefined,
      isQuotaClient,
      isAiOffClient,
      (pause) => pauseChanges.push(pause),
    );

    await expect(dictateSpeech(new Blob(["fixture audio"]))).resolves.toEqual({ ok: false, reason: "failed" });
    expect(pauseChanges).toEqual([{ retryAt, task: "dictation", fallbackConfigured }]);

    const html = renderToStaticMarkup(createElement(ProviderPauseNotice, { pause: pauseChanges[0] }));
    expect(html).toContain("AI checks paused until");
    expect(html.includes("Set a fallback")).toBe(!fallbackConfigured);
    expect(html.includes('href="gloss://settings/models-dictation-fallback"')).toBe(!fallbackConfigured);
    expect(html.includes('aria-label="Set a fallback in Settings, Dictation tab, Fallback field"')).toBe(!fallbackConfigured);
  });

  it("tells the panel notice the same facts the card shows", () => {
    const base = { retryAt, task: "writing" as const };
    const unset = renderToStaticMarkup(createElement(ProviderPauseNotice, { pause: { ...base, fallbackConfigured: false } }));
    expect(unset).toMatch(/no fallback is set/);
    expect(unset).not.toMatch(/because your provider hit a limit/);
    const set = renderToStaticMarkup(createElement(ProviderPauseNotice, { pause: { ...base, fallbackConfigured: true } }));
    expect(set).not.toMatch(/no fallback is set/);
    expect(set).not.toMatch(/Set a fallback/);
  });

  it("clears the pause after dictation succeeds", async () => {
    const pauseChanges: Array<ProviderPause | null> = [];
    const success: ApiResult<DictationResponse> = {
      ok: true,
      data: { text: "Hello.", rawText: "Hello.", cleaned: false, durationSeconds: 1, countedWords: [] },
    };
    const dictateSpeech = getDictateSpeech()(
      async () => success,
      isUnauthorizedClient,
      () => undefined,
      isQuotaClient,
      isAiOffClient,
      (pause) => pauseChanges.push(pause),
    );

    await expect(dictateSpeech(new Blob(["fixture audio"]))).resolves.toEqual({ ok: true, text: "Hello." });
    expect(pauseChanges).toEqual([null]);
  });
});
