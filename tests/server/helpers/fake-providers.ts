// Stand-ins for the text and speech providers. Each refuses what the provider's
// own page says it refuses (pages read December 26, 2026; links in catalog.ts and
// provider-answers.ts) and otherwise answers like the mock provider.
import { mockProviderFetch } from "@/server/models/mock-provider";

type Body = Record<string, unknown>;
export interface FakeCall { provider: string; url: string; method: string; body: Body }
type Refusal = Response | null;

interface FakeTextProvider {
  host: string;
  // Known models; "custom" ones stand for models gloss has never seen.
  models: Record<string, FakeModel>;
  refuse(body: Body, model: FakeModel): Refusal;
  unknownModel(): Response;
}

interface FakeModel {
  // Values the provider takes. No list: the model does not take the setting.
  efforts?: readonly string[];
  // Thinks until a 2,048-token limit is gone when no effort is sent.
  longThought?: boolean;
  temperature?: false;
  schema?: false;
}

const json = (status: number, body: unknown) => Response.json(body, { status });
const openAiError = (status: number, param: string | null, message: string, code = "invalid_request_error") =>
  json(status, { error: { message, type: "invalid_request_error", param, code } });

const OSS = ["low", "medium", "high"] as const;
const MUSE = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function refuseEffort(body: Body, model: FakeModel, status = 400): Refusal {
  if (body.reasoning_effort === undefined) return null;
  if (!model.efforts) return openAiError(status, "reasoning_effort", "reasoning_effort is not supported with this model");
  return model.efforts.includes(String(body.reasoning_effort)) ? null
    : openAiError(status, "reasoning_effort", `reasoning_effort must be one of ${model.efforts.join(", ")}`);
}

function sentSchema(body: Body): Body | null {
  const format = body.response_format as Body | undefined;
  return format?.type === "json_schema" ? (format.json_schema as { schema: Body }).schema : null;
}

function schemaKeywords(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => schemaKeywords(item, found));
  else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "properties" || key === "$defs") Object.values(item as Body).forEach((part) => schemaKeywords(part, found));
      else {
        found.add(key);
        if (key !== "enum" && key !== "required") schemaKeywords(item, found);
      }
    }
  }
  return found;
}

export const FAKE_TEXT_PROVIDERS: Readonly<Record<string, FakeTextProvider>> = {
  groq: {
    host: "api.groq.com",
    models: {
      "openai/gpt-oss-120b": { efforts: OSS }, "openai/gpt-oss-20b": { efforts: OSS },
      "qwen/qwen3.8-27b": { efforts: ["none", "default", ...OSS] },
      "custom/groq-plain": { schema: false },
    },
    refuse: (body, model) => refuseEffort(body, model) ??
      (model.schema === false && sentSchema(body)
        ? openAiError(400, "response_format", "This model does not support response format `json_schema`.") : null),
    unknownModel: () => openAiError(404, null, "The model does not exist or you do not have access to it.", "model_not_found"),
  },
  openai: {
    host: "api.openai.com",
    models: {
      "gpt-6-luna": { efforts: ["none", "low", "medium", "high", "xhigh", "max"], temperature: false },
      "gpt-4.1-mini": {},
      "custom-openai-thinker": { efforts: ["medium", "high"], temperature: false },
    },
    refuse: (body, model) => {
      if (model.efforts && body.max_tokens !== undefined) {
        return openAiError(400, "max_tokens", "Unsupported parameter: 'max_tokens' is not supported with this model. " +
          "Use 'max_completion_tokens' instead.", "unsupported_parameter");
      }
      if (model.temperature === false && body.temperature !== undefined && body.temperature !== 1) {
        return openAiError(400, "temperature", "Unsupported value: 'temperature' does not support 0 with this model.", "unsupported_value");
      }
      return refuseEffort(body, model);
    },
    unknownModel: () => openAiError(404, null, "The model does not exist or you do not have access to it.", "model_not_found"),
  },
  "gemini-compatible": {
    host: "generativelanguage.googleapis.com",
    models: {
      "gemini-3.8-flash": { efforts: OSS, longThought: true },
      "gemini-4-hydrogen": { efforts: [...OSS, "xhigh"], longThought: true },
      "custom-gemini": {},
    },
    refuse: (body, model) => {
      const refused = refuseEffort(body, model);
      return refused && json(400, [{ error: { code: 400, message: "Thinking level is not supported for this model.", status: "INVALID_ARGUMENT" } }]);
    },
    unknownModel: () => json(404, [{ error: { code: 404, message: "model not found", status: "NOT_FOUND" } }]),
  },
  cerebras: {
    host: "api.cerebras.ai",
    models: { "gpt-oss-120b": { efforts: OSS }, "custom-cerebras": {} },
    refuse: (body, model) => {
      if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
        return openAiError(400, "max_tokens", "Send only one of max_tokens and max_completion_tokens");
      }
      const keywords = schemaKeywords(sentSchema(body));
      const refused = ["minItems", "maxItems", "pattern", "format"].find((keyword) => keywords.has(keyword));
      return refused ? openAiError(400, "response_format", `Unsupported JSON schema field: ${refused}`, "wrong_api_format")
        : refuseEffort(body, model);
    },
    unknownModel: () => openAiError(404, "model", "Model does not exist or you do not have access to it.", "model_not_found"),
  },
  mistral: {
    host: "api.mistral.ai",
    models: { "mistral-small-latest": { efforts: ["none", "high"] }, "custom-mistral": {} },
    refuse: (body, model) => body.max_completion_tokens !== undefined
      ? json(422, { detail: [{ type: "extra_forbidden", loc: ["body", "max_completion_tokens"], msg: "Extra inputs are not permitted" }] })
      : refuseEffort(body, model) &&
        json(422, { detail: [{ type: "enum", loc: ["body", "reasoning_effort"], msg: "Input should be 'none' or 'high'" }] }),
    unknownModel: () => json(400, { object: "error", message: "Invalid model", type: "invalid_model", param: null, code: "1500" }),
  },
  deepseek: {
    host: "api.deepseek.com",
    models: {
      "deepseek-flash": { efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], longThought: true },
      "custom-deepseek": {},
    },
    refuse: (body, model) => {
      if (sentSchema(body)) return openAiError(400, null, "This response_format type is unavailable now");
      if (body.max_completion_tokens !== undefined) return openAiError(422, null, "unknown field max_completion_tokens");
      if (!/json/i.test(JSON.stringify(body.messages))) return openAiError(400, null, "Prompt must contain the word 'json'");
      return refuseEffort(body, model, 422);
    },
    unknownModel: () => openAiError(400, null, "Model Not Exist"),
  },
  meta: {
    host: "api.meta.ai",
    models: {
      "muse-spark-1.3": { efforts: MUSE, longThought: true }, "muse-ember-1.1": { efforts: MUSE, longThought: true },
      "muse-ember-1.0": { efforts: MUSE, longThought: true }, "custom-muse": {},
    },
    refuse: refuseEffort,
    unknownModel: () => openAiError(404, "model", "The model does not exist.", "model_not_found"),
  },
  vercel: {
    host: "ai-gateway.vercel.sh",
    models: {
      "meta/muse-ember-1.1": { efforts: MUSE, longThought: true }, "openai/gpt-oss-120b": { efforts: OSS },
      "custom/gateway-plain": { temperature: false },
    },
    refuse: (body, model) => model.temperature === false && body.temperature !== undefined
      ? openAiError(400, "temperature", "temperature is not supported with this model") : refuseEffort(body, model),
    unknownModel: () => openAiError(404, "model", "Model not found", "model_not_found"),
  },
  openrouter: {
    host: "openrouter.ai",
    models: {
      "openai/gpt-oss-120b": { efforts: OSS }, "openai/gpt-oss-20b": { efforts: OSS },
      "meta/muse-ember-1.1": { efforts: MUSE, longThought: true }, "meta/muse-spark-1.3": { efforts: MUSE, longThought: true },
      "openai/gpt-6-luna": { efforts: ["none", "low", "medium", "high", "xhigh", "max"], temperature: false },
      "custom/plain": { schema: false, temperature: false },
    },
    refuse: (body, model) => {
      const routing = body.provider as Body | undefined;
      const reasoning = body.reasoning as Body | undefined;
      const lacks = (reasoning && !model.efforts) || (model.temperature === false && body.temperature !== undefined) ||
        (model.schema === false && sentSchema(body)) ||
        (reasoning?.effort !== undefined && !model.efforts?.includes(String(reasoning.effort)));
      return routing?.require_parameters === true && lacks
        ? json(404, { error: { code: 404, message: "No endpoints found that can handle the requested parameters." } }) : null;
    },
    unknownModel: () => json(400, { error: { code: 400, message: "custom is not a valid model ID" } }),
  },
};

