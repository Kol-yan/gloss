// Builds one chat request from the provider's facts in the catalog, and says
// what to leave out when a provider refuses a setting. No network code here:
// the adapter sends the request and the budget transport checks it.
import { isPresetModel } from "@/shared/ai-settings";
import {
  getModelDescriptor, getProviderDescriptor, reasoningEffortFor,
  type ChatLimitField, type ProviderChatFacts, type ProviderId, type ReasoningEffort,
} from "./catalog";

export interface ChatRequestInput {
  readonly model: string;
  readonly messages: readonly { role: "system" | "user" | "assistant"; content: string }[];
  readonly jsonSchema: { name: string; schema: Record<string, unknown> };
  readonly maxTokens: number;
  readonly temperature?: number;
  readonly reasoningEffort?: ReasoningEffort;
}

// A setting a model may refuse. "schema" means a strict schema; without it the
// schema travels in the instructions. "limit_name" swaps the name of the output
// limit: the limit itself is always sent.
export const CHAT_SETTINGS = ["effort", "temperature", "schema", "limit_name"] as const;
export type ChatSetting = (typeof CHAT_SETTINGS)[number];

const OTHER_LIMIT_FIELD: Readonly<Record<ChatLimitField, ChatLimitField>> = {
  max_tokens: "max_completion_tokens",
  max_completion_tokens: "max_tokens",
};

// A model at the person's own address speaks the common OpenAI dialect.
const OWN_ADDRESS_FACTS: Pick<ProviderChatFacts, "limitField" | "structured" | "schemaModels" | "refusedSchemaKeywords" | "temperature"> =
  Object.freeze({ limitField: "max_tokens", structured: "schema", temperature: "all" });

function chatFacts(provider: ProviderId) {
  return getProviderDescriptor(provider)?.chat ?? OWN_ADDRESS_FACTS;
}

/** The provider's part of a chat request: everything but routing and privacy. */
export function buildChatRequest(
  provider: ProviderId, input: ChatRequestInput, without: ReadonlySet<ChatSetting> = new Set(),
): Record<string, unknown> {
  const facts = chatFacts(provider);
  const known = getModelDescriptor(provider, input.model);
  const strict = !without.has("schema") &&
    (facts.structured === "schema" || Boolean(facts.schemaModels?.includes(input.model)));
  const effort = without.has("effort") ? undefined
    : reasoningEffortFor(provider, input.model, input.maxTokens, input.reasoningEffort);
  const temperature = without.has("temperature") || known?.noTemperature ||
    (facts.temperature === "listed" && !known && !isPresetModel(input.model)) ? undefined : input.temperature;
  const limitField = without.has("limit_name") ? OTHER_LIMIT_FIELD[facts.limitField] : facts.limitField;
  return {
    model: input.model,
    messages: strict ? input.messages : [...input.messages,
      { role: "system", content: schemaInstruction(input.jsonSchema) }],
    [limitField]: input.maxTokens,
    ...effortFields(provider, effort, without.has("effort")),
    ...(temperature === undefined ? {} : { temperature }),
    response_format: strict ? {
      type: "json_schema",
      json_schema: { name: input.jsonSchema.name, strict: true, schema: outboundSchema(provider, input.jsonSchema.schema) },
    } : { type: "json_object" },
  };
}

function effortFields(provider: ProviderId, effort: ReasoningEffort | undefined, refused: boolean): Record<string, unknown> {
  if (getProviderDescriptor(provider)?.protocol === "openrouter-compatible") {
    // Without an effort the upstream picks its own: medium for gpt-oss, max
    // for Muse Ember, which can spend the whole output budget on reasoning.
    return refused ? {} : { reasoning: effort === undefined ? { enabled: true } : { effort } };
  }
  return effort === undefined ? {} : { reasoning_effort: effort };
}

/** Tells a model without strict schemas what to return. The calling service
 * still checks the returned object. */
export function schemaInstruction(jsonSchema: { name: string; schema: Record<string, unknown> }): string {
  return `Return a valid JSON object matching this JSON Schema (${jsonSchema.name}): ${JSON.stringify(jsonSchema.schema)}`;
}

/** The schema without the keywords this provider refuses. */
export function outboundSchema(provider: ProviderId, schema: Record<string, unknown>): Record<string, unknown> {
  const refused = chatFacts(provider).refusedSchemaKeywords;
  return refused?.length ? withoutKeywords(schema, new Set(refused)) as Record<string, unknown> : schema;
}

function withoutKeywords(value: unknown, refused: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutKeywords(item, refused));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !refused.has(key)).map(([key, item]) => {
    // Under these, the keys are names chosen by gloss, not keywords.
    if ((key === "properties" || key === "$defs") && isRecord(item)) {
      return [key, Object.fromEntries(Object.entries(item).map(([name, part]) => [name, withoutKeywords(part, refused)]))];
    }
    return [key, key === "enum" || key === "const" || key === "required" ? item : withoutKeywords(item, refused)];
  }));
}

