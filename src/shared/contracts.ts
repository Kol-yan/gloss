// Request and response contracts shared by the browser and the server.
// Every API handler validates its input with these schemas, and the client
// parses responses with them, so a mismatch fails loudly instead of silently.
import { LOCAL_PROBLEMS } from "./local-model-copy";
import { z } from "zod";
import { MAX_IPA_LENGTH } from "@/lib/pronunciation";
import { CHECK_LANGUAGES } from "@/shared/writing/check-languages";
import { MAX_DICTIONARY_WORD_LENGTH, MAX_DICTIONARY_WORDS } from "@/shared/writing/dictionary";

export const MAX_TEXT_LENGTH = 6000;
export const MAX_CHECK_SENTENCES = 8;
// A memory-only lookup sends only sentences and never reaches the model, so
// one request can carry a larger ready batch than a model-checked request.
export const MAX_MEMORY_ONLY_SENTENCES = 256;

// "error" must be fixed, "style" is optional polish, "expression" is a
// personal vocabulary suggestion. A correct sentence never gets an "error".
export const SuggestionCategory = z.enum(["error", "style", "expression"]);
export type SuggestionCategory = z.infer<typeof SuggestionCategory>;

// "local" suggestions come from the in-browser rule checker and never leave
// the device; "ai" suggestions come from a cloud model call.
export const SuggestionSource = z.enum(["local", "ai"]);
export type SuggestionSource = z.infer<typeof SuggestionSource>;
const DecisionKey = z.string().regex(/^[a-f0-9]{64}$/);

export const Suggestion = z.object({
  id: z.string(),
  source: SuggestionSource,
  // A word the learner is learning, offered in place of their own words.
  origin: z.literal("learning").optional(),
  decisionKey: DecisionKey.optional(),
  category: SuggestionCategory,
  // UTF-16 indices into the normalized text the suggestion was computed for.
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  original: z.string(),
  replacement: z.string(),
  // Ordered local spelling alternatives; the first is the default replacement.
  candidates: z.array(z.string()).max(3).optional(),
  reason: z.string(),
  // True when the edit touches numbers, names or negation. Such edits are
  // shown with a warning and are never applied in bulk.
  meaningChange: z.boolean(),
  // One-line meaning of the suggested wording. Set for "expression"
  // suggestions, which can become practice; null for everything else.
  meaning: z.string().nullable(),
  // American English IPA for a single lexical word; null for phrases or unknown.
  ipa: z.string().max(MAX_IPA_LENGTH).nullable().optional(),
  // For a word the learner is learning (`origin` "learning"): the word itself,
  // normalized, and its place in the order words are offered, 0 first.
  word: z.object({ text: z.string().max(120), rank: z.number().int().nonnegative() }).optional(),
  // Set by the shared check core, never by the server: the suggestion waits in
  // the list and gets no line in the text.
  quiet: z.boolean().optional(),
});
export type Suggestion = z.infer<typeof Suggestion>;

const TextEpoch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ProofreadDetailsRequest = z.object({
  original: z.string().trim().min(1).max(660),
  corrected: z.string().trim().min(1).max(660),
  knownEpoch: TextEpoch.optional(),
}).strict();
export type ProofreadDetailsRequest = z.infer<typeof ProofreadDetailsRequest>;

export const ProofreadDetailsResponse = z.object({
  reason: z.string().min(1).max(250).optional(),
  rewrite: z.object({ text: z.string().min(1).max(660), reason: z.string().min(1).max(250) }).optional(),
}).strict();
export type ProofreadDetailsResponse = z.infer<typeof ProofreadDetailsResponse>;

export const CheckMemoryState = z.object({
  textEpoch: TextEpoch,
  decisionsRevision: TextEpoch,
  settingsRevision: z.string(),
});
export type CheckMemoryState = z.infer<typeof CheckMemoryState>;

// Languages to check: one setting for the website, the extension and the Mac
// app. English is always on. `settingsRevision` carries the added codes too
// (see src/shared/writing/check-languages.ts).
const CheckLanguageCode = z.enum(CHECK_LANGUAGES.map(({ code }) => code));
export const CheckLanguagesRequest = z.object({
  languages: z.array(CheckLanguageCode).max(CHECK_LANGUAGES.length),
}).strict();
export const CheckLanguagesResponse = CheckMemoryState.extend({
  languages: z.array(CheckLanguageCode),
  // What a person can choose from; the extension has no list of its own.
  available: z.array(z.object({ code: CheckLanguageCode, label: z.string() })),
});
export type CheckLanguagesResponse = z.infer<typeof CheckLanguagesResponse>;

// Whether text with a key or a card number stays out of AI. Clients learn it
// from `settingsRevision` (see src/shared/writing/secrets.ts).
export const PrivateTextRequest = z.object({ keepSecrets: z.boolean() }).strict();
export const PrivateTextResponse = PrivateTextRequest;
export type PrivateTextResponse = z.infer<typeof PrivateTextResponse>;

// The look chosen in gloss for Mac; "system" follows the computer.
export const Appearance = z.enum(["system", "light", "dark"]);
export type Appearance = z.infer<typeof Appearance>;
export const AppearanceBody = z.object({ appearance: Appearance });

// The learner's own dictionary, kept by the Mac app's engine. A change names
// words to add and to remove; the answer is always the whole list. `id` tells
// a client when it meets another list, which it then joins with its own.
const DictionaryWord = z.string().min(1).max(MAX_DICTIONARY_WORD_LENGTH);
export const DictionaryRequest = z.object({
  add: z.array(DictionaryWord).max(MAX_DICTIONARY_WORDS).optional(),
  remove: z.array(DictionaryWord).max(MAX_DICTIONARY_WORDS).optional(),
}).strict();
export type DictionaryRequest = z.infer<typeof DictionaryRequest>;
export const DictionaryResponse = z.object({ id: z.string(), words: z.array(z.string()) });
export type DictionaryResponse = z.infer<typeof DictionaryResponse>;

export const CheckMemoryDismissed = CheckMemoryState.pick({ textEpoch: true, decisionsRevision: true }).extend({
  keys: z.array(DecisionKey),
});
export type CheckMemoryDismissed = z.infer<typeof CheckMemoryDismissed>;

export const CheckMemoryDismissRequest = z.object({ knownEpoch: TextEpoch, decisionKey: DecisionKey }).strict();
export const CheckMemoryAppliedRequest = z.object({
  knownEpoch: TextEpoch,
  settingsRevision: z.string().max(64).optional(),
  before: z.string().min(1).max(MAX_TEXT_LENGTH),
  edits: z.array(z.object({
    start: z.number().int().min(0).max(MAX_TEXT_LENGTH),
    end: z.number().int().min(0).max(MAX_TEXT_LENGTH),
    replacement: z.string().max(MAX_TEXT_LENGTH),
  }).strict()).min(1).max(64),
}).strict();
export type CheckMemoryAppliedRequest = z.infer<typeof CheckMemoryAppliedRequest>;

const ProofreadRequestFields = {
  // Client-generated idempotency key: a retried request with the same id
  // returns the stored result instead of calling the model again.
  requestId: z.uuid(),
  knownEpoch: TextEpoch.optional(),
  fresh: z.boolean().optional(),
  // The desktop can supply the exact changed sentences it selected. This
  // keeps server sentence numbering aligned with the desktop sentence cache.
  sentences: z.array(z.string().min(1).max(MAX_TEXT_LENGTH).refine((sentence) => sentence.trim() === sentence))
    .min(1).max(MAX_MEMORY_ONLY_SENTENCES).optional(),
  text: z.string().min(1).max(MAX_TEXT_LENGTH).optional(),
};
const ProofreadRequestBase = z.object({ ...ProofreadRequestFields, memoryOnly: z.boolean().optional() });
const LearningRequestBase = z.object(ProofreadRequestFields).strict();

function normalRequestProblems(request: {
  text?: string;
  sentences?: string[];
}): { path: "text" | "sentences"; message: string }[] {
  if (request.text === undefined) return [{ path: "text", message: "Text is required." }];
  if (!request.sentences) return [];
  if (request.sentences.length > MAX_CHECK_SENTENCES) {
    return [{ path: "sentences", message: `At most ${MAX_CHECK_SENTENCES} sentences can be sent to the model.` }];
  }
  if (request.text !== request.sentences.join(" ")) {
    return [{ path: "sentences", message: "Sentences must match the request text." }];
  }
  return [];
}

