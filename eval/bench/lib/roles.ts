// One adapter per benchmarked role. Each builds the request exactly as the
// app's service does (same prompt builder, JSON schema and role settings) and
// turns the model's answer into a score using the app's own parser.
import { z } from "zod";
import { normalizeText, splitSentences } from "@/lib/text";
import { buildCleanupMessages, DICTATION_CLEANUP_VERSION, DICTATION_JSON_SCHEMA, parseCleanup } from "@/server/dictation/service";
import { parseModelJson } from "@/server/models/json";
import { DICTATION_CLEANUP_ROLE, EVALUATE_ATTEMPT_ROLE, PRACTICE_GENERATION_ROLE, PRACTICE_OUTPUT_ROLE, PROOFREAD_ROLE } from "@/server/models/roles";
import {
  buildEvaluationMessages,
  computeVerdict,
  EVALUATION_JSON_SCHEMA,
  EVALUATION_PROMPT_VERSION,
  parseEvaluation,
} from "@/server/practice/evaluation";
import {
  buildPoolMessages,
  inspectBundle,
  PRACTICE_POOL_JSON_SCHEMA,
  PRACTICE_POOL_PROMPT_VERSION,
} from "@/server/practice/exercise-pool";
import {
  buildPracticeOutputMessages,
  parsePracticeOutput,
  PRACTICE_OUTPUT_JSON_SCHEMA,
  PRACTICE_OUTPUT_PROMPT_VERSION,
} from "@/server/practice/output-evaluation";
import { curatedExampleFor } from "@/server/practice/senses";
import { buildPracticeFeedbackLines } from "@/server/practice/sessions";
import { resolveProofread } from "@/server/proofread/edits";
import { buildProofreadMessages, PROOFREAD_PROMPT_VERSION } from "@/server/proofread/prompt";
import { parseProofreadOutput, PROOFREAD_JSON_SCHEMA } from "@/server/proofread/schema";
import type { BenchRole, DictationItem, EvaluationItem, ItemFor, PracticeOutputItem, PracticePoolItem, ProofreadItem } from "./datasets";
import {
  scoreDictation,
  scoreEvaluation,
  scoreProofread,
  type DictationScore,
  type EvaluationScore,
  type JudgedVerdict,
  type ProofreadScore,
} from "./scorers";
import type { ModelTier } from "@/server/models/access";
import type { RoleCall } from "./target";

export type RoleResult =
  | { role: "proofread"; valid: boolean; score: ProofreadScore | null; edits: string[]; improvements: number }
  | { role: "dictation"; valid: boolean; score: DictationScore | null; output: string | null; appAccepted: boolean }
  | { role: "evaluation"; valid: boolean; score: EvaluationScore; verdict: JudgedVerdict | null }
  | { role: "practice-output"; valid: boolean; acceptable: boolean; card: LearnerCard | null }
  | { role: "practice-pool"; valid: boolean; accepted: PoolExerciseText[]; rejected: PoolRejectedText[] };

// What the learner reads after answering, with nothing shortened.
export interface LearnerCard {
  verdict: "pass" | "almost" | "fail";
  feedback: string;
  gotIt: string;
  fix: string;
  polish: string;
  example: string;
}

export interface PoolExerciseText {
  rung: number; sentence: string; senseContext: string; options: string[] | null; answer: string; hint: string; example: string;
}
export interface PoolRejectedText { reason: string; rung: number | null; text: string }

export interface RoleAdapter<R extends BenchRole> {
  role: R;
  promptVersion: string;
  defaultTier: ModelTier;
  // Null when the app answers this item without a model.
  request(item: ItemFor<R>, tier: ModelTier): RoleCall | null;
  // `content` is null when the call itself failed.
  judge(item: ItemFor<R>, content: string | null): RoleResult;
}

const proofread: RoleAdapter<"proofread"> = {
  role: "proofread",
  promptVersion: PROOFREAD_PROMPT_VERSION,
  defaultTier: PROOFREAD_ROLE.tier,
  request(item: ProofreadItem, tier) {
    return {
      kind: "proofread",
      reservationRole: "proofread",
      tier,
      messages: buildProofreadMessages(splitSentences(normalizeText(item.text)), "check"),
      jsonSchema: PROOFREAD_JSON_SCHEMA,
      maxTokens: PROOFREAD_ROLE.maxTokens,
      temperature: PROOFREAD_ROLE.temperature,
    };
  },
  judge(item: ProofreadItem, content) {
    const output = content === null ? null : parseProofreadOutput(content);
    if (!output) return { role: "proofread", valid: false, score: null, edits: [], improvements: 0 };
    const text = normalizeText(item.text);
    const suggestions = resolveProofread(splitSentences(text), output, "check");
    const errors = suggestions.filter((suggestion) => suggestion.category === "error");
    return {
      role: "proofread",
      valid: true,
      score: scoreProofread(text, item.errors, errors),
      edits: errors.map((edit) => `${edit.original} → ${edit.replacement}`),
      improvements: suggestions.length - errors.length,
    };
  },
};

const Cleaned = z.object({ text: z.string() });