/** One model per text provider that gloss has never seen. Each lacks a setting
 * gloss sends by default. */
export const UNKNOWN_MODELS: Readonly<Record<string, string>> = {
  groq: "custom/groq-plain", openai: "custom-openai-thinker", "gemini-compatible": "custom-gemini", cerebras: "custom-cerebras",
  mistral: "custom-mistral", deepseek: "custom-deepseek", meta: "custom-muse", openrouter: "custom/plain", vercel: "custom/gateway-plain",
};

/** A `fetch` that plays every provider, and the requests it saw. `answer` may
 * take over a request before the provider's own rules. */
export function fakeProviders(options: { keys: ReadonlySet<string>; answer?: (call: FakeCall) => Response | null }) {
  const calls: FakeCall[] = [];
  const fetcher = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const { host, pathname } = new URL(url);
    const entry = Object.entries(FAKE_TEXT_PROVIDERS).find(([, item]) => item.host === host);
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Body : {};
    const call = { provider: entry?.[0] ?? host, url, method: init.method ?? "GET", body };
    calls.push(call);
    const special = options.answer?.(call);
    if (special) return special;
    const headers = new Headers(init.headers);
    const key = headers.get("xi-api-key") ?? headers.get("x-goog-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!options.keys.has(key)) {
      return host === "generativelanguage.googleapis.com"
        ? json(400, [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }])
        : openAiError(401, null, "Invalid API key", "invalid_api_key");
    }
    if (pathname === "/api/v1/key") return json(200, { data: { limit_remaining: 5 } });
    if (!pathname.endsWith("/chat/completions")) return mockProviderFetch(url, init);
    const provider = entry![1];
    const model = provider.models[String(body.model)];
    if (!model) return provider.unknownModel();
    const refusal = provider.refuse(body, model);
    if (refusal) return refusal;
    const limit = Number(body.max_completion_tokens ?? body.max_tokens);
    // Without a limit the answer could cost any amount: no request may do that.
    if (!Number.isInteger(limit)) throw new Error("A chat request left without an output limit");
    const effort = body.reasoning_effort ?? (body.reasoning as Body | undefined)?.effort;
    if (model.longThought && effort === undefined) {
      return json(200, { choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: null } }],
        usage: { prompt_tokens: 40, completion_tokens: limit } });
    }
    return mockProviderFetch(url, init);
  };
  return { fetcher, calls, chats: () => calls.filter((call) => call.url.endsWith("/chat/completions")) };
}