// Memory-only lookups may omit text: the sentences are the whole request and
// their joined text is derived here. Older servers require text and reject
// them safely. A normal request keeps its text and explicit sentence limit.
export const ProofreadRequest = ProofreadRequestBase.superRefine((request, context) => {
  if (request.memoryOnly) {
    if (request.fresh) {
      context.addIssue({ code: "custom", path: ["fresh"], message: "fresh cannot be combined with memoryOnly." });
    }
    if (!request.sentences) {
      context.addIssue({ code: "custom", path: ["sentences"], message: "Sentences are required for a memory-only lookup." });
      return;
    }
    const joined = request.sentences.join(" ");
    if (joined.length > MAX_TEXT_LENGTH) {
      context.addIssue({ code: "custom", path: ["sentences"], message: "Memory-only sentences exceed the text limit." });
    }
    if (request.text !== undefined && request.text !== joined) {
      context.addIssue({ code: "custom", path: ["sentences"], message: "Sentences must match the request text." });
    }
    return;
  }
  for (const issue of normalRequestProblems(request)) {
    context.addIssue({ code: "custom", path: [issue.path], message: issue.message });
  }
}).transform((request) => ({ ...request, text: request.text ?? request.sentences?.join(" ") ?? "" }));
export type ProofreadRequest = z.infer<typeof ProofreadRequest>;
// Learning has no memory-only lookup.
export const LearningRequest = LearningRequestBase.superRefine((request, context) => {
  for (const issue of normalRequestProblems(request)) {
    context.addIssue({ code: "custom", path: [issue.path], message: issue.message });
  }
}).transform((request) => ({ ...request, text: request.text ?? request.sentences?.join(" ") ?? "" }));
export type LearningRequest = z.infer<typeof LearningRequest>;

const TextRange = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
}).strict().refine((range) => range.end > range.start);

// `detect` pays for suggestions from My words and for tests of a key or a
// model; `practice` for preparing practice (exercises, their checks,
// translations and word meanings).
export const UsageKind = z.enum(["proofread", "detect", "evaluate", "practice", "asrSeconds"]);
export type UsageKind = z.infer<typeof UsageKind>;

export const QuotaState = z.object({
  used: z.number().nonnegative(),
  limit: z.number().nonnegative(),
  unlimited: z.boolean().optional(),
});
export type QuotaState = z.infer<typeof QuotaState>;
// gloss counts no quota. Apps and extensions installed earlier still read one.
export const NO_QUOTA: QuotaState = { used: 0, limit: Number.MAX_SAFE_INTEGER, unlimited: true };

export const ProofreadResponse = z.object({
  checkRunId: z.string(),
  textHash: z.string(),
  suggestions: z.array(Suggestion),
  // Zero-based positions, in request sentence order, of sentences a
  // memory-only lookup could not answer from memory. Present on every
  // memory-only answer and absent otherwise.
  unknown: z.array(z.number().int().nonnegative()).optional(),
  // Positions of sentences a memory-only lookup answered from before the last
  // change of the check. They are shown, and may join a later request once.
  outdated: z.array(z.number().int().nonnegative()).optional(),
  sentenceMemory: z.array(z.object({
    index: z.number().int().nonnegative(),
    source: z.enum(["fact", "derived"]),
  })).optional(),
  // A sentence stayed out of AI because it has a key or a card number.
  heldBack: z.boolean().optional(),
  ...CheckMemoryState.partial().shape,
  // Always NO_QUOTA.
  quota: QuotaState,
});
export type ProofreadResponse = z.infer<typeof ProofreadResponse>;

export const SuggestionDecision = z.enum(["accepted", "rejected", "stale"]);
export type SuggestionDecision = z.infer<typeof SuggestionDecision>;

export const SuggestionDecisionRequest = z.object({
  decision: SuggestionDecision,
  // Hash of the text the learner saw when deciding; lets the server ignore
  // decisions about a text version it never checked.
  textHash: z.string(),
});
export type SuggestionDecisionRequest = z.infer<typeof SuggestionDecisionRequest>;

export const SuggestionDecisionResponse = z.object({
  id: z.string(),
  status: SuggestionDecision,
});
export type SuggestionDecisionResponse = z.infer<typeof SuggestionDecisionResponse>;

export const MeResponse = z.object({
  learner: z.object({
    id: z.string(),
    displayName: z.string(),
    translationLanguage: z.string().nullable().optional(),
  }),
  accessMode: z.enum(["hosted", "byok"]),
  // Where the key that pays for cloud checks lives. "hosted": the operator
  // pays. "server": the learner's keys are saved on the server (always so for
  // the Mac app's engine), so the website never asks for one. "browser": the
  // learner still brings a key in this browser.
  keySource: z.enum(["browser", "server", "hosted"]),
  textEpoch: TextEpoch.optional(),
  decisionsRevision: TextEpoch.optional(),
  settingsRevision: z.string().optional(),
  // False when the kill switch is off, the hosted budget is spent or its
  // fast-tier key is unavailable. Local checking keeps working either way.
  aiEnabled: z.boolean(),
  // True only for the embedded local (Mac app) engine: provider keys are owned
  // by the app and synced to the server, so the browser must never ask for one.
  localDesktop: z.boolean().optional(),
  // True only after a writing check recorded by the browser extension for
  // this learner. Absent/false means "no such check recorded", never
  // "the extension is not installed": only a positive record is a signal.
  extensionUsed: z.boolean().optional(),
  // Server-owned provider readiness for this learner. Hosted mirrors aiEnabled;
  // BYOK requires the kill switch on and a usable provider key: a saved one, or
  // for keySource "browser" the one this very request brought. The website adds
  // what it knows about its own key (src/features/api/access-store.ts).
  aiReady: z.boolean().optional(),
  // Per-task model readiness (separate from the aggregate aiReady flag):
  // a Groq key can make Practice ready while writing has no usable model,
  // and vice versa. `reason` names the one recovery step for that task.
  aiTasks: z.object({
    writing: z.object({ ready: z.boolean(), provider: z.string().nullable(), model: z.string().nullable(), reason: z.enum(["missing_key", "model_not_selected", "ai_disabled"]).nullable() }),
    practice: z.object({ ready: z.boolean(), provider: z.string().nullable(), model: z.string().nullable(), reason: z.enum(["missing_key", "model_not_selected", "ai_disabled"]).nullable() }),
  }).optional(),
  // Partial: a server one release older or newer may count other kinds.
  quotas: z.partialRecord(UsageKind, QuotaState),
  checkQuota: QuotaState.optional(),
});
export type MeResponse = z.infer<typeof MeResponse>;

// What OpenRouter said about a key just entered on the website. A key it
// refuses is not accepted at all. "unverified": it could not be asked, so the
// key is used as it is. "no_credit": the key works, its spending limit is used up.
export const KeyCheck = z.enum(["valid", "no_credit", "unverified"]);
export type KeyCheck = z.infer<typeof KeyCheck>;

// POST /api/access/byok. The key arrives in a header, is checked with one free
// request and is neither stored nor logged.
export const ByokAccessResponse = MeResponse.extend({ keyCheck: KeyCheck.optional() });
export type ByokAccessResponse = z.infer<typeof ByokAccessResponse>;

export const ForgetTextsResponse = z.object({
  operationId: z.number().int().positive(),
  epoch: TextEpoch,
  status: z.enum(["pending", "done"]),
});
export type ForgetTextsResponse = z.infer<typeof ForgetTextsResponse>;

// ---------------------------------------------------------------------------
// Practice
//
// An accepted suggestion is help, not knowledge. Practice asks the learner to
// produce the expression in a new situation, first with the expression shown,
// later with it hidden so they have to recall it themselves.

export const Familiarity = z.enum(["new", "known_unused", "used"]);
export type Familiarity = z.infer<typeof Familiarity>;

export const PracticeKind = z.enum(["written", "voice"]);
export type PracticeKind = z.infer<typeof PracticeKind>;

// "shown": the expression is part of the task. "hidden": only the situation
// is given and the learner has to recall the expression.
export const CueLevel = z.enum(["shown", "hidden"]);
export type CueLevel = z.infer<typeof CueLevel>;

