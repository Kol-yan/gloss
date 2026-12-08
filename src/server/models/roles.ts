// Roles keep their output contract; task selection supplies the model.
import type { ModelTier } from "./access";

export const PROOFREAD_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const DETECT_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};

export const LEARNING_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const BUILD_PRACTICE_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0.7 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_GENERATION_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0.2 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_QUALITY_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_TRANSLATION_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const WORD_MEANING_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
// Dictation cleanup uses the Writing task and retains its latency-sensitive
// model eligibility rule.
export const DICTATION_CLEANUP_ROLE = {
  tier: "fast",
  maxTokens: 2048,
  temperature: 0,
} as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
// A provider key check asks the same writing adapter for one boolean token.
// The role reserves the normal minimum output budget; its dispatch contract
// permits the check itself to cap the response at one token.
export const KEY_CHECK_TEXT_ROLE = {
  tier: "fast",
  maxTokens: 2048,
  temperature: 0,
} as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};

export const KEY_CHECK_TEXT_ROLE_NAME = "key_check_text";
export const KEY_CHECK_SPEECH_ROLE_NAME = "key_check_speech";
// A one-shot compatibility probe for a model gloss has not checked: one
// short structured answer through the normal budgeted adapter, with the full
// minimum output budget so reasoning models can answer. Never the key-check
// role, which enforces a one-token sentinel the probe does not use.
export const MODEL_CHECK_ROLE_NAME = "model_check";
export const MODEL_CHECK_SPEECH_ROLE_NAME = "model_check_speech";
export const MODEL_CHECK_ROLE = {
  tier: "fast",
  maxTokens: 2048,
  temperature: 0,
} as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};

export const EVALUATE_ATTEMPT_ROLE = {
  tier: "smart",
  maxTokens: 4096,
  reasoningEffort: "low",
  temperature: 0,
} as const satisfies { tier: ModelTier; maxTokens: number; reasoningEffort: string; temperature: number };

export const PRACTICE_OUTPUT_ROLE = {
  tier: "smart",
  maxTokens: 4096,
  reasoningEffort: "low",
  temperature: 0,
} as const satisfies { tier: ModelTier; maxTokens: number; reasoningEffort: string; temperature: number };

export type ModelTask = "dictation" | "writing" | "practice";

export const ROLE_DEFAULT_TASK: Readonly<Record<string, ModelTask>> = Object.freeze({
  proofread: "writing",
  detect: "writing",
  learning: "writing",
  build_practice: "practice",
  practice_pool: "practice",
  practice_quality: "practice",
  practice_translation: "practice",
  word_meaning: "writing",
  evaluate_attempt: "practice",
  practice_output: "practice",
  dictation_cleanup: "writing",
  [KEY_CHECK_TEXT_ROLE_NAME]: "writing",
  [KEY_CHECK_SPEECH_ROLE_NAME]: "dictation",
  [MODEL_CHECK_ROLE_NAME]: "writing",
  dictation_asr: "dictation",
  dictation_stream_asr: "dictation",
  practice_speech: "dictation",
});

export function defaultTaskForRole(role: string): ModelTask {
  return ROLE_DEFAULT_TASK[role] ?? "writing";
}
