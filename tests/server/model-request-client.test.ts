import { describe, expect, it, vi } from "vitest";
import { ProofreadResponse } from "@/shared/contracts";
import { hashText } from "@/lib/text";
import { reserve } from "@/server/budget";
import { getConfig, quotaLimits } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/service";
import { readDailyModelUsage, readMonthlyRoleModelUsage } from "@/server/usage/counter";
import { modelRequestClient } from "@/server/usage/request-telemetry";
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
import { POST as detectRoute } from "@/app/api/detect/route";
import { POST as learningRoute } from "@/app/api/learning/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { chatReply, db, fetchMock, installApp, login, requestId, seedExpression } from "./helpers/app";

installApp();

// Provider usage with the prompt and completion detail objects the parser needs.
const usageWithCache = (cached: number) => ({
  prompt_tokens: 1000,
  completion_tokens: 200,
  prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 0 },
});

function send(route: (request: Request) => Promise<Response>, path: string, body: unknown, client?: string) {
  return route(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: client === undefined ? {} : { "X-Gloss-Client": client },
    body: JSON.stringify(body),
  }));
}

const proofreadBody = () => ({ requestId: requestId(), text: "All good here." });
const runFor = (id: string) => db().prepare("SELECT * FROM check_runs WHERE request_id = ?").get(id);

// Every stored value in the scratch database, as text. A header value that was
// stored anywhere would show up here.
function allStoredText(): string {
  const tables = db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(db().prepare(`SELECT * FROM "${name}"`).all())).join("\n");
}

describe("modelRequestClient", () => {
  it("keeps only the allowlisted client labels", () => {
    expect(modelRequestClient("desktop")).toBe("desktop");
    expect(modelRequestClient("extension")).toBe("extension");
    expect(modelRequestClient("web")).toBe("web");
    expect(modelRequestClient("unknown")).toBe("unknown");
    expect(modelRequestClient(null)).toBe("unknown");
    expect(modelRequestClient("")).toBe("unknown");
    expect(modelRequestClient("Extension")).toBe("unknown");
    expect(modelRequestClient(" web")).toBe("unknown");
    expect(modelRequestClient("web; drop table check_runs")).toBe("unknown");
  });
});

describe("X-Gloss-Client with a version and a platform", () => {
  it("reads the product and drops the rest", () => {
    expect(modelRequestClient("desktop/0.1.0-alpha.1 (macos-arm64)")).toBe("desktop");
    expect(modelRequestClient("extension/0.1.0-alpha.1 (chrome)")).toBe("extension");
    expect(modelRequestClient("extension/0.1.0.12")).toBe("extension");
    for (const bad of ["desktop/", "desktop/latest", "phone/1.0.0", "desktop/1.0.0 (a b)", "desktop/1.0.0 (x) more", "desktop/1.0.0\n", `desktop/${"1".repeat(80)}`]) {
      expect(modelRequestClient(bad), bad).toBe("unknown");
    }
  });

  it("stores only the product with a check", async () => {
    login();
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [] }, usageWithCache(0)));
    const body = proofreadBody();
    expect((await send(proofreadRoute, "/api/proofread", body, "desktop/7.7.7-alpha.7 (macos-arm64)")).status).toBe(200);
    expect(runFor(body.requestId)).toMatchObject({ client: "desktop" });
    expect(allStoredText()).not.toContain("7.7.7");
    expect(allStoredText()).not.toContain("macos-arm64");
  });
});