// "unavailable" means the answer could not be checked (model or network
// failure). It is never counted against the learner.
export const Verdict = z.enum(["used_well", "almost", "not_yet", "unavailable"]);
export type Verdict = z.infer<typeof Verdict>;

export const Expression = z.object({
  id: z.string(),
  text: z.string(),
  meaning: z.string(),
  ipa: z.string().max(MAX_IPA_LENGTH).nullable().optional(),
  familiarity: Familiarity,
});
export type Expression = z.infer<typeof Expression>;

// POST /api/expressions — turn an accepted "expression" suggestion into
// something to practise. Idempotent per suggestion.
export const CreateExpressionRequest = z.object({
  suggestionId: z.string(),
  familiarity: Familiarity,
});
export type CreateExpressionRequest = z.infer<typeof CreateExpressionRequest>;

export const CreateExpressionResponse = z.object({ expression: Expression });
export type CreateExpressionResponse = z.infer<typeof CreateExpressionResponse>;

// POST /api/speech/transcribe — multipart form with fields `attemptId` and
// `audio` (RIFF/WAVE, mono, 16-bit PCM, 16 or 24 kHz, at most 60 seconds).
// Empty text means nothing was heard.
export const TranscribeResponse = z.object({
  attemptId: z.string(),
  text: z.string(),
  durationSeconds: z.number().nonnegative(),
});
export type TranscribeResponse = z.infer<typeof TranscribeResponse>;

// POST /api/speech/dictate — multipart form with field `audio` (same format
// as above). `text` is ready to insert where the learner writes. When editing
// is unavailable, `cleaned` is false and `text` equals `rawText`. `unedited`
// is set only when editing is switched on, so the person can be told.
export const DictationWordUse = z.object({
  word: z.string().min(1).max(120),
  useCount: z.number().int().nonnegative(),
});
export type DictationWordUse = z.infer<typeof DictationWordUse>;

export const DictationResponse = z.object({
  text: z.string(),
  rawText: z.string(),
  cleaned: z.boolean(),
  unedited: z.boolean().optional(),
  durationSeconds: z.number().nonnegative(),
  countedWords: z.array(DictationWordUse).default([]),
});
export type DictationResponse = z.infer<typeof DictationResponse>;

export const DictationEditingLevel = z.enum(["clean", "grammar", "rephrase", "custom"]);
export type DictationEditingLevel = z.infer<typeof DictationEditingLevel>;
export type FixedDictationEditingLevel = Exclude<DictationEditingLevel, "custom">;
const DictationEditingFields = z.object({
  enabled: z.boolean(),
  model: z.object({
    provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    model: z.string().regex(/^[A-Za-z0-9@._:/-]{1,160}$/),
  }).strict().nullable(),
  level: DictationEditingLevel,
  keepHistory: z.boolean(),
}).strict();
export const DictationEditingRequest = DictationEditingFields.extend({
  prompt: z.object({ id: DictationEditingLevel, text: z.string().max(2000).trim() }).strict(),
}).partial();
export type DictationEditingRequest = z.infer<typeof DictationEditingRequest>;
export const DictationEditingSettings = DictationEditingFields.strip().extend({
  level: DictationEditingLevel.default("clean"),
  keepHistory: z.boolean().default(true),
});
export type DictationEditingSettings = z.infer<typeof DictationEditingSettings>;
export interface DictationEditingMode {
  id: DictationEditingLevel;
  text: string;
  changed: boolean;
  defaultText: string | null;
}
export type DictationEditingResponse = DictationEditingSettings & {
  modes: DictationEditingMode[];
  modelCheck?: {
    choice: NonNullable<DictationEditingSettings["model"]>;
    result: { ok: boolean; message: string };
  };
};

export const SpeechStreamAudioEncoding = z.enum(["PCM_16KHZ", "PCM_24KHZ"]);
export type SpeechStreamAudioEncoding = z.infer<typeof SpeechStreamAudioEncoding>;

const SpeechStreamDuration = z.union([z.literal(300), z.literal(900), z.literal(1800)]);

export const SpeechStreamStartRequest = z.object({
  recordingId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  audioEncoding: SpeechStreamAudioEncoding,
  maxDurationSeconds: SpeechStreamDuration,
  speechRoute: z.literal("fallback").optional(),
  // A live practice answer for this own-sentence exercise. The server
  // re-validates ownership and state; ordinary dictation omits it.
  practiceAttemptId: z.string().min(1).max(128).optional(),
}).strict();
export type SpeechStreamStartRequest = z.infer<typeof SpeechStreamStartRequest>;

export const SpeechStreamStartResponse = z.object({
  sessionId: z.uuid(),
  recordingId: z.string(),
  audioEncoding: SpeechStreamAudioEncoding,
  maxDurationSeconds: z.number().int().positive().max(1800),
});
export type SpeechStreamStartResponse = z.infer<typeof SpeechStreamStartResponse>;

export const SpeechStreamAudioResponse = z.object({ acceptedThrough: z.number().int().nonnegative() });
export type SpeechStreamAudioResponse = z.infer<typeof SpeechStreamAudioResponse>;

export const SpeechStreamErrorCode = z.enum([
  "batch_transcription_required",
  "ai_disabled",
  "rate_limited",
  "invalid_audio",
  "invalid_sequence",
  "duration_limit",
  "audio_incomplete",
  "provider_key_rejected",
  "provider_unavailable",
  "session_expired",
  "internal",
]);
export type SpeechStreamErrorCode = z.infer<typeof SpeechStreamErrorCode>;

export const SpeechStreamEvent = z.discriminatedUnion("type", [
  z.object({
    id: z.number().int().positive(),
    type: z.literal("Ready"),
    recordingId: z.string(),
    audioEncoding: SpeechStreamAudioEncoding,
    maxDurationSeconds: z.number().int().positive().max(1800),
  }),
  z.object({ id: z.number().int().positive(), type: z.literal("Partial"), text: z.string() }),
  z.object({
    id: z.number().int().positive(),
    type: z.literal("Final"),
    text: z.string(),
    rawText: z.string(),
    cleaned: z.boolean(),
    unedited: z.boolean().optional(),
    durationSeconds: z.number().nonnegative(),
    countedWords: z.array(DictationWordUse).default([]),
  }),
  z.object({
    id: z.number().int().positive(),
    type: z.literal("Error"),
    code: SpeechStreamErrorCode,
    message: z.string(),
  }),
]);
export type SpeechStreamEvent = z.infer<typeof SpeechStreamEvent>;

export const SpeechStreamEventsResponse = z.object({
  events: z.array(SpeechStreamEvent),
  nextEventId: z.number().int().nonnegative(),
});
export type SpeechStreamEventsResponse = z.infer<typeof SpeechStreamEventsResponse>;

export const SpeechStreamStopRequest = z.object({ lastAudioSequence: z.number().int().min(-1).max(100_000) }).strict();
export type SpeechStreamStopRequest = z.infer<typeof SpeechStreamStopRequest>;

export const SpeechStreamControlResponse = z.object({ status: z.enum(["stopping", "cancelled"]) });
export type SpeechStreamControlResponse = z.infer<typeof SpeechStreamControlResponse>;

// GET /api/expressions
export const HistoryEntryKind = z.enum([
  "assisted_use",
  "written_attempt",
  "spoken_attempt",
  "independent_writing",
  "independent_speaking",
]);
export type HistoryEntryKind = z.infer<typeof HistoryEntryKind>;

