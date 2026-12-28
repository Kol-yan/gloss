// The multipart form that several providers share: file and model in, { text }
// back. Each one's page stands beside its address in the catalog.
import { sendProviderRequest } from "../budget/provider-request";
import type { AppConfig } from "../config";
import { ModelNotConfiguredError, ModelOutputError } from "./errors";
import { providerKey } from "./access";
import { speechAddress } from "./catalog";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

export type FormSpeechProvider = "groq" | "openai" | "mistral";

interface OpenAiCompatibleTranscribeOptions {
  apiKey: string;
  provider: FormSpeechProvider;
  config: AppConfig;
}

export async function openAiCompatibleTranscribe(
  input: MetaTranscribeInput,
  options: OpenAiCompatibleTranscribeOptions,
): Promise<MetaTranscribeResult> {
  const { provider } = options;
  const url = speechAddress(provider, input.model);
  if (!options.apiKey || !url) throw new ModelNotConfiguredError();

  const form = new FormData();
  form.append("file", new Blob([input.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "audio.wav");
  form.append("model", input.model);
  // Mistral lists no response_format, and OpenAI answers in JSON without it.
  if (provider === "groq") form.append("response_format", "json");

  const { bodyText, latencyMs } = await sendProviderRequest(
    url,
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${providerKey(options.apiKey, provider)}`,
        Accept: "application/json",
      },
      body: form,
    },
    { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config: options.config },
  );

  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  if (typeof record.text !== "string") throw new ModelOutputError("no_transcript", null, latencyMs);
  return { text: record.text.trim(), durationMs: null, latencyMs };
}
