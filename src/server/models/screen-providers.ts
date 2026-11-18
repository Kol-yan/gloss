// The providers and models the settings screen lists, as the approved picture
// shows them. Words are the screen's own. A provider here can take a key and
// be listed in Models; the address is only the one the key is tested against,
// and no adapter or request for model work lives here.
import type { AiGroup } from "@/shared/ai-settings";

export interface ScreenProvider {
  id: string;
  name: string;
  group: AiGroup;
  // Shown on the page itself; every other row sits behind "More".
  visible: boolean;
  recommended: boolean;
  phrase: string;
  tooltip: string;
  keyPage: string;
  // Fixed address and the path of the call that tests a key.
  address: string;
  testPath: string;
}

export interface ScreenModel {
  provider: string;
  model: string;
  name: string;
  task: "dictation" | "writing" | "practice";
  recommended: boolean;
  phrase: string;
  preview: boolean;
  mode: "Live" | "After you stop" | null;
}

const row = (value: ScreenProvider): ScreenProvider => value;

export const SCREEN_PROVIDERS: readonly ScreenProvider[] = [
  row({ id: "soniox", name: "Soniox", group: "Dictation", visible: true, recommended: true, phrase: "Fast and cheap",
    tooltip: "Live text while you speak. Russian included.", keyPage: "console.soniox.com",
    address: "https://api.soniox.com/v1", testPath: "/models" }),
  row({ id: "vercel", name: "Vercel AI Gateway", group: "Dictation", visible: true, recommended: false,
    phrase: "Microsoft MAI, live", tooltip: "Vercel asks for a card, even for its monthly free credit.",
    keyPage: "vercel.com", address: "https://ai-gateway.vercel.sh/v1", testPath: "/credits" }),
  row({ id: "groq", name: "Groq", group: "Dictation", visible: true, recommended: false,
    phrase: "Whisper, after you stop", tooltip: "Whisper models that transcribe once you stop speaking.",
    keyPage: "console.groq.com/keys", address: "https://api.groq.com/openai/v1", testPath: "/models" }),
  row({ id: "meta", name: "Meta", group: "Dictation", visible: false, recommended: false,
    phrase: "Live speech to text", tooltip: "Meta's usage policy prohibits use in Russia and Belarus.",
    keyPage: "dev.meta.ai", address: "https://api.meta.ai/v1", testPath: "/models" }),
  row({ id: "groq", name: "Groq", group: "Text", visible: true, recommended: true, phrase: "Fast and cheap",
    tooltip: "Free plan without a card. Daily limits apply.", keyPage: "console.groq.com/keys",
    address: "https://api.groq.com/openai/v1", testPath: "/models" }),
  row({ id: "openrouter", name: "OpenRouter", group: "Text", visible: true, recommended: false,
    phrase: "Many models, one key",
    tooltip: "One key reaches many models. The price depends on which provider serves each request.",
    keyPage: "openrouter.ai/settings/keys", address: "https://openrouter.ai/api/v1", testPath: "/models" }),
  row({ id: "openai", name: "OpenAI", group: "Text", visible: false, recommended: false, phrase: "GPT models",
    tooltip: "OpenAI's own models. Your key is sent only to OpenAI.", keyPage: "platform.openai.com/api-keys",
    address: "https://api.openai.com/v1", testPath: "/models" }),
  row({ id: "gemini-compatible", name: "Google Gemini", group: "Text", visible: false, recommended: false,
    phrase: "Gemini models", tooltip: "Google Gemini through its OpenAI-compatible address.",
    keyPage: "aistudio.google.com/apikey", address: "https://generativelanguage.googleapis.com/v1beta/openai",
    testPath: "/models" }),
  row({ id: "cerebras", name: "Cerebras", group: "Text", visible: false, recommended: false,
    phrase: "Very fast GPT-OSS", tooltip: "Very fast inference of open models. Your key is sent only to Cerebras.",
    keyPage: "cloud.cerebras.ai", address: "https://api.cerebras.ai/v1", testPath: "/models" }),
  row({ id: "mistral", name: "Mistral AI", group: "Text", visible: false, recommended: false,
    phrase: "Mistral models", tooltip: "Mistral's own models. Your key is sent only to Mistral.",
    keyPage: "console.mistral.ai/api-keys", address: "https://api.mistral.ai/v1", testPath: "/models" }),
  row({ id: "deepseek", name: "DeepSeek", group: "Text", visible: false, recommended: false,
    phrase: "DeepSeek models", tooltip: "DeepSeek's own models. Your key is sent only to DeepSeek.",
    keyPage: "platform.deepseek.com/api_keys", address: "https://api.deepseek.com/v1", testPath: "/models" }),
  row({ id: "meta", name: "Meta", group: "Text", visible: false, recommended: false, phrase: "Muse models",
    tooltip: "Meta's usage policy prohibits use in Russia and Belarus.", keyPage: "dev.meta.ai",
    address: "https://api.meta.ai/v1", testPath: "/models" }),
];