export const HistoryEntry = z.object({
  kind: HistoryEntryKind,
  verdict: Verdict.nullable(),
  cue: CueLevel.nullable(),
  hintUsed: z.boolean(),
  transcriptEdited: z.boolean(),
  // Formatted on the server, e.g. "Today", "Yesterday", "3 Nov".
  dayLabel: z.string(),
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const ExpressionHistory = z.object({
  expression: Expression,
  entries: z.array(HistoryEntry),
  nextPracticeLabel: z.string().nullable(),
  // True when the next practice is due now.
  due: z.boolean(),
});
export type ExpressionHistory = z.infer<typeof ExpressionHistory>;

export const ExpressionsResponse = z.object({ expressions: z.array(ExpressionHistory) });
export type ExpressionsResponse = z.infer<typeof ExpressionsResponse>;

// POST /api/practice/sessions. `requestId` makes session creation safe to retry.
export const PracticeSessionPrepareRequest = z.object({
  requestId: z.uuid(),
  size: z.number().int().min(1).max(8).optional(),
  // The word the learner chose to practise now (My words button). It comes
  // next in an open round, or first in a new one, in the place of the last
  // engine-picked word when the round is full. A foreign, hidden or unknown id
  // is ignored: an ordinary round is prepared.
  expressionId: z.uuid().optional(),
  // Additive, instead of expressionId: a round of exactly these words
  // ("Practice these words" in Next up). Foreign, hidden, deleted and unknown
  // ids are left out; with none left an ordinary round is prepared.
  expressionIds: z.array(z.uuid()).min(1).max(8).optional(),
  // Additive, only with expressionId: a round of that one word with an easy
  // task ("Try an easier task" after a round).
  easier: z.boolean().optional(),
}).strict();
export type PracticeSessionPrepareRequest = z.infer<typeof PracticeSessionPrepareRequest>;

export const PracticeSessionStatus = z.enum(["preparing", "ready", "failed", "finished", "empty"]);
export type PracticeSessionStatus = z.infer<typeof PracticeSessionStatus>;
export const PracticeFrequencyBand = z.enum(["core", "common", "uncommon", "rare"]);
export type PracticeFrequencyBand = z.infer<typeof PracticeFrequencyBand>;

export const PracticeSessionReadiness = z.object({
  sessionId: z.uuid(),
  ready: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  status: PracticeSessionStatus,
  canStart: z.boolean(),
  // Additive: how many answers this session already recorded, so a reload can
  // keep the progress bar. Older clients may omit it.
  answered: z.number().int().nonnegative().optional(),
  // Additive: one short sentence saying why this round holds fewer words than
  // the most a round can hold. Absent for a full round.
  note: z.string().max(120).optional(),
}).strict();
export type PracticeSessionReadiness = z.infer<typeof PracticeSessionReadiness>;

// GET /api/practice/sessions: the learner's unfinished session, if any.
export const PracticeSessionActiveResponse = z.object({
  session: PracticeSessionReadiness.nullable(),
}).strict();
export type PracticeSessionActiveResponse = z.infer<typeof PracticeSessionActiveResponse>;

export const PracticeTaskType = z.enum([
  "cloze",
  "meaning_recognition",
  "definition_match",
  "collocation_fill",
  "meaning_to_word",
  "context_recall",
  "example_completion",
  "define_in_own_words",
  "use_in_sentence",
]);
export type PracticeTaskType = z.infer<typeof PracticeTaskType>;

export const PracticeFamiliarityRating = z.enum([
  "unknown",
  "seen_in_context",
  "know_not_using",
  "actively_using",
]);
export type PracticeFamiliarityRating = z.infer<typeof PracticeFamiliarityRating>;

export const PracticeSessionExercise = z.object({
  exerciseId: z.uuid(),
  reason: z.string().min(1).max(250),
  rung: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  taskType: PracticeTaskType,
  answerMode: z.enum(["choice", "typed", "output"]),
  isFallback: z.boolean().optional(),
  isWordOfDay: z.boolean().optional(),
  situation: z.string().max(320).nullable().optional(),
  sentence: z.string(),
  prompt: z.string(),
  instruction: z.string(),
  markedExpression: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() })
    .strict().nullable(),
  options: z.array(z.string()).length(4).nullable(),
  hintLevel: z.number().int().min(0).max(3),
  hintStepCount: z.number().int().min(0).max(3),
  hintBlocks: z.array(z.object({
    level: z.number().int().min(1).max(3),
    text: z.string().max(200),
    translation: z.string().max(120).nullable().optional(),
  }).strict()).max(3).optional(),
  familiarityQuestion: z.boolean(),
  familiarity: PracticeFamiliarityRating.nullable(),
  teachingNote: z.string().max(200).nullable(),
}).strict().superRefine((exercise, context) => {
  const choice = exercise.answerMode === "choice";
  if (choice !== (exercise.options !== null)) {
    context.addIssue({ code: "custom", message: "Choice tasks require four options." });
  }
  if (exercise.answerMode === "output" && exercise.taskType !== "define_in_own_words" && exercise.taskType !== "use_in_sentence") {
    context.addIssue({ code: "custom", message: "Only output tasks use model evaluation." });
  }
  if (exercise.answerMode === "typed" && exercise.taskType !== "meaning_to_word" && exercise.taskType !== "collocation_fill" &&
    exercise.taskType !== "context_recall" && exercise.taskType !== "example_completion") {
    context.addIssue({ code: "custom", message: "This task does not accept a typed answer." });
  }
});
export type PracticeSessionExercise = z.infer<typeof PracticeSessionExercise>;

export const PracticeSessionAnswerRequest = z.object({
  exerciseId: z.uuid(),
  answer: z.string().max(500),
  usedHint: z.boolean(),
  dontKnow: z.boolean().optional(),
  // The learner moved on without answering. Nothing is scored and the word's
  // schedule stays as it was; unlike dontKnow this never counts as a miss.
  skipped: z.boolean().optional(),
}).strict().refine((value) => !(value.skipped && value.dontKnow), {
  message: "A task is either skipped or marked as not known.",
});
export type PracticeSessionAnswerRequest = z.infer<typeof PracticeSessionAnswerRequest>;

export const PracticeReaction = z.enum(["already_know", "too_easy", "not_relevant", "too_hard"]);
export type PracticeReaction = z.infer<typeof PracticeReaction>;

export const PracticeSessionReactionRequest = z.object({
  exerciseId: z.uuid(),
  reaction: PracticeReaction,
}).strict();
export type PracticeSessionReactionRequest = z.infer<typeof PracticeSessionReactionRequest>;

export const PracticeFeedbackAction = z.enum(["like_topic", "ai_verdict_disagreed"]);
export type PracticeFeedbackAction = z.infer<typeof PracticeFeedbackAction>;

export const PracticeSessionFeedbackRequest = z.object({
  exerciseId: z.uuid(),
  action: PracticeFeedbackAction,
}).strict();
export type PracticeSessionFeedbackRequest = z.infer<typeof PracticeSessionFeedbackRequest>;

export const PracticeSessionFeedbackResponse = z.object({
  exerciseId: z.uuid(),
  action: PracticeFeedbackAction,
  recorded: z.literal(true),
}).strict();
export type PracticeSessionFeedbackResponse = z.infer<typeof PracticeSessionFeedbackResponse>;

export const PracticeSessionAnswerView = z.object({
  exerciseId: z.uuid(),
  reason: z.string().min(1).max(250).optional(),
  taskType: PracticeTaskType,
  correct: z.boolean(),
  aiVerdict: z.enum(["pass", "almost", "fail", "unavailable"]).nullable(),
  feedback: z.string().max(240).nullable(),
  checklist: z.array(z.object({ check: z.string(), passed: z.boolean() }).strict()).max(4),
  word: z.string(),
  isNew: z.boolean(),
  wordStatus: z.enum(["learning", "ready", "active", "hidden"]),
  frequency: PracticeFrequencyBand,
  ipa: z.string().max(MAX_IPA_LENGTH).nullable(),
  meaning: z.string(),
  translation: z.string().max(120).nullable(),
  example: z.string(),
  comesBackText: z.string(),
  allowedReactions: z.array(PracticeReaction),
  reaction: PracticeReaction.nullable(),
  availableFeedbackActions: z.array(PracticeFeedbackAction),
  // Additive: set when the learner skipped this task instead of answering it.
  skipped: z.boolean().optional(),
  // Additive: the learner revealed the answer with "I don't know" instead of answering.
  dontKnow: z.boolean().optional(),
  // Additive, echoed learner text and a real spelling
  // correction, rendered by the UI only when the server actually sends them.
  yourAnswer: z.string().max(500).optional(),
  // Additive: server-built Got it / Fix / Polish lines quoting the learner's
  // real answer. Absent on old journal rows, which replay without them.
  feedbackLines: z.array(z.object({
    label: z.enum(["Got it", "Fix", "Polish"]),
    text: z.string().max(500),
  }).strict()).max(3).optional(),
  spellingCorrection: z.string().max(500).optional(),
  // Additive: other contextual senses of a polysemous word, shown in the
  // debrief after the learner answered in the sense the task set.
  otherSenses: z.array(z.string().max(160)).max(6).optional(),
  // Additive: the correct option for a wrong choice answer. Sent only on the
  // after-check answer view — never on the exercise shown before checking.
  correctAnswer: z.string().max(500).optional(),
}).strict();
export type PracticeSessionAnswerView = z.infer<typeof PracticeSessionAnswerView>;