const dictation: RoleAdapter<"dictation"> = {
  role: "dictation",
  promptVersion: DICTATION_CLEANUP_VERSION,
  defaultTier: DICTATION_CLEANUP_ROLE.tier,
  request(item: DictationItem, tier) {
    return {
      kind: "proofread",
      reservationRole: "dictation_cleanup",
      tier,
      messages: buildCleanupMessages(item.transcript),
      jsonSchema: DICTATION_JSON_SCHEMA,
      maxTokens: DICTATION_CLEANUP_ROLE.maxTokens,
      temperature: DICTATION_CLEANUP_ROLE.temperature,
    };
  },
  judge(item: DictationItem, content) {
    // Scored on what the model wrote, even when the app would reject it; the
    // app's own verdict is kept separately as `appAccepted`.
    const parsed = content === null ? null : Cleaned.safeParse(parseModelJson(content));
    const output = parsed?.success ? parsed.data.text.trim() : null;
    if (output === null || output === "") {
      return { role: "dictation", valid: false, score: null, output: null, appAccepted: false };
    }
    return {
      role: "dictation",
      valid: true,
      score: scoreDictation({ ...item, output }),
      output,
      appAccepted: content !== null && parseCleanup(content, item.transcript) !== null,
    };
  },
};

const evaluation: RoleAdapter<"evaluation"> = {
  role: "evaluation",
  promptVersion: EVALUATION_PROMPT_VERSION,
  defaultTier: EVALUATE_ATTEMPT_ROLE.tier,
  request(item: EvaluationItem, tier) {
    return {
      kind: "evaluate",
      reservationRole: "evaluate_attempt",
      tier,
      messages: buildEvaluationMessages(item),
      jsonSchema: EVALUATION_JSON_SCHEMA,
      maxTokens: EVALUATE_ATTEMPT_ROLE.maxTokens,
      temperature: EVALUATE_ATTEMPT_ROLE.temperature,
      reasoningEffort: EVALUATE_ATTEMPT_ROLE.reasoningEffort,
    };
  },
  judge(item: EvaluationItem, content) {
    const raw = content === null ? null : parseEvaluation(content);
    const verdict = raw ? computeVerdict(raw) : null;
    return { role: "evaluation", valid: raw !== null, score: scoreEvaluation(item, verdict), verdict };
  },
};

const practiceOutput: RoleAdapter<"practice-output"> = {
  role: "practice-output",
  promptVersion: PRACTICE_OUTPUT_PROMPT_VERSION,
  defaultTier: PRACTICE_OUTPUT_ROLE.tier,
  request(item: PracticeOutputItem, tier) {
    if (item.group === "dont-know") return null;
    return {
      kind: "evaluate",
      reservationRole: "practice_output",
      tier,
      messages: buildPracticeOutputMessages({ ...item, response: item.answer }),
      jsonSchema: PRACTICE_OUTPUT_JSON_SCHEMA,
      maxTokens: PRACTICE_OUTPUT_ROLE.maxTokens,
      temperature: PRACTICE_OUTPUT_ROLE.temperature,
      reasoningEffort: PRACTICE_OUTPUT_ROLE.reasoningEffort,
    };
  },
  judge(item: PracticeOutputItem, content) {
    const curated = curatedExampleFor(item.target, item.meaning) ?? "";
    if (item.group === "dont-know") {
      return {
        role: "practice-output", valid: true, acceptable: true,
        card: { verdict: "fail", feedback: "", gotIt: "", fix: "", polish: "", example: curated },
      };
    }
    const evaluation = content === null ? null : parsePracticeOutput(content, item.taskType);
    if (!evaluation || evaluation.verdict === "unavailable") {
      return { role: "practice-output", valid: false, acceptable: false, card: null };
    }
    const lines = buildPracticeFeedbackLines({
      ...evaluation, correct: evaluation.verdict !== "fail", yourAnswer: item.answer, taskType: item.taskType,
    });
    const line = (label: string) => lines.find((entry) => entry.label === label)?.text ?? "";
    return {
      role: "practice-output",
      valid: true,
      acceptable: item.acceptable.includes(evaluation.verdict),
      card: {
        verdict: evaluation.verdict, feedback: evaluation.feedback,
        gotIt: line("Got it"), fix: line("Fix"), polish: line("Polish"), example: evaluation.example || curated,
      },
    };
  },
};

const practicePool: RoleAdapter<"practice-pool"> = {
  role: "practice-pool",
  promptVersion: PRACTICE_POOL_PROMPT_VERSION,
  defaultTier: PRACTICE_GENERATION_ROLE.tier,
  request(item: PracticePoolItem, tier) {
    return {
      kind: "practice",
      reservationRole: "practice_pool",
      tier,
      messages: buildPoolMessages({ expression: item.expression, meaning: item.meaning, recentSentences: [], nonce: item.id }),
      jsonSchema: PRACTICE_POOL_JSON_SCHEMA,
      maxTokens: PRACTICE_GENERATION_ROLE.maxTokens,
      temperature: PRACTICE_GENERATION_ROLE.temperature,
    };
  },
  judge(item: PracticePoolItem, content) {
    if (content === null) return { role: "practice-pool", valid: false, accepted: [], rejected: [] };
    const { bundle, accepted, rejections } = inspectBundle(content, item.expression, item.meaning, new Set());
    const raw = (parseModelJson(content) as { exercises?: unknown[] } | undefined)?.exercises ?? [];
    return {
      role: "practice-pool",
      valid: bundle !== null,
      accepted: accepted.map(({ rung, sentence, senseContext, options, answer, hint, example }) =>
        ({ rung, sentence, senseContext: senseContext ?? "", options, answer, hint, example })),
      rejected: rejections.map(({ index, reason }) => {
        const exercise = raw[index] as { rung?: unknown } | undefined;
        return { reason, rung: typeof exercise?.rung === "number" ? exercise.rung : null, text: JSON.stringify(exercise ?? null) };
      }),
    };
  },
};

export const ADAPTERS: { [R in BenchRole]: RoleAdapter<R> } = {
  proofread, dictation, evaluation, "practice-output": practiceOutput, "practice-pool": practicePool,
};
