// One adapter per benchmarked role. Each builds the request exactly as the
// app's service does (same prompt builder, JSON schema and role settings) and
// turns the model's answer into a score using the app's own parser.
import { z } from "zod";
import { normalizeText, splitSentences } from "@/lib/text";
import { buildCleanupMessages, DICTATION_CLEANUP_VERSION, DICTATION_JSON_SCHEMA, parseCleanup } from "@/server/dictation/service";
import { parseModelJson } from "@/server/models/json";
import { DICTATION_CLEANUP_ROLE, PRACTICE_GENERATION_ROLE, PRACTICE_QUALITY_ROLE, PRACTICE_OUTPUT_ROLE, PROOFREAD_ROLE } from "@/server/models/roles";
import {
  buildPoolMessages,
  inspectBundle,
  practicePoolSchema,
  PRACTICE_POOL_PROMPT_VERSION,
} from "@/server/practice/exercise-pool";
import {
  buildPracticeOutputMessages,
  parsePracticeOutput,
  PRACTICE_OUTPUT_JSON_SCHEMA,
  PRACTICE_OUTPUT_PROMPT_VERSION,
} from "@/server/practice/output-evaluation";
import { givesMeaningAway } from "@/server/practice/content-rules";
import { buildQualityMessages, parseQuality, practiceQualitySchema, type CheckedExercise } from "@/server/practice/quality-check";
import { curatedExampleFor } from "@/server/practice/senses";
import { revealsPhrase } from "@/server/practice/text";
import { buildPracticeFeedbackLines } from "@/server/practice/sessions";
import { resolveProofread } from "@/server/proofread/edits";
import { normalizeWord } from "@/server/learning/priority/intake";
import { starterSet } from "@/server/learning/starter";
import type { MyWord } from "@/server/learning/my-words";
import { buildProofreadMessages, PROOFREAD_PROMPT_VERSION, WORDS_PROMPT_VERSION } from "@/server/proofread/prompt";
import { parseProofreadOutput, PROOFREAD_JSON_SCHEMA, PROOFREAD_WORDS_JSON_SCHEMA } from "@/server/proofread/schema";
import { wordsAddedBy } from "@/server/proofread/word-offers";
import type { BenchRole, DictationItem, ItemFor, PracticeOutputItem, PracticePoolItem, ProofreadItem, RewriteItem, WordsItem } from "./datasets";
import {
  missingTerms,
  scoreDictation,
  scoreProofread,
  type DictationScore,
  type ProofreadScore,
  type RewriteScore,
  type WordsScore,
} from "./scorers";
import { onScreen, prepareScreen } from "./screen";
import type { ModelTier } from "@/server/models/access";
import type { RoleCall } from "./target";

export type RoleResult =
  | { role: "proofread"; valid: boolean; score: ProofreadScore | null; edits: string[]; improvements: number }
  | { role: "rewrite"; valid: boolean; score: RewriteScore | null; reason: string }
  | { role: "words"; valid: boolean; score: WordsScore | null; reason: string }
  | { role: "dictation"; valid: boolean; score: DictationScore | null; output: string | null; appAccepted: boolean }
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
  // What judging needs, started before the first paid call.
  prepare?(): Promise<void>;
  // `content` is null when the call itself failed.
  judge(item: ItemFor<R>, content: string | null): RoleResult | Promise<RoleResult>;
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