export const PracticeSessionNextResponse = z.object({
  status: z.enum(["ready", "waiting", "complete"]),
  exercise: PracticeSessionExercise.nullable(),
  // Additive: resumed exercises keep their hint state and any first-sight
  // familiarity question that was interrupted after the answer was revealed.
  hintUsed: z.boolean().optional(),
  pendingFamiliarity: z.object({
    exercise: PracticeSessionExercise,
    answer: PracticeSessionAnswerView,
  }).strict().nullable().optional(),
}).strict();
export type PracticeSessionNextResponse = z.infer<typeof PracticeSessionNextResponse>;

export const PracticeSessionAnswerResponse = z.object({
  answer: PracticeSessionAnswerView,
}).strict();
export type PracticeSessionAnswerResponse = z.infer<typeof PracticeSessionAnswerResponse>;

export const PracticeSessionHintRequest = z.object({ exerciseId: z.uuid() }).strict();
export type PracticeSessionHintRequest = z.infer<typeof PracticeSessionHintRequest>;
export const PracticeSessionHintResponse = z.object({
  exerciseId: z.uuid(),
  level: z.number().int().min(1).max(3),
  hint: z.string().max(200),
  translation: z.string().max(120).nullable().optional(),
  nextAvailable: z.boolean(),
}).strict();
export type PracticeSessionHintResponse = z.infer<typeof PracticeSessionHintResponse>;

export const PracticeSessionFamiliarityRequest = z.object({
  exerciseId: z.uuid(),
  rating: PracticeFamiliarityRating,
}).strict();
export type PracticeSessionFamiliarityRequest = z.infer<typeof PracticeSessionFamiliarityRequest>;
export const PracticeSessionFamiliarityResponse = z.object({
  exerciseId: z.uuid(),
  rating: PracticeFamiliarityRating,
  recorded: z.literal(true),
}).strict();
export type PracticeSessionFamiliarityResponse = z.infer<typeof PracticeSessionFamiliarityResponse>;

export const PracticeSessionFinishWord = z.object({
  word: z.string().min(1).max(120),
  // The word_status values mirror WordStatus below; they are inlined because
  // WordStatus is declared later in this file.
  beforeStatus: z.enum(["learning", "ready", "active", "hidden"]),
  status: z.enum(["learning", "ready", "active", "hidden"]),
  // Kept for stored summaries; no screen shows when a word returns.
  comesBackText: z.string(),
  checked: z.boolean(),
  // Additive: how the answer went, and what the learner did when the mark does
  // not show it ("With a hint", "Skipped").
  outcome: z.enum(["correct", "hinted", "almost", "missed", "skipped", "unchecked"]).optional(),
  note: z.string().max(60).optional(),
  // Additive: what the finished screen shows when a row is opened, taken from
  // the stored answer. Absent for words that were never answered.
  meaning: z.string().max(500).optional(),
  example: z.string().max(500).optional(),
}).strict();
export type PracticeSessionFinishWord = z.infer<typeof PracticeSessionFinishWord>;

export const PracticeRoundAdvice = z.object({
  kind: z.enum(["easier_task", "less_often"]),
  expressionId: z.uuid(),
  word: z.string().min(1).max(120),
}).strict();
export type PracticeRoundAdvice = z.infer<typeof PracticeRoundAdvice>;

export const PracticeSessionFinishResponse = z.object({
  sessionId: z.uuid(),
  summary: z.string(),
  correct: z.number().int().nonnegative(),
  answered: z.number().int().nonnegative(),
  // Additive: tasks the learner skipped. They are not part of `answered`.
  skipped: z.number().int().nonnegative().optional(),
  // Additive: answers the model could not check. They are not part of
  // `answered` and moved nothing; when they are all there is, the round did
  // not really happen.
  unchecked: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
  durationSeconds: z.number().int().nonnegative(),
  durationMinutes: z.number().int().nonnegative(),
  // Additive: whether another round can start now, and when words return when
  // it cannot. Older clients ignore both.
  nextRoundAvailable: z.boolean().optional(),
  nextRoundText: z.string().nullable().optional(),
  showToolsInvitation: z.boolean().optional(),
  // Additive: how many words the next round holds and, when that is fewer than
  // a full round, why.
  nextRoundSize: z.number().int().nonnegative().optional(),
  nextRoundNote: z.string().max(120).nullable().optional(),
  // Additive: answered words in session order. Unavailable answers are listed
  // unchecked with "No schedule change" and never moved schedule or status.
  words: z.array(PracticeSessionFinishWord).max(8).optional(),
  // Additive: at most one piece of advice, about one word of the round.
  advice: PracticeRoundAdvice.optional(),
}).strict();
export type PracticeSessionFinishResponse = z.infer<typeof PracticeSessionFinishResponse>;

export const MAX_LEARNING_EXPRESSIONS = 30;
export const LearningResponse = z.object({ suggestions: z.array(Suggestion).max(2), quota: QuotaState }).strict();
export type LearningResponse = z.infer<typeof LearningResponse>;

// Local matching has already excluded accepted help; the server repeats the
// match against the authenticated learner's list before recording evidence.
export const WritingEvidenceRequest = z.object({
  documentId: z.uuid(),
  text: z.string().min(1).max(MAX_TEXT_LENGTH),
  assistedRanges: z.array(TextRange).max(MAX_TEXT_LENGTH),
}).strict();
export type WritingEvidenceRequest = z.infer<typeof WritingEvidenceRequest>;
export const WritingEvidenceResponse = z.object({ expressionIds: z.array(z.string()) }).strict();

// ---------------------------------------------------------------------------
// Words of the day and own use
//
// GET /api/words/today returns today's words (UTC day) with whether the
// learner used each one today and the engine's short reason, plus the learned
// words the browser extension may count as own use. The extension matches
// them in the browser; POST /api/words/today then carries only word ids and a
// document id, never the text of the field.

// The extension counts own use for at most this many learned words, newest
// first, and one report carries at most this many word ids.
export const MAX_OWN_USE_WORDS = 50;
const UtcDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const WordId = z.string().min(1).max(100);

export const TodayWord = z.object({
  id: WordId,
  text: z.string().min(1).max(120),
  reason: z.string().min(1).max(250),
  usedToday: z.boolean(),
}).strict();
export type TodayWord = z.infer<typeof TodayWord>;

// GET /api/words/edge: the words for the quiet line under the writing field.
// They are today's words (at most three a day, stable for the UTC day) that are
// not active yet, each with its progress. Chosen by code from the word list.
export const MAX_EDGE_WORDS = 3;
export const EdgeWord = z.object({
  id: WordId,
  text: z.string().min(1).max(120),
  reason: z.string().min(1).max(250),
  usedToday: z.boolean(),
  acceptedUses: z.number().int().min(0).max(10),
  requiredUses: z.number().int().min(1).max(10),
}).strict();
export type EdgeWord = z.infer<typeof EdgeWord>;

export const EdgeWordsResponse = z.object({
  day: UtcDay,
  words: z.array(EdgeWord).max(MAX_EDGE_WORDS),
}).strict();
export type EdgeWordsResponse = z.infer<typeof EdgeWordsResponse>;

export const OwnWord = z.object({ id: WordId, text: z.string().min(1).max(120) }).strict();
export type OwnWord = z.infer<typeof OwnWord>;

export const TodayWordsResponse = z.object({
  day: UtcDay,
  words: z.array(TodayWord).max(10),
  ownWords: z.array(OwnWord),
}).strict();
export type TodayWordsResponse = z.infer<typeof TodayWordsResponse>;

export const OwnUseRequest = z.object({
  documentId: z.uuid(),
  wordIds: z.array(WordId).min(1).max(MAX_OWN_USE_WORDS),
}).strict();
export type OwnUseRequest = z.infer<typeof OwnUseRequest>;