describe("X-Gloss-Client on model-backed routes", () => {
  it("logs a hosted quota refusal once without adding a provider attempt", async () => {
    const { learner } = login("pilot");
    const now = new Date();
    reserve({
      learnerId: learner.id, kind: "proofread", role: "proofread", requestId: requestId(),
      units: quotaLimits("pilot").proofread, maxCostMicros: 0,
    }, { db: db(), now, config: getConfig() });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const body = { requestId: requestId(), text: "Private test marker. Another sentence." };
      expect((await send(proofreadRoute, "/api/proofread", body, "desktop")).status).toBe(429);
      const events = info.mock.calls.map(([line]) => String(line)).filter((s) => s.startsWith("[gloss] model request "));
      expect(events).toEqual([
        "[gloss] model request role=proofread client=desktop sentences=2 provider=- model=- fallback=0 " +
        "input_tokens=0 cached_tokens=0 output_tokens=0 status=local_limit retry_after_s=-",
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readDailyModelUsage(learner.id, { db: db() })).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it("reconciles three proofreading attempts and one cleanup on the same provider", async () => {
    const { learner } = login();
    const now = new Date();
    const check = { corrections: [], improvements: [] };
    fetchMock
      .mockResolvedValueOnce(chatReply(check, { prompt_tokens: 1700, completion_tokens: 300,
        prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 50 } }))
      .mockResolvedValueOnce(Response.json({ error: { message: "Private provider body." } },
        { status: 429, headers: { "Retry-After": "20" } }))
      .mockResolvedValueOnce(chatReply(check, null))
      .mockResolvedValueOnce(chatReply({ text: "Hello there." }, { prompt_tokens: 600, completion_tokens: 150 }));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const statuses: number[] = [];
      // The web route treats its legacy fresh bit as a no-op, so attempts that
      // must reach the provider again come from another client.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        statuses.push((await send(proofreadRoute, "/api/proofread", { ...proofreadBody(), fresh: true }, "desktop")).status);
      }
      // The public route reports an unavailable model for the provider's 429.
      expect(statuses).toEqual([200, 503, 200]);
      expect(await cleanDictationFinal(learner.id, "Hello there", { provider: "meta" },
        { db: db(), config: getConfig(), now, client: "desktop" })).toBe("Hello there.");
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const totals = readMonthlyRoleModelUsage(learner.id, now.toISOString().slice(0, 7), { db: db() });
      expect(totals).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "proofread", provider: "openrouter", requests: 3, answers: 2,
          measuredResponses: 1, inputTokens: 1700, outputTokens: 300, reasoningTokens: 50, averageTokens: 2000 }),
        expect.objectContaining({ role: "dictation_cleanup", provider: "openrouter", requests: 1, answers: 1,
          measuredResponses: 1, inputTokens: 600, outputTokens: 150, averageTokens: 750 }),
      ]));
      expect(readDailyModelUsage(learner.id, { day: now.toISOString().slice(0, 10), db: db() }))
        .toEqual([expect.objectContaining({ provider: "openrouter", task: "writing", requests: 4,
          inputTokens: 2300, cacheReadTokens: 400, outputTokens: 400 })]);
      expect(info.mock.calls.map(([line]) => String(line)).filter((s) => s.startsWith("[gloss] model request ")))
        .toEqual(expect.arrayContaining([
          expect.stringContaining("status=provider_limit retry_after_s=20"),
          expect.stringContaining("role=dictation_cleanup client=desktop sentences=1"),
        ]));
      expect(JSON.stringify(info.mock.calls)).not.toContain("Private provider body.");
    } finally {
      info.mockRestore();
    }
  });

  it("stores the client and the provider's cached input tokens on a successful check", async () => {
    login();
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [] }, usageWithCache(600)));
    const body = proofreadBody();

    const response = await send(proofreadRoute, "/api/proofread", body, "extension");

    expect(response.status).toBe(200);
    expect(ProofreadResponse.parse(await response.json()).checkRunId).toBeTruthy();
    expect(runFor(body.requestId)).toMatchObject({ status: "ok", client: "extension", cached_tokens: 600 });
  });

  it("stores the web client and leaves cached tokens null when the provider reports no usage", async () => {
    login();
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [] }, null));
    const body = proofreadBody();

    expect((await send(proofreadRoute, "/api/proofread", body, "web")).status).toBe(200);

    expect(runFor(body.requestId)).toMatchObject({ status: "ok", client: "web", cached_tokens: null });
  });

  it("stores no client label when the header is absent, since unknown is recorded as NULL", async () => {
    login();
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [] }, usageWithCache(0)));
    const body = proofreadBody();

    expect((await send(proofreadRoute, "/api/proofread", body)).status).toBe(200);

    expect(runFor(body.requestId)).toMatchObject({ client: null, cached_tokens: 0 });
  });

  it("never stores an unrecognised header value, in any table", async () => {
    login();
    const marker = "unlisted-client-marker-9d2e";
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [] }, usageWithCache(0)));
    const body = proofreadBody();

    expect((await send(proofreadRoute, "/api/proofread", body, marker)).status).toBe(200);

    expect(runFor(body.requestId)).toMatchObject({ client: null });
    expect(allStoredText()).not.toContain(marker);
  });

  it("records the cached tokens of a paid answer that cannot be parsed, and still refuses it", async () => {
    login();
    fetchMock.mockResolvedValueOnce(chatReply("not json", usageWithCache(400)));
    const body = proofreadBody();

    const response = await send(proofreadRoute, "/api/proofread", body, "web");

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(runFor(body.requestId)).toMatchObject({ status: "failed", client: "web", cached_tokens: 400 });
  });

  it("accepts the detector header and stores nothing from it in detect_runs", async () => {
    login();
    const text = "A concise sentence.";
    const body = { requestId: requestId(), sentences: [{ hash: await hashText(text), text }] };
    fetchMock.mockResolvedValueOnce(chatReply({
      sentences: [{ sentence_index: 0, needs_correction: 0.05, needs_clarity: 0.1, needs_word_choice: 0.1 }],
    }, usageWithCache(0)));

    expect((await send(detectRoute, "/api/detect", body, "web")).status).toBe(200);

    expect(db().prepare("SELECT status FROM detect_runs WHERE request_id = ?").get(body.requestId))
      .toEqual({ status: "ok" });
  });

  it("stores the learning client and cached tokens on the shared check run", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "bottleneck", meaning: "A point that slows progress." });
    fetchMock.mockResolvedValueOnce(chatReply({ proposals: [] }, usageWithCache(300)));
    const body = { requestId: requestId(), text: "This delay slows progress." };

    expect((await send(learningRoute, "/api/learning", body, "desktop")).status).toBe(200);

    expect(runFor(body.requestId)).toMatchObject({ purpose: "learning", client: "desktop", cached_tokens: 300 });
  });
});