// What each setting is called in a refusal.
const SETTING_NAMES: Readonly<Record<ChatSetting, RegExp>> = {
  effort: /reasoning|\beffort\b|\bthinking\b/i,
  temperature: /\btemperature\b/i,
  schema: /response_format|json_schema|structured[ _]outputs?|\bschema\b/i,
  limit_name: /\bmax_(?:completion_)?tokens\b/i,
};

/** What to leave out of the next repeat after a refusal, or null when a repeat
 * would not help. A catalogued model is repeated only without a setting that the
 * provider named: an unclear refusal says nothing against a request gloss knows. */
export function settingsToDrop(
  provider: ProviderId, model: string, status: number, errorText: string, without: ReadonlySet<ChatSetting>,
): ReadonlySet<ChatSetting> | null {
  // OpenRouter answers 404, and in its newer words 503, when no service takes
  // every field of the request. Any other 503 is a service that is down.
  const routed = getProviderDescriptor(provider)?.protocol === "openrouter-compatible";
  const noRoute = routed && (status === 404 || status === 503 && /routing requirements|requested parameters/i.test(errorText));
  if (status !== 400 && status !== 422 && !noRoute) return null;
  // The person's privacy switch is never the thing to leave out.
  if (noRoute && namesDataPolicy(errorText)) return null;
  const text = refusalText(errorText);
  // A preset is the person's own set of rules: only a named setting is left out.
  const known = Boolean(getModelDescriptor(provider, model)) || isPresetModel(model);
  const named = CHAT_SETTINGS.filter((setting) => !without.has(setting) && SETTING_NAMES[setting].test(text));
  if (named.length) return new Set([...without, ...named]);
  if (known || namesAnotherReason(text)) return null;
  // The person's own server: most know everything but the effort, and strict
  // answers are worth keeping, so the effort goes first and alone.
  if (provider === "custom" && !without.has("effort")) return new Set([...without, "effort"]);
  const rest = (["effort", "temperature", "schema"] as const).filter((setting) => !without.has(setting));
  return rest.length ? new Set([...without, ...rest]) : null;
}

/** OpenRouter answers 404 both when no service fits the data policy and when it
 * does not know the model. Its words are not documented, so an answer without
 * this sign gets wording that is true for both. */
export function namesDataPolicy(errorText: string): boolean {
  return /data policy|zero data retention|\bzdr\b/i.test(errorText);
}

// A wrong key, a missing model or an empty balance is not about a setting.
function namesAnotherReason(text: string): boolean {
  return /api[ _]key|model_not_found|invalid_model|not a valid model|blocked_api_access|billing|credit/i.test(text);
}

// Only the parts of an error body that describe the refusal: a provider may
// also repeat the request, and the person's own words must decide nothing.
function refusalText(errorText: string): string {
  let body: unknown;
  try { body = JSON.parse(errorText); } catch { return errorText.slice(0, 400); }
  const parts: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string") parts.push(value.slice(0, 400)); };
  const read = (value: unknown) => {
    add(value);
    if (!isRecord(value)) return;
    for (const key of ["message", "msg", "param", "code", "type", "status", "detail"]) add(value[key]);
    if (Array.isArray(value.loc)) value.loc.forEach(add);
  };
  for (const item of Array.isArray(body) ? body : [body]) {
    read(item);
    if (!isRecord(item)) continue;
    read(item.error);
    for (const list of [item.detail, item.message]) {
      if (Array.isArray(list)) list.forEach(read);
      else if (isRecord(list)) {
        read(list);
        if (Array.isArray(list.detail)) list.detail.forEach(read);
      }
    }
  }
  return parts.join("\n");
}

// What each model has refused, so the next request is right at once. Only names
// of settings are kept, only until gloss stops, and only after the repeat worked.
const MAX_REMEMBERED_MODELS = 256;
const refusedSettings = new Map<string, ReadonlySet<ChatSetting>>();

const modelKey = (provider: string, baseUrl: string, model: string) => `${provider}\u0000${baseUrl}\u0000${model}`;

export function knownRefusals(provider: string, baseUrl: string, model: string): ReadonlySet<ChatSetting> {
  return refusedSettings.get(modelKey(provider, baseUrl, model)) ?? new Set();
}

export function rememberRefusals(provider: string, baseUrl: string, model: string, settings: ReadonlySet<ChatSetting>): void {
  const key = modelKey(provider, baseUrl, model);
  if (!refusedSettings.has(key) && refusedSettings.size >= MAX_REMEMBERED_MODELS) {
    const oldest = refusedSettings.keys().next().value;
    if (oldest !== undefined) refusedSettings.delete(oldest);
  }
  refusedSettings.set(key, new Set(settings));
}

export function forgetRefusals(): void {
  refusedSettings.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