// `recorded` lists the reported ids that are this learner's visible words;
// unknown, hidden or foreign ids are ignored without an error.
export const OwnUseResponse = z.object({
  day: UtcDay,
  recorded: z.array(WordId).max(MAX_OWN_USE_WORDS),
  words: z.array(TodayWord).max(10),
}).strict();
export type OwnUseResponse = z.infer<typeof OwnUseResponse>;

// Learning events reported by the Mac app. The app matches the learner's own
// words locally and sends only the word id, the event kind, UTC day, occurrence
// time and program kind; no text, snippet or document identity leaves the device.
export const APP_LEARNING_EVENT_KINDS = ["independent_writing", "assisted_use", "own_word_wrong"] as const;
export const AppLearningEventKind = z.enum(APP_LEARNING_EVENT_KINDS);
export type AppLearningEventKind = z.infer<typeof AppLearningEventKind>;

export const APP_PROGRAM_KINDS = ["browser", "mail", "chat", "documents", "other"] as const;
export const AppProgramKind = z.enum(APP_PROGRAM_KINDS);
export type AppProgramKind = z.infer<typeof AppProgramKind>;

// One batch per report; the app may send the same event again, so the server
// derives its idempotency key from day, program kind and the word.
export const MAX_APP_LEARNING_EVENTS = 200;

const CanonicalUtcDay = UtcDay.refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});

const CanonicalUtcInstant = z.string().refine((value) =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);

export const AppLearningEvent = z.object({
  wordId: WordId,
  kind: AppLearningEventKind,
  day: CanonicalUtcDay,
  // Older app versions identify a UTC day without an exact occurrence time.
  occurredAt: CanonicalUtcInstant.optional(),
  programKind: AppProgramKind,
}).strict().refine((event) => !event.occurredAt || event.occurredAt.slice(0, 10) === event.day, {
  message: "Event time must match event day",
  path: ["occurredAt"],
});
export type AppLearningEvent = z.infer<typeof AppLearningEvent>;

// POST /api/expressions/writing also accepts this shape. The legacy extension
// body below is still parsed separately, so existing clients keep working.
export const AppLearningEventsRequest = z.object({
  events: z.array(AppLearningEvent).min(1).max(MAX_APP_LEARNING_EVENTS),
}).strict();
export type AppLearningEventsRequest = z.infer<typeof AppLearningEventsRequest>;

// `recorded` holds every accepted event: an owned, visible word. Repeated
// events and unknown, hidden or foreign word ids are ignored silently.
export const AppLearningEventsResponse = z.object({
  recorded: z.array(AppLearningEvent).max(MAX_APP_LEARNING_EVENTS),
}).strict();
export type AppLearningEventsResponse = z.infer<typeof AppLearningEventsResponse>;

// ---------------------------------------------------------------------------
// Word engine
//
// Passive vocabulary becomes active vocabulary. Statuses describe where a word
// is on that path; the learner sees the labels, never a priority score.

export const WordStatus = z.enum(["learning", "ready", "active", "hidden"]);
export type WordStatus = z.infer<typeof WordStatus>;

export const WordsQuery = z.object({
  search: z.string().trim().max(120).default(""),
  status: WordStatus.optional(),
  sort: z.enum(["recent", "alpha", "status"]).default("recent"),
}).strict();
export type WordsQuery = z.infer<typeof WordsQuery>;

// "activate" moves a known-but-unused word to active use, "learn" works on a
// new word, "keep" refreshes an active one.
export const SessionSlot = z.enum(["activate", "learn", "keep"]);
export type SessionSlot = z.infer<typeof SessionSlot>;

export const FrequencyBand = z.enum(["core", "common", "uncommon", "rare"]);
export type FrequencyBand = z.infer<typeof FrequencyBand>;

// Reactions are self-reports: "already_know" moves a word to Ready, while
// "not_relevant" hides it and "too_hard" moves it down the ladder.
export const WordReaction = z.enum(["already_know", "too_easy", "not_relevant", "too_hard"]);
export type WordReaction = z.infer<typeof WordReaction>;

// Where a My words entry came from. A saved expression and a practice word
// with the same normalized text are one entry; `source` stays the stable origin.
export const LearningWordSource = z.enum(["saved", "starter", "word_check", "added"]);
export type LearningWordSource = z.infer<typeof LearningWordSource>;

// How far a word has come on the only path to Active: independent uses the
// engine accepts. The count follows the same journal and spacing rule as the
// engine, so it is never a raw event or practice count.
export const LearningWordProgress = z.object({
  acceptedUses: z.number().int().nonnegative(),
  requiredUses: z.number().int().positive(),
}).strict();
export type LearningWordProgress = z.infer<typeof LearningWordProgress>;

// GET /api/words: saved expressions and practice words in one list. The
// expression shape is reused so an entry keeps its IPA, meaning and saved
// history; `status` adds the readable practice stage. `expressionId` is the
// saved expression id for direct practice, or null for a word the engine
// created on its own.
export const LearningWord = z.object({
  expression: Expression,
  reason: z.string().min(1).max(250),
  entries: z.array(HistoryEntry),
  nextPracticeLabel: z.string().nullable(),
  due: z.boolean(),
  status: WordStatus,
  source: LearningWordSource,
  expressionId: z.string().nullable(),
  activeProgress: LearningWordProgress,
  translation: z.string().max(120).nullable().optional(),
  example: z.string().max(200).nullable().optional(),
  // Additive: how common the word is in everyday English, from the band the
  // engine already stores. Core and common words both read as "common".
  frequency: z.enum(["common", "uncommon", "rare"]).nullable().optional(),
  // Additive: word detail facts the practice engine already stored (or curated
  // in the starter set). Missing facts are null/[]; never invented, and there
  // is no word family because no data backs one. Older clients ignore it.
  details: z.object({
    partOfSpeech: z.string().max(40).nullable(),
    origin: z.string().max(120).nullable(),
    morphology: z.string().max(160).nullable(),
    collocations: z.array(z.string().max(100)).max(8),
  }).optional(),
});
export type LearningWord = z.infer<typeof LearningWord>;

// The label on a Next up word: the signal that put it on the list.
export const NextUpLabel = z.enum(["not_used_yet", "your_writing", "in_progress", "common", "useful"]);
export type NextUpLabel = z.infer<typeof NextUpLabel>;

// One word of Next up with its one reason. No score is exposed.
export const NextUpWord = z.object({
  id: z.string(),
  text: z.string().max(120),
  ipa: z.string().nullable(),
  label: NextUpLabel,
  // Additive: what the word means, in one line. Null when none is known.
  meaning: z.string().max(240).nullable().optional(),
  reason: z.string().min(1).max(120),
  activeProgress: LearningWordProgress,
}).strict();
export type NextUpWord = z.infer<typeof NextUpWord>;

// Additive: the short list of words to work on next. `newLeft` is how many
// brand-new words the daily limit still allows today.
export const NextUpList = z.object({
  words: z.array(NextUpWord).max(10),
  newLeft: z.number().int().min(0).max(10),
}).strict();
export type NextUpList = z.infer<typeof NextUpList>;

export const WordsResponse = z.object({
  words: z.array(LearningWord),
  nextUp: NextUpList.optional(),
});
export type WordsResponse = z.infer<typeof WordsResponse>;

// POST /api/words/{id}: move one word by hand. Active is earned through
// independent use, so it is neither a target nor a state that can be changed.
export const WordStatusRequest = z.object({ status: z.enum(["learning", "ready", "hidden"]) }).strict();
export type WordStatusRequest = z.infer<typeof WordStatusRequest>;
export const WordStatusResponse = z.object({ status: z.enum(["learning", "ready", "hidden"]) }).strict();
export type WordStatusResponse = z.infer<typeof WordStatusResponse>;

// ---------------------------------------------------------------------------
// Grammar from the learner's own mistakes
//
// An accepted correction is a mistake event. The same edit accepted three
// times in 14 days becomes a grammar point; practice gives each session at
// most one rewrite task for a point. Everything is decided by code, no model.
export const MISTAKE_REPEAT_COUNT = 3;
export const MISTAKE_WINDOW_DAYS = 14;
// Correct rewrites, on different days, that make a point Active.
export const GRAMMAR_ACTIVE_CORRECT = 2;

