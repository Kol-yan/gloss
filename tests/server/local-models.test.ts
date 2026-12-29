// A model on the person's own computer, reached through a stand-in server that
// answers the way Ollama and LM Studio document it:
// https://docs.ollama.com/api/openai-models, https://docs.ollama.com/api/errors
// https://lmstudio.ai/docs/developer/openai-compat/models
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve, settle } from "@/server/budget";
import { ConfigError, getConfig, loadConfig } from "@/server/config";
import { errorResponse } from "@/server/http";
import { fundingSource, providerAccessForLearner, resolveProviderAccess, resolveTextRoute } from "@/server/models/access";
import { chatWithRoute } from "@/server/models/dispatch";
import { LocalModelError, ModelOutputError } from "@/server/models/errors";
import { readProviderKey, replaceEmbeddedProviderKeys, saveProviderKey } from "@/server/models/key-store";
import { createLocalFetcher, LOCAL_MODEL_TIMEOUT_MS } from "@/server/models/local-model";
import { validateLocalAddress } from "@/server/models/local-address";
import { clearProviderModelCache } from "@/server/models/provider-model-list";
import {
  handleAddKey, handleCheckModel, handleGetProviderSettingsModels, handleGetSettings, handleGetUsage, handleRemoveKey,
  handleSaveChoice, handleTestKey, type HandlerOptions,
} from "@/server/models/screen-handlers";
import { readModelPreferences } from "@/server/models/settings";
import { proofread } from "@/server/proofread/service";
import { DEFAULT_LOCAL_PROOFREAD_MODEL, LOCAL_PROOFREAD_INSTRUCTION } from "@/server/models/local-proofread-request";
import { LOCAL_CORRECTION_REASON } from "@/shared/suggestions/local-details";
import { LOCAL_NO_KEY, type AiKeyResult, type AiSettingsView } from "@/shared/ai-settings";
import { createTempDb, insertLearner } from "./helpers/db";

type Mode = "ok" | "missing" | "prose" | "not-json" | "slow" | "refuses" | "legacy-only" | "truncated";
interface Seen { method: string; path: string; auth: string | undefined; body: Record<string, unknown> | null }

const OLLAMA_LIST = { object: "list", data: [
  { id: "gemma4:12b", object: "model", created: 1775001600, owned_by: "library" },
  { id: "qwen4:8b", object: "model", created: 1775001500, owned_by: "library" },
  { id: "nomic-embed-text:latest", object: "model", created: 1775001400, owned_by: "library" },
] };
const LM_STUDIO_LIST = { object: "list", data: [
  { id: "google/gemma-4-12b", object: "model", owned_by: "organization_owner" },
  { id: "text-embedding-nomic-embed-text-v1.5", object: "model", owned_by: "organization_owner" },
] };

const secret = randomBytes(32);
const servers: Server[] = [];