// Models the picture lists that the engine catalog does not carry yet. They
// can be chosen once their provider has a key; the catalog's own models are
// merged in by screen.ts. Every ID is the one its provider documents today:
// Vercel AI Gateway lists microsoft/mai-transcribe-2 and its streaming form,
// and DeepSeek retired deepseek-chat in favor of deepseek-flash.
const model = (
  provider: string, id: string, name: string, task: ScreenModel["task"],
  extra: Partial<Pick<ScreenModel, "recommended" | "phrase" | "preview" | "mode">> = {},
): ScreenModel => ({
  provider, model: id, name, task, recommended: false, phrase: "", preview: false,
  mode: task === "dictation" ? "After you stop" : null, ...extra,
});

export const SCREEN_MODELS: readonly ScreenModel[] = [
  model("soniox", "stt-rt-v6", "Soniox Real-time", "dictation", { recommended: true, phrase: "Fast and cheap", mode: "Live" }),
  model("soniox", "stt-async-v6", "Soniox Async", "dictation"),
  model("vercel", "microsoft/mai-transcribe-2-streaming", "MAI-Transcribe 2 Streaming", "dictation", { mode: "Live" }),
  model("vercel", "microsoft/mai-transcribe-2", "MAI-Transcribe 2", "dictation"),
  model("groq", "whisper-large-v3-turbo", "Whisper Large v3 Turbo", "dictation"),
  model("groq", "whisper-large-v3", "Whisper Large v3", "dictation"),
  model("groq", "qwen3.8-27b", "Qwen 3.8 27B", "writing", { preview: true }),
  model("groq", "qwen3.8-27b", "Qwen 3.8 27B", "practice", { preview: true }),
  model("openai", "gpt-4.1-mini", "GPT-4.1 mini", "writing"),
  model("openai", "gpt-4.1-mini", "GPT-4.1 mini", "practice"),
  model("cerebras", "gpt-oss-120b", "GPT-OSS 120B", "writing"),
  model("cerebras", "gpt-oss-120b", "GPT-OSS 120B", "practice"),
  model("mistral", "mistral-small-latest", "Mistral Small", "writing"),
  model("mistral", "mistral-small-latest", "Mistral Small", "practice"),
  model("deepseek", "deepseek-flash", "DeepSeek Flash", "writing"),
  model("deepseek", "deepseek-flash", "DeepSeek Flash", "practice"),
];

export function screenProviderAddress(provider: string): string | undefined {
  return SCREEN_PROVIDERS.find((item) => item.id === provider)?.address;
}

export function screenProviderTestPath(provider: string): string {
  return SCREEN_PROVIDERS.find((item) => item.id === provider)?.testPath ?? "/models";
}

export function isScreenProvider(provider: string): boolean {
  return SCREEN_PROVIDERS.some((item) => item.id === provider);
}