export const RecordMistakeRequest = z.object({
  // The accepted suggestion; replaying it never counts twice.
  suggestionId: z.string().min(1).max(100),
  original: z.string().max(200),
  replacement: z.string().max(200),
  // The writer's own sentence around the edit and the edit's offset in it.
  context: z.string().min(1).max(400),
  spanStart: z.number().int().min(0).max(400),
  reason: z.string().max(400),
}).strict();
export type RecordMistakeRequest = z.infer<typeof RecordMistakeRequest>;

export const GrammarNotice = z.object({
  pointId: z.string(),
  title: z.string(),
}).strict();
export type GrammarNotice = z.infer<typeof GrammarNotice>;

export const RecordMistakeResponse = z.object({
  // Set only on the accept that adds a point to practice.
  repeated: GrammarNotice.nullable(),
}).strict();
export type RecordMistakeResponse = z.infer<typeof RecordMistakeResponse>;

export const GrammarPoint = z.object({
  id: z.string(),
  title: z.string(),
  ruleLine: z.string(),
  status: z.enum(["learning", "active"]),
  correct: z.number().int().min(0),
  required: z.number().int().min(1),
}).strict();
export type GrammarPoint = z.infer<typeof GrammarPoint>;

export const GrammarPointsResponse = z.object({ points: z.array(GrammarPoint).max(200) }).strict();
export type GrammarPointsResponse = z.infer<typeof GrammarPointsResponse>;

export const GrammarHideResponse = z.object({ hidden: z.literal(true) }).strict();
export type GrammarHideResponse = z.infer<typeof GrammarHideResponse>;

export const GrammarRewriteTask = z.object({
  id: z.string(),
  // The sentence as the learner wrote it, with the phrase to fix marked by
  // UTF-16 offsets.
  sentence: z.string(),
  wrongStart: z.number().int().min(0),
  wrongEnd: z.number().int().min(0),
  title: z.string(),
}).strict();
export type GrammarRewriteTask = z.infer<typeof GrammarRewriteTask>;

export const GrammarRewriteNextResponse = z.object({ task: GrammarRewriteTask.nullable() }).strict();
export type GrammarRewriteNextResponse = z.infer<typeof GrammarRewriteNextResponse>;

export const GrammarRewriteAnswerRequest = z.object({ answer: z.string().min(1).max(600) }).strict();
export type GrammarRewriteAnswerRequest = z.infer<typeof GrammarRewriteAnswerRequest>;

export const GrammarRewriteAnswerResponse = z.object({
  correct: z.boolean(),
  // The fixed sentence and the rule, shown after every answer.
  fixed: z.string(),
  fixedStart: z.number().int().min(0),
  fixedEnd: z.number().int().min(0),
  ruleLine: z.string(),
}).strict();
export type GrammarRewriteAnswerResponse = z.infer<typeof GrammarRewriteAnswerResponse>;

// ---------------------------------------------------------------------------
// Onboarding
//
// The CEFR level the learner is working from. It comes from the Level step and
// is refined by Word check answers; the Goals and topics step has no API.
export const CefrLevel = z.enum(["A2", "B1", "B2", "C1"]);
export type CefrLevel = z.infer<typeof CefrLevel>;

// How many starter entries one Word check round asks about. They are picked
// around the learner's level to find the edge between the words they know but
// do not use and the words they have not met.
export const WORD_CHECK_SIZE = 24;

// "use" is known vocabulary: it is not added to My words, it refines the level
// and keeps future rounds from asking again. "know_unused" is the edge and
// becomes Ready to activate; "not_sure" and "new" are Learning.
export const WordCheckAnswer = z.enum(["use", "know_unused", "not_sure", "new"]);
export type WordCheckAnswer = z.infer<typeof WordCheckAnswer>;

// `answer` is what this learner already recorded for the entry in this round,
// or null while it is still open. A reload shows a finished or half-finished
// round instead of asking the same words again.
export const WordCheckEntry = z
  .object({
    id: z.string(),
    text: z.string(),
    level: CefrLevel,
    definition: z.string(),
    example: z.string().optional(),
    ipa: z.string().nullable().optional(),
    answer: WordCheckAnswer.nullable(),
  })
  .strict();
export type WordCheckEntry = z.infer<typeof WordCheckEntry>;

// GET /api/onboarding/word-check
//
// `entries` holds the open entries of the round plus the ones answered in this
// round, each with its answer, so the page can show progress; no word already
// answered in the round is open again. `completed` says whether every entry of
// the round has an answer, `answered` how many have one, and `roundSize` how
// many entries the round has (24 unless the starter set could not fill it).
export const WordCheckResponse = z
  .object({
    entries: z.array(WordCheckEntry).min(1).max(WORD_CHECK_SIZE),
    roundSize: z.number().int().min(1).max(WORD_CHECK_SIZE),
    answered: z.number().int().nonnegative(),
    completed: z.boolean(),
    // The stored level estimate, or null before the first answers.
    level: CefrLevel.nullable(),
  })
  .strict();
export type WordCheckResponse = z.infer<typeof WordCheckResponse>;

// POST /api/onboarding/word-check
export const WordCheckAnswerInput = z
  .object({ id: z.string().min(1).max(100), answer: WordCheckAnswer })
  .strict();
export type WordCheckAnswerInput = z.infer<typeof WordCheckAnswerInput>;

export const WordCheckAnswersRequest = z
  .object({ answers: z.array(WordCheckAnswerInput).min(1).max(WORD_CHECK_SIZE) })
  .strict();
export type WordCheckAnswersRequest = z.infer<typeof WordCheckAnswersRequest>;