// The same request as `proofread`, judged on the wording suggestions a person
// gets to see. Answers of earlier builds, which have no `rewrites`, work too.
const rewrite: RoleAdapter<"rewrite"> = {
  role: "rewrite",
  promptVersion: PROOFREAD_PROMPT_VERSION,
  defaultTier: PROOFREAD_ROLE.tier,
  request: (item: RewriteItem, tier) => proofread.request({ ...item, group: "clean", errors: [] }, tier),
  prepare: prepareScreen,
  async judge(item: RewriteItem, content) {
    const output = content === null ? null : parseProofreadOutput(content);
    if (!output) return { role: "rewrite", valid: false, score: null, reason: "" };
    const resolved = resolveProofread(splitSentences(item.text), output, "check");
    const suggestions = await onScreen(item.text, resolved);
    const wording = suggestions.filter((suggestion) => suggestion.category !== "error");
    const whole = wording.find((suggestion) => suggestion.original === item.text);
    const taken = whole ? [whole] : wording;
    // A clearer version stays back while its sentence has an open correction.
    const waits = !whole && suggestions.length > wording.length
      && (await onScreen(item.text, resolved, (suggestion) => suggestion.category === "error"))
        .some((suggestion) => suggestion.original === item.text);
    const shownText = taken.length === 0 ? null : [...taken].sort((a, b) => b.start - a.start)
      .reduce((text, { start, end, replacement }) => text.slice(0, start) + replacement + text.slice(end), item.text);
    const offered = (output as { rewrites?: { rewritten: string }[] }).rewrites ?? [];
    return {
      role: "rewrite",
      valid: true,
      score: {
        shown: whole ? "rewrite" : taken.length > 0 ? "fragment" : "none",
        text: shownText,
        waits,
        falseErrors: suggestions.length - wording.length,
        lost: shownText === null ? [] : missingTerms(shownText, item.keep),
        refused: whole || waits ? [] : offered.map(({ rewritten }) => rewritten),
      },
      reason: taken[0]?.reason ?? "",
    };
  },
};

// The learner's words as the app has them, today's first.
function learnerWords(item: WordsItem): MyWord[] {
  return item.words.map((text, rank) => {
    const normalized = normalizeWord(text);
    const entry = starterSet().byText.get(normalized);
    return { id: normalized, text, normalized, meaning: entry?.definition ?? "", ipa: null, expressionId: null, mastered: false, rank };
  });
}