async function localServer(list: unknown = OLLAMA_LIST) {
  const seen: Seen[] = [];
  const state: { mode: Mode; answer: string } = { mode: "ok", answer: JSON.stringify({ answer: "yes" }) };
  const server = createServer(async (request, response) => {
    const text = await bodyOf(request);
    seen.push({ method: request.method ?? "", path: request.url ?? "", auth: request.headers.authorization,
      body: text ? JSON.parse(text) as Record<string, unknown> : null });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (request.url === "/v1/models") return send(200, list);
    if (state.mode === "missing") return send(404, { error: { message: "model not found, SECRET-DETAIL", type: "not_found_error" } });
    if (state.mode === "refuses") return send(400, { error: "No models loaded. SECRET-DETAIL" });
    if (state.mode === "legacy-only" && !seen.at(-1)?.body?.response_format) return send(422, { error: "Unsupported" });
    if (state.mode === "not-json") return send(200, "<html>SECRET-DETAIL</html>");
    if (state.mode === "slow") return;
    send(200, {
      id: "chatcmpl-1", object: "chat.completion", created: 1775001600, model: "gemma4:12b", system_fingerprint: "fp_ollama",
      choices: [{ index: 0, finish_reason: state.mode === "truncated" ? "length" : "stop",
        message: { role: "assistant", content: state.mode === "prose" ? "Sure! It looks fine." : state.answer } }],
      usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { address, seen, state, chats: () => seen.filter((item) => item.path === "/v1/chat/completions"), stop: () => stop(server) };
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeEach(() => {
  vi.stubEnv("GLOSSY_MODEL_MOCK", "false");
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:4999");
  for (const level of ["warn", "info", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearProviderModelCache();
  await Promise.all(servers.splice(0).map(stop));
});

const temps: Array<ReturnType<typeof createTempDb>> = [];
afterEach(() => { for (const temp of temps.splice(0)) temp.cleanup(); });

function person() {
  const temp = createTempDb();
  temps.push(temp);
  const learner = createByokSession({ db: temp.db }).learner;
  const options: HandlerOptions = { db: temp.db, secret };
  return { db: temp.db, learner, options };
}
type Person = ReturnType<typeof person>;

const ownServer = (...addresses: string[]) => vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", addresses.join(","));
const request = (body: unknown) => new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
const add = async (who: Person, body: Record<string, unknown>) =>
  await (await handleAddKey(request({ key: "", ...body }), who.learner, "local", who.options)).json() as AiKeyResult;
const settings = async (who: Person) => await handleGetSettings(who.learner, who.options).json() as AiSettingsView;
const choose = (who: Person, task: string, primary: unknown, backup: unknown = null) =>
  handleSaveChoice(request({ task, primary, backup }), who.learner, who.options);
const local = (model: string) => ({ provider: "local", model });

async function connected() {
  const server = await localServer();
  ownServer(server.address);
  const who = person();
  await add(who, { address: server.address });
  return { server, who };
}

async function check(who: Person, text: string) {
  return proofread(who.learner, { requestId: crypto.randomUUID(), text }, {
    db: who.db, config: getConfig(), providerAccess: providerAccessForLearner(who.learner, who.options),
  });
}

async function call(who: Person, role: "proofread" | "practice_pool" | "practice_output", timeoutMs?: number) {
  const config = getConfig();
  const access = resolveProviderAccess(who.learner.id, providerAccessForLearner(who.learner, who.options), who.db);
  const route = resolveTextRoute(access, config, "fast", who.db);
  const now = new Date();
  const kind = role === "proofread" ? "proofread" : role === "practice_pool" ? "practice" : "evaluate";
  const reservation = reserve({ learnerId: who.learner.id, kind, role, requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 },
    { db: who.db, now, config });
  // Every service settles its reservation, whatever the answer was.
  return chatWithRoute({
    model: route.model, messages: [{ role: "user", content: "Hello." }], maxTokens: 4096, timeoutMs,
    jsonSchema: { name: "answer", schema: { type: "object", properties: { answer: { type: "string" } } } },
  }, route, config, { reservation, db: who.db, now }).finally(() => settle(reservation.id, 0, { db: who.db, now, config }));
}

describe("adding a local model", () => {
  it("is offered behind More, with the addresses the two known programs use, in the Mac app", async () => {
    const who = person();
    expect((await settings(who)).providers.some((provider) => provider.id === "local")).toBe(false);
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    expect((await settings(who)).providers.find((provider) => provider.id === "local")).toMatchObject({
      name: "Local model", group: "Text", more: true, keyAdded: false,
      addresses: [
        { name: "Ollama", address: "http://127.0.0.1:11434/v1" },
        { name: "LM Studio", address: "http://127.0.0.1:1234/v1" },
      ],
    });
  });

  it.each([["Ollama", OLLAMA_LIST, ["gemma4:12b", "qwen4:8b"]], ["LM Studio", LM_STUDIO_LIST, ["google/gemma-4-12b"]]])(
    "reads the text models of %s without a key", async (_name, list, expected) => {
      const server = await localServer(list);
      ownServer(server.address);
      const who = person();
      expect(await add(who, { address: server.address })).toEqual({ ok: true });
      expect(server.seen).toEqual([{ method: "GET", path: "/v1/models", auth: undefined, body: null }]);
      const view = await settings(who);
      expect(view.tasks.writing.models.map((model) => model.model)).toEqual(expected);
      expect(view.tasks.practice.models.map((model) => model.model)).toEqual(expected);
      expect(view.tasks.dictation.models).toEqual([]);
      expect(view.tasks.writing.selected).toEqual(local(expected[0]!));
    });

  it("sends an optional key of any length, and keeps a model typed by hand", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    expect(await add(who, { address: server.address, key: "short", model: "my/own-model:q4" })).toEqual({ ok: true });
    expect(server.seen[0]!.auth).toBe("Bearer short");
    expect((await settings(who)).tasks.writing.selected).toEqual(local("my/own-model:q4"));
    await call(who, "proofread");
    expect(server.chats()[0]).toMatchObject({ auth: "Bearer short", body: { model: "my/own-model:q4" } });
  });

  it("explains an empty list, a stopped server and a wrong address, and saves nothing", async () => {
    const empty = await localServer({ object: "list", data: [] });
    const gone = await localServer();
    await gone.stop();
    const other = await localServer("<html></html>");
    ownServer(empty.address, gone.address, other.address);
    const who = person();
    expect(await add(who, { address: empty.address })).toEqual({ ok: false, message: expect.stringMatching(/no models yet/i) });
    expect(await add(who, { address: gone.address })).toEqual({ ok: false, message: expect.stringMatching(/isn't running/i) });
    expect(await add(who, { address: other.address })).toEqual({ ok: false, message: expect.stringMatching(/did not answer like/i) });
    expect(readProviderKey(who.learner.id, "local", who.options)).toBeNull();
  });

  it("hands the Mac app what to keep, with the marker for no key", async () => {
    const server = await localServer();
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const who = person();
    expect(await add(who, { address: `${server.address}/`, key: LOCAL_NO_KEY })).toMatchObject({
      ok: true, storedKey: { provider: "local", address: server.address, models: ["gemma4:12b", "qwen4:8b"] },
    });
  });

  it("shows a newly downloaded model without waiting a day", async () => {
    const list = structuredClone(OLLAMA_LIST);
    const server = await localServer(list);
    ownServer(server.address);
    const who = person();
    await add(who, { address: server.address });
    const names = async () => ((await (await handleGetProviderSettingsModels(who.learner, "local", "writing", who.options)).json()) as
      { models: Array<{ model: string }> }).models.map((model) => model.model);
    expect(await names()).not.toContain("new:4b");
    list.data.push({ id: "new:4b", object: "model", created: 1, owned_by: "library" });
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });
    try { expect(await names()).toContain("new:4b"); } finally { vi.useRealTimers(); }
  });

  it("tests, replaces and removes the connection like any other provider", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    await add(who, { address: server.address });
    expect(await (await handleTestKey(who.learner, "local", who.options)).json()).toEqual({ ok: true });
    await server.stop();
    expect(await (await handleTestKey(who.learner, "local", who.options)).json())
      .toEqual({ ok: false, message: expect.stringMatching(/isn't running/i) });
    handleRemoveKey(who.learner, "local", who.options);
    expect((await settings(who)).tasks.writing.selected).toBeNull();
  });
});

describe("in the Mac app", () => {
  it("chooses the connected model for text at once, and leaves an earlier choice alone", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const server = await localServer();
    const who = person();
    const connect = async () => {
      const added = await add(who, { address: server.address }) as AiKeyResult & { storedKey: object };
      expect(added.ok).toBe(true);
      // The app keeps the connection and hands it back to its engine.
      replaceEmbeddedProviderKeys(who.learner.id, [{ ...added.storedKey, key: LOCAL_NO_KEY } as never], who.options);
    };
    await connect();
    const view = await settings(who);
    for (const task of ["writing", "practice", "answers"] as const) expect(view.tasks[task]?.selected, task).toEqual(local("gemma4:12b"));
    expect(view.tasks.dictation.selected).toBeNull();
    await call(who, "proofread");
    expect(server.chats()).toHaveLength(1);
    expect((await choose(who, "writing", local("qwen4:8b"))).status).toBe(200);
    await connect();
    expect((await settings(who)).tasks.writing.selected).toEqual(local("qwen4:8b"));
  });
});

describe("where a server may be sent", () => {
  it("refuses every inner address on a shared server before any request", async () => {
    const server = await localServer();
    const who = person();
    for (const provider of ["local", "custom"]) {
      const response = await handleAddKey(request({ key: "k".repeat(20), name: "x", address: server.address }),
        who.learner, provider, who.options);
      expect(response.status === 404 || (await response.json() as AiKeyResult).ok === false).toBe(true);
    }
    expect(server.seen).toEqual([]);
  });

  it("does not use a connection saved earlier once the operator takes the permission back", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    await add(who, { address: server.address });
    vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", "");
    server.seen.length = 0;
    await expect(call(who, "proofread")).rejects.toThrow();
    expect((await (await handleTestKey(who.learner, "local", who.options)).json() as AiKeyResult).ok ?? false).toBe(false);
    expect((await settings(who)).tasks.writing.selected).toBeNull();
    expect(server.seen).toEqual([]);
  });

  it("reaches only the addresses the operator listed", async () => {
    const [allowed, other] = [await localServer(), await localServer()];
    ownServer(allowed.address);
    const who = person();
    expect((await add(who, { address: other.address })).ok).toBe(false);
    expect((await add(who, { address: `${allowed.address}/../admin` })).ok).toBe(false);
    saveProviderKey(who.learner.id, "local", LOCAL_NO_KEY, { address: other.address, models: ["m"] }, who.options);
    await expect(call(who, "proofread")).rejects.toThrow();
    expect(other.seen).toEqual([]);
    expect((await settings(who)).providers.find((provider) => provider.id === "local")?.addresses?.map((item) => item.address))
      .toEqual([allowed.address]);
  });

  it("accepts loopback and home addresses, never cloud metadata or credentials in the address", () => {
    for (const good of ["http://127.0.0.1:11434/v1", "http://localhost:1234/v1", "http://192.168.1.20:1234/v1", "http://[::1]:11434/v1",
      "http://host.docker.internal:11434/v1", "https://models.example.com/v1"]) expect(validateLocalAddress(good), good).toBe(good);
    expect(validateLocalAddress(" http://localhost:1234/v1/ ")).toBe("http://localhost:1234/v1");
    for (const bad of ["", "ftp://127.0.0.1/v1", "http://user:pass@127.0.0.1/v1", "http://127.0.0.1/v1?a=1", "http://127.0.0.1/v1#a",
      "http://169.254.169.254/latest", "http://[fe80::1]/v1", "http://0.0.0.0:11434/v1", "http://224.0.0.1/v1", "http://93.184.216.34/v1",
      "http://[::ffff:169.254.169.254]/v1", "http://2852039166/latest"]) {
      expect(validateLocalAddress(bad), bad).toBeNull();
    }
  });

  it("checks where a name points when it connects: no metadata, and plain http stays inside the network", async () => {
    for (const address of ["169.254.169.254", "93.184.216.34"]) {
      await expect(createLocalFetcher(async () => [address])("http://models.test/v1/models", { method: "GET" })).rejects.toThrow();
    }
  });

  it("refuses a broken setting and names only the variable", () => {
    expect(() => loadConfig({ GLOSS_LOCAL_MODEL_ADDRESSES: "http://169.254.169.254/v1" })).toThrow(ConfigError);
    expect(() => loadConfig({ GLOSS_LOCAL_MODEL_ADDRESSES: "http://169.254.169.254/v1" })).toThrow(/GLOSS_LOCAL_MODEL_ADDRESSES/);
    expect(loadConfig({}).localModelAddresses).toEqual([]);
  });

  it("moves a learner of the operator's own budget to their own model, and nobody back", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    const id = insertLearner(who.db);
    const hosted = { ...who, learner: { ...who.learner, id } };
    expect(fundingSource(id, who.db)).toBe("hosted");
    expect(await add(hosted, { address: server.address })).toEqual({ ok: true });
    expect(fundingSource(id, who.db)).toBe("byok");
  });
});

describe("choosing it for each job", () => {
  it.each([OLLAMA_LIST, LM_STUDIO_LIST])("uses one byte-stable plain chat prefix per sentence", async (list) => {
    const server = await localServer(list);
    ownServer(server.address);
    const who = person();
    expect(await add(who, { address: server.address, model: DEFAULT_LOCAL_PROOFREAD_MODEL })).toEqual({ ok: true });
    server.state.answer = "She goes to the store.";
    const fixed = await check(who, "She go to the store.");
    expect(fixed.suggestions).toMatchObject([{ original: "go", replacement: "goes", reason: LOCAL_CORRECTION_REASON }]);
    await check(who, "She go to the store.");
    expect(server.chats()).toHaveLength(1);
    server.state.answer = "He walks home.";
    await check(who, "He walk home.");
    expect(server.chats()).toHaveLength(2);
    for (const { body, auth } of server.chats()) {
      expect(auth).toBeUndefined();
      expect(body).toMatchObject({ temperature: 0, reasoning_effort: "none", max_tokens: expect.any(Number) });
      expect(body?.max_tokens).toBeLessThan(64);
      expect(body?.messages).toEqual([
        { role: "system", content: LOCAL_PROOFREAD_INSTRUCTION },
        { role: "user", content: expect.any(String) },
      ]);
      expect(body).not.toHaveProperty("response_format");
    }
  });

  it("drops a truncated answer and keeps using the short path on the next sentence", async () => {
    const { server, who } = await connected();
    server.state.answer = "She goes to the store.";
    server.state.mode = "truncated";
    expect((await check(who, "She go to the store.")).suggestions).toEqual([]);
    server.state.mode = "ok";
    server.state.answer = "He walks home.";
    expect((await check(who, "He walk home.")).suggestions).toMatchObject([{ replacement: "walks" }]);
    expect(server.chats().every(({ body }) => !body?.response_format)).toBe(true);
  });

  it("remembers a confirmed JSON downgrade only for the selected address and model", async () => {
    const { server, who } = await connected();
    server.state.mode = "legacy-only";
    server.state.answer = JSON.stringify({ corrections: [], improvements: [], rewrites: [] });
    await check(who, "She go to the store.");
    await check(who, "He walk home.");
    expect(server.chats().map(({ body }) => Boolean(body?.response_format))).toEqual([false, true, true]);
    expect((await choose(who, "writing", local("qwen4:8b"))).status).toBe(200);
    await check(who, "They walks to school.");
    expect(server.chats().slice(-2).map(({ body }) => Boolean(body?.response_format))).toEqual([false, true]);
    const second = await localServer();
    ownServer(server.address, second.address);
    await add(who, { address: second.address });
    second.state.answer = "I like the new bike.";
    await check(who, "I likes the new bike.");
    expect(second.chats()).toHaveLength(1);
    expect(second.chats()[0]?.body).not.toHaveProperty("response_format");
  });
  it("keeps separate choices for checking text, preparing practice and checking answers", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    await add(who, { address: server.address, model: "third:1b" });
    expect((await choose(who, "writing", local("gemma4:12b"))).status).toBe(200);
    expect((await choose(who, "practice", local("qwen4:8b"))).status).toBe(200);
    expect((await settings(who)).tasks.answers?.selected).toEqual(local("qwen4:8b"));
    expect((await choose(who, "answers", local("third:1b"))).status).toBe(200);
    for (const role of ["proofread", "practice_pool", "practice_output"] as const) await call(who, role);
    expect(server.chats().map((item) => item.body?.model)).toEqual(["gemma4:12b", "qwen4:8b", "third:1b"]);

    // The same model as Practice means "follow Practice" again.
    expect((await choose(who, "answers", local("qwen4:8b"))).status).toBe(200);
    expect(readModelPreferences(who.learner.id, who.db).tasks.answers).toBeUndefined();
    expect((await choose(who, "dictation", local("gemma4:12b"))).status).toBe(400);
  });

  it("spends no money", async () => {
    const server = await localServer();
    ownServer(server.address);
    const who = person();
    await add(who, { address: server.address });
    for (let index = 0; index < 40; index += 1) await call(who, "proofread");
    server.state.mode = "missing";
    await expect(call(who, "proofread")).rejects.toBeInstanceOf(LocalModelError);
    expect(who.db.prepare("SELECT MAX(max_cost_micros) AS n FROM usage_reservations").get()?.n).toBe(0);
    const usage = await handleGetUsage(who.learner, who.options).json() as { rows: unknown[] };
    expect(usage.rows).toEqual([{ provider: "local", providerName: "Local model", costMicros: 0, requests: 41, priceUnknown: false, unpricedRequests: 0, tasks: ["writing"] }]);
  });
});

describe("when the local model does not answer", () => {
  const answer = async (error: unknown) => {
    const response = errorResponse(error);
    return { status: response.status, ...(await response.json() as { error: Record<string, unknown> }).error };
  };

  it("says that the server is off, the model is missing or not loaded", async () => {
    const { server, who } = await connected();
    server.state.mode = "missing";
    const missing = await answer(await call(who, "proofread").catch((error: unknown) => error));
    expect(missing).toMatchObject({ code: "model_unavailable", localProblem: "missing", message: expect.stringMatching(/isn't on your local server/) });
    server.state.mode = "refuses";
    expect(await answer(await call(who, "proofread").catch((error: unknown) => error))).toMatchObject({ localProblem: "not_ready" });
    await server.stop();
    const off = await answer(await call(who, "proofread").catch((error: unknown) => error));
    expect(off).toMatchObject({ code: "model_unavailable", localProblem: "offline", message: expect.stringMatching(/Start Ollama or LM Studio/) });
    expect(JSON.stringify([missing, off])).not.toContain("SECRET-DETAIL");
  });

  it("waits longer than for a cloud model, then says it is too slow", async () => {
    expect(LOCAL_MODEL_TIMEOUT_MS).toBeGreaterThan(20_000);
    const { server, who } = await connected();
    server.state.mode = "slow";
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBe(LOCAL_MODEL_TIMEOUT_MS);
      return AbortSignal.abort(new DOMException("late", "TimeoutError"));
    });
    const error = await call(who, "practice_output", 14_000).catch((caught: unknown) => caught);
    timeout.mockRestore();
    expect(await answer(error)).toMatchObject({ localProblem: "slow", message: expect.stringMatching(/smaller model/) });
  });

  it("uses the chosen fallback, also when the model is missing", async () => {
    const { server, who } = await connected();
    const cloud = `fake-key-${"z".repeat(14)}`;
    saveProviderKey(who.learner.id, "groq", cloud, {}, who.options);
    await choose(who, "writing", local("gemma4:12b"), { provider: "groq", model: "openai/gpt-oss-120b" });
    server.state.mode = "missing";
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ choices: [{ message: { content: "{}" } }] }));
    expect((await call(who, "proofread")).answeredBy.provider).toBe("groq");
    expect(new Headers(fetched.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${cloud}`);
  });

  it.each(["prose", "not-json"] as const)("says that the model answers in the wrong format (%s)", async (mode) => {
    const { server, who } = await connected();
    server.state.mode = mode;
    const error = await proofread(who.learner, { requestId: crypto.randomUUID(), text: "She go to school yesterday." },
      { db: who.db, config: getConfig(), providerAccess: providerAccessForLearner(who.learner, who.options) }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelOutputError);
    expect(await answer(error)).toMatchObject({ localProblem: "format", message: expect.stringMatching(/another local model/) });
  });

  it("reports the same reasons when a model is tried in Settings", async () => {
    const { server, who } = await connected();
    const check = async () => await (await handleCheckModel(request({ task: "writing", provider: "local", model: "gemma4:12b" }),
      who.learner, who.options)).json() as { ok: boolean; message: string };
    expect(await check()).toEqual({ ok: true, message: "Works" });
    server.state.mode = "prose";
    expect((await check()).ok).toBe(false);
    server.state.mode = "missing";
    expect((await check()).message).toMatch(/isn't on your local server/);
    await server.stop();
    expect((await check()).message).toMatch(/Start Ollama or LM Studio/);
  });
});