// `counts.active` is the "use" answers, "ready" the "know but don't use" ones
// and `learning` the rest; they add up to `answered`.
export const WordCheckAnswersResponse = z
  .object({
    level: CefrLevel,
    answered: z.number().int().nonnegative(),
    counts: z
      .object({
        active: z.number().int().nonnegative(),
        ready: z.number().int().nonnegative(),
        learning: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type WordCheckAnswersResponse = z.infer<typeof WordCheckAnswersResponse>;

// POST /api/onboarding/level - the starting level chosen on the Level step.
// Validated here and again by the learners table CHECK constraint.
//
// The Level step offers named groups for learners who do not know their CEFR
// level. Each group maps to one canonical engine level that is stored in
// `learners.level`; the response is always that canonical A2/B1/B2/C1 level.
// Word check answers then refine it (see estimateLevel), so the group only
// decides the first round.
export const OnboardingLevelGroup = z.enum(["proficient", "advanced", "intermediate", "elementary", "unsure"]);
export type OnboardingLevelGroup = z.infer<typeof OnboardingLevelGroup>;

export interface OnboardingLevelGroupDefinition {
  group: OnboardingLevelGroup;
  // Learner-facing option label.
  label: string;
  // Learner-facing range badge (for example "B2–C1").
  rangeLabel: string;
  // Learner-facing level badge (for example "C2" for proficient).
  displayLevel: string;
  // Canonical level stored in `learners.level` and used by Word check.
  engineLevel: CefrLevel;
}

export const ONBOARDING_LEVEL_GROUPS: Record<OnboardingLevelGroup, OnboardingLevelGroupDefinition> = {
  proficient: {
    group: "proficient",
    label: "Proficient or native",
    rangeLabel: "C2",
    displayLevel: "C2",
    engineLevel: "C1",
  },
  advanced: {
    group: "advanced",
    label: "Advanced",
    rangeLabel: "B2–C1",
    displayLevel: "B2–C1",
    engineLevel: "B2",
  },
  intermediate: {
    group: "intermediate",
    label: "Intermediate",
    rangeLabel: "B1",
    displayLevel: "B1",
    engineLevel: "B1",
  },
  elementary: {
    group: "elementary",
    label: "Elementary",
    rangeLabel: "A1–A2",
    displayLevel: "A1–A2",
    engineLevel: "A2",
  },
  unsure: {
    group: "unsure",
    label: "Not sure yet",
    rangeLabel: "Unsure",
    displayLevel: "B1",
    engineLevel: "B1",
  },
};

export const ONBOARDING_LEVEL_GROUP_LIST: OnboardingLevelGroupDefinition[] = [
  ONBOARDING_LEVEL_GROUPS.proficient,
  ONBOARDING_LEVEL_GROUPS.advanced,
  ONBOARDING_LEVEL_GROUPS.intermediate,
  ONBOARDING_LEVEL_GROUPS.elementary,
  ONBOARDING_LEVEL_GROUPS.unsure,
];

// What the Level step accepts: a legacy CEFR level or a named group.
export const OnboardingLevelInput = z.union([CefrLevel, OnboardingLevelGroup]);
export type OnboardingLevelInput = z.infer<typeof OnboardingLevelInput>;

export function resolveOnboardingEngineLevel(input: OnboardingLevelInput): CefrLevel {
  const parsed = OnboardingLevelGroup.safeParse(input);
  if (parsed.success) return ONBOARDING_LEVEL_GROUPS[parsed.data].engineLevel;
  return CefrLevel.parse(input);
}

export const PracticeLanguageCode = z.union([
  z.literal("none"),
  z.string().regex(/^[a-z]{2,3}$/),
]);
export type PracticeLanguageCode = z.infer<typeof PracticeLanguageCode>;

export const OnboardingLevelRequest = z.object({
  level: OnboardingLevelInput,
  translationLanguage: PracticeLanguageCode.optional(),
}).strict();
export type OnboardingLevelRequest = z.infer<typeof OnboardingLevelRequest>;

export const TranslationLanguageRequest = z.object({
  translationLanguage: PracticeLanguageCode,
}).strict();
export type TranslationLanguageRequest = z.infer<typeof TranslationLanguageRequest>;

export const TranslationLanguageResponse = z.object({
  translationLanguage: PracticeLanguageCode,
}).strict();
export type TranslationLanguageResponse = z.infer<typeof TranslationLanguageResponse>;

export const OnboardingCompletionRequest = z.object({}).strict();
export const OnboardingCompletionResponse = z.object({ completed: z.literal(true) }).strict();

// GET /api/meta: which server this is and which clients it works with. Loose
// on purpose: a newer server may add fields that an older client ignores.
export const MetaResponse = z.object({
  server: z.string().min(1).max(64),
  api: z.number().int().positive(),
  minClient: z.object({
    desktop: z.string().min(1).max(64),
    extension: z.string().min(1).max(64),
  }),
});
export type MetaResponse = z.infer<typeof MetaResponse>;

export const BuiltinIdleMinutes = z.union([z.literal(5), z.literal(15), z.literal(60), z.literal("never")]);
export type BuiltinIdleMinutes = z.infer<typeof BuiltinIdleMinutes>;

export const BuiltinModelAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set-idle"), idleMinutes: BuiltinIdleMinutes }).strict(),
  z.object({ action: z.literal("download"), modelId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("pause"), modelId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("delete"), modelId: z.string().min(1).max(64), confirm: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("select"), modelId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("retry"), modelId: z.string().min(1).max(64) }).strict(),
  // The folder itself never comes from a page: only the Mac app's folder panel
  // names one (PUT /api/desktop/model-folder).
  z.object({ action: z.literal("move-models"), changeId: z.uuid() }).strict(),
  z.object({ action: z.literal("cancel-move"), changeId: z.uuid() }).strict(),
  z.object({ action: z.literal("use-default-folder") }).strict(),
]);
export type BuiltinModelAction = z.infer<typeof BuiltinModelAction>;

export const ModelFolderRequest = z.object({ path: z.string().min(1).max(4_096) }).strict();

// "disconnected": the disk is away. "missing": the disk is there, the folder is not.
export type ModelFolderState = "ready" | "disconnected" | "missing" | "no-access";
export type ModelFolderErrorCode = "busy" | "disconnected" | "read-only" | "no-access" | "not-enough-space" |
  "interrupted" | "integrity" | "storage";

// A new folder the person chose while models are downloaded. It waits for a
// yes ("proposed"), moves, and disappears when the old files are gone.
export interface ModelFolderChange {
  id: string;
  state: "proposed" | "copying" | "checking" | "finishing" | "failed";
  path: string;
  name: string;
  volumeName: string;
  models: number;
  totalBytes: number;
  bytes: number;
  error?: ModelFolderErrorCode;
  message?: string;
}

export interface ModelStorage {
  folder: {
    path: string;
    name: string;
    volumeName: string;
    isDefault: boolean;
    state: ModelFolderState;
    message?: string;
    freeBytes: number | null;
  };
  // Unfinished downloads count too.
  usedBytes: number;
  downloaded: { id: string; name: string; task: "writing"; bytes: number }[];
  change: ModelFolderChange | null;
}

export type ModelDownloadStatus =
  // "unavailable": the folder with the models cannot be used now, see ModelStorage.
  | { state: "missing" | "paused" | "unverified" | "ready" | "unavailable"; bytes: number }
  | { state: "downloading" | "checking"; bytes: number }
  | {
      state: "error";
      bytes: number;
      error: "not-enough-space" | "interrupted" | "integrity" | "storage";
      requiredBytes?: number;
      availableBytes?: number;
    };

export const MODEL_DOWNLOAD_ERROR_MESSAGES = {
  "not-enough-space": "Free up disk space, then try again.",
  interrupted: "The download stopped. You can resume it.",
  integrity: "The model file could not be verified. Download it again.",
  storage: "gloss could not access the model file. Try again.",
} as const satisfies Record<Extract<ModelDownloadStatus, { state: "error" }>["error"], string>;

export interface BuiltinModelView {
  id: string;
  name: string;
  label: string;
  bytes: number;
  memoryBytes: number;
  license: string;
  task: "writing";
  selected: boolean;
  canDownload: boolean;
  requiredDiskBytes: number;
  warning?: string;
  slowHere?: boolean;
  // The program that runs the model ended and did not start again by itself.
  stopped?: boolean;
  // What happens to Writing when this model is deleted. Only while it is chosen.
  afterDelete?: string;
  download: ModelDownloadStatus & { message?: string };
}

// GET /api/desktop/builtin-models. "supported" is false on a Mac that cannot
// run these models; it then shows nothing about them.
export interface BuiltinModelsView {
  supported: boolean;
  recommendedId: string | null;
  idleMinutes: BuiltinIdleMinutes;
  models: BuiltinModelView[];
  storage?: ModelStorage;
}

// ---------------------------------------------------------------------------

export const ApiErrorCode = z.enum([
  "unauthorized",
  "not_found",
  "invalid_request",
  "conflict",
  "texts_forgotten",
  "rate_limited",
  "ai_disabled",
  "provider_key_missing",
  "model_not_selected",
  "provider_key_rejected",
  "model_unavailable",
  // The model on this Mac cannot answer; the message says why.
  "builtin_model_unavailable",
  "internal",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const MODEL_SETUP_ERROR_MESSAGES = {
  provider_key_missing: "Add the provider key in gloss Settings, Providers.",
  model_not_selected: "Choose a model in gloss Settings, Models.",
  provider_key_rejected: "Check the provider key in gloss Settings, Providers.",
} as const satisfies Partial<Record<ApiErrorCode, string>>;

export function modelSetupErrorMessage(code: string): string | undefined {
  // Shared with the Mac app, whose compiler targets ES2020 (no Object.hasOwn).
  return Object.prototype.hasOwnProperty.call(MODEL_SETUP_ERROR_MESSAGES, code)
    ? MODEL_SETUP_ERROR_MESSAGES[code as keyof typeof MODEL_SETUP_ERROR_MESSAGES]
    : undefined;
}

export const ApiError = z.object({
  error: z.object({
    code: ApiErrorCode,
    // Short, learner-safe sentence. Never a provider message or stack trace.
    message: z.string(),
    // Optional local deadline for a provider pause. It contains no provider body.
    retryAt: z.number().int().positive().optional(),
    textEpoch: TextEpoch.optional(),
    task: z.enum(["dictation", "writing", "practice"]).optional(),
    fallbackConfigured: z.boolean().optional(),
    // The provider's display name, only on provider_key_rejected, so the
    // app can say "Groq key not working". Never a provider message.
    provider: z.string().min(1).max(40).optional(),
    // Only on model_unavailable from a model on the person's own computer.
    localProblem: z.enum(LOCAL_PROBLEMS).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;