// The check of a text written by a learner who has words to learn.
const words: RoleAdapter<"words"> = {
  role: "words",
  promptVersion: `${PROOFREAD_PROMPT_VERSION}+${WORDS_PROMPT_VERSION}`,
  defaultTier: PROOFREAD_ROLE.tier,
  request(item: WordsItem, tier) {
    return {
      kind: "proofread",
      reservationRole: "proofread",
      tier,
      messages: buildProofreadMessages(splitSentences(item.text), "check", learnerWords(item)),
      jsonSchema: PROOFREAD_WORDS_JSON_SCHEMA,
      maxTokens: PROOFREAD_ROLE.maxTokens,
      temperature: PROOFREAD_ROLE.temperature,
    };
  },
  judge(item: WordsItem, content) {
    const output = content === null ? null : parseProofreadOutput(content);
    if (!output) return { role: "words", valid: false, score: null, reason: "" };
    const list = learnerWords(item);
    const bringing = resolveProofread(splitSentences(item.text), output, "check", list)
      .map((suggestion) => ({ suggestion, added: wordsAddedBy(suggestion.original, suggestion.replacement, list).map(({ text }) => text) }))
      .filter(({ added }) => added.length > 0);
    const used = [...new Set(bringing.flatMap(({ added }) => added))];
    const first = bringing[0]?.suggestion;
    return {
      role: "words",
      valid: true,
      score: {
        sentence: item.text,
        used,
        wrong: used.filter((word) => word !== item.word),
        text: first ? item.text.slice(0, first.start) + first.replacement + item.text.slice(first.end) : null,
        refused: (output.words ?? []).filter(({ word }) => !used.some((shown) => normalizeWord(shown) === normalizeWord(word)))
          .map(({ original, replacement }) => `${original} \u2192 ${replacement}`),
      },
      reason: first?.reason ?? "",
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
    const evaluation = content === null ? null : parsePracticeOutput(content, { ...item, response: item.answer });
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

function recordedTask({ recorded, meaning, expression }: PracticePoolItem): CheckedExercise | null {
  if (!recorded) return null;
  return {
    taskType: recorded.taskType, sentence: recorded.sentence, situation: recorded.situation ?? null, isWordOfDay: true,
    options: recorded.options ?? null, acceptedAnswers: recorded.acceptedAnswers ?? null, hintSteps: recorded.hints ?? [],
    answer: recorded.taskType === "meaning_recognition" ? meaning : expression,
  };
}

const practicePool: RoleAdapter<"practice-pool"> = {
  role: "practice-pool",
  promptVersion: PRACTICE_POOL_PROMPT_VERSION,
  defaultTier: PRACTICE_GENERATION_ROLE.tier,
  request(item: PracticePoolItem, tier) {
    const task = recordedTask(item);
    if (task) {
      return {
        kind: "practice",
        reservationRole: "practice_quality",
        tier,
        messages: buildQualityMessages({ target: item.expression, meaning: item.meaning, exercise: task }),
        jsonSchema: practiceQualitySchema(task, item.meaning),
        maxTokens: PRACTICE_QUALITY_ROLE.maxTokens,
        temperature: PRACTICE_QUALITY_ROLE.temperature,
        reasoningEffort: PRACTICE_QUALITY_ROLE.reasoningEffort,
      };
    }
    return {
      kind: "practice",
      reservationRole: "practice_pool",
      tier,
      messages: buildPoolMessages({ expression: item.expression, meaning: item.meaning, rung: item.rung, recentSentences: [], nonce: item.id }),
      jsonSchema: practicePoolSchema(item.rung, item.expression),
      maxTokens: PRACTICE_GENERATION_ROLE.maxTokens,
      temperature: PRACTICE_GENERATION_ROLE.temperature,
      reasoningEffort: PRACTICE_GENERATION_ROLE.reasoningEffort,
    };
  },
  judge(item: PracticePoolItem, content) {
    if (content === null) return { role: "practice-pool", valid: false, accepted: [], rejected: [] };
    const task = recordedTask(item);
    if (task) {
      const verdict = parseQuality(content, task, item.meaning);
      // The app's own rules come before the model's check, for the same tasks.
      const explains = task.taskType !== "definition_match" && givesMeaningAway(task.sentence, item.expression, item.meaning);
      const reveals = task.taskType !== "meaning_recognition" && revealsPhrase(`${task.sentence.replace("___", ",")} ${task.situation ?? ""}`, item.expression);
      const shown = verdict?.reasons.length === 0 && !explains && !reveals;
      const { sentence, situation, options, expected } = item.recorded!;
      const right = verdict !== null && shown === (expected === "show");
      return {
        role: "practice-pool",
        valid: verdict !== null,
        accepted: right ? [{ rung: item.rung, sentence: sentence || (situation ?? ""), senseContext: "", options: options ?? null, answer: task.answer, hint: "", example: "" }] : [],
        rejected: verdict === null || right ? [] : [{
          reason: shown ? "wrongly_shown" : `wrongly_dropped (${verdict.reasons.join(" ")})`, rung: item.rung, text: sentence || (situation ?? ""),
        }],
      };
    }
    const { bundle, accepted, rejections } = inspectBundle(content, item.expression, item.meaning, new Set(), item.rung);
    const raw = (parseModelJson(content) as { exercises?: unknown[] } | undefined)?.exercises ?? [];
    return {
      role: "practice-pool",
      valid: bundle !== null,
      accepted: accepted.map(({ rung, sentence, senseContext, options, answer, hint, example }) =>
        ({ rung, sentence, senseContext: senseContext ?? "", options, answer, hint, example })),
      rejected: rejections.map(({ index, reason }) => {
        const exercise = raw[index] as { rung?: unknown } | undefined;
        return { reason, rung: typeof exercise?.rung === "number" ? exercise.rung : item.rung, text: JSON.stringify(exercise ?? null) };
      }),
    };
  },
};

export const ADAPTERS: { [R in BenchRole]: RoleAdapter<R> } = {
  proofread, rewrite, words, dictation, "practice-output": practiceOutput, "practice-pool": practicePool,
};
