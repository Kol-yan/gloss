import { z } from "zod";
import { Expression, Familiarity } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { hashText, normalizeText } from "@/lib/text";
import { requireLearner } from "@/server/auth/request";
import { getDb, immediate, learnerScope } from "@/server/db";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { newId } from "@/server/ids";
import { scheduleAfterResponse } from "@/server/after-response";
import { fillSavedWordMeaning } from "@/server/learning/word-meaning";
import { addSavedWordToOpenRound } from "@/server/practice/sessions";
import { baseFormForSavedExpression } from "@/server/learning/priority/frequency-bands";
import { hasDisplayedMeaning } from "@/server/learning/words";
import { providerAccessForRequest } from "@/server/models/access";
import { replayHashForDb } from "@/server/privacy/replay-crypto";
import { HeldBackError } from "@/server/errors";
import { mustHoldBack } from "@/server/privacy/secret-filter";
import { sweepExpiredText, textEpoch } from "@/server/privacy/text-storage";
import { toExpression } from "@/server/practice/expressions";

// POST /api/expressions/capture saves a word or short phrase the learner
// selected on another site (the browser extension's "Add to gloss") to My
// words. It makes no model call and reserves no budget. Saving a word is
// neither help nor production, so no evidence event is recorded.
//
// The contract stays in this file until it is moved to src/shared/contracts.ts
// together with an extension client that imports it.
const MAX_CAPTURE_LENGTH = 80;
const MAX_MEANING_LENGTH = 200;
const MAX_SENTENCE_LENGTH = 200;
// A few hundred characters of JSON; anything far beyond that is not a capture.
const MAX_BODY_BYTES = 4_000;

const CaptureExpressionRequest = z.object({
  text: z.string(),
  // Optional short meaning typed by the learner. When supplied, it replaces a
  // meaning already stored for an existing expression.
  meaning: z.string().optional(),
  // The source sentence gives the learner's own context in My words.
  sentence: z.string().optional(),
  familiarity: Familiarity.optional(),
}).strict();

const CaptureExpressionResponse = z.object({
  expression: Expression,
  // False when the learner already had this word or phrase.
  created: z.boolean(),
});

// One line: NFC, every whitespace run collapsed to a space, trimmed.
function oneLine(value: string): string {
  return normalizeText(value).replace(/\s+/gu, " ").trim();
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: z.infer<typeof CaptureExpressionRequest>;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = CaptureExpressionRequest.parse(JSON.parse(raw));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    const submittedText = oneLine(input.text);
    const text = baseFormForSavedExpression(submittedText);
    const meaning = oneLine(input.meaning ?? "");
    const wholeSentence = oneLine(input.sentence ?? "");
    const sentence = mustHoldBack(learner.id, [wholeSentence]) ? "" : wholeSentence;
    if (!/\p{L}/u.test(submittedText) || submittedText.length > MAX_CAPTURE_LENGTH ||
      meaning.length > MAX_MEANING_LENGTH || wholeSentence.length > MAX_SENTENCE_LENGTH) {
      return jsonError("invalid_request");
    }
    if (mustHoldBack(learner.id, [submittedText, meaning])) throw new HeldBackError();
    const textHash = await hashText(text);
    const key = text.toLowerCase();
    const now = new Date().toISOString();

    const db = getDb();
    sweepExpiredText(db);
    const result = immediate((db) => {
      const scope = learnerScope(learner.id, db);
      // The same word in another case is the same entry in My words.
      const existing = scope.select("expressions", { orderBy: "created_at, id" })
        .find((row) => String(row.text).toLowerCase() === key);
      if (existing) {
        const existingMeaning = String(existing.meaning).trim();
        const existingSentence = String(existing.source_sentence ?? "").trim();
        const nextMeaning = meaning || existingMeaning;
        const nextSentence = existingSentence || sentence;
        if (nextMeaning !== existingMeaning || nextSentence !== existingSentence) {
          db.prepare("UPDATE expressions SET meaning = ?, source_sentence = ? WHERE id = ? AND learner_id = ?")
            .run(nextMeaning, nextSentence || null, String(existing.id), learner.id);
          return {
            expression: toExpression({ ...existing, meaning: nextMeaning }),
            created: false,
            shouldFillMeaning: !nextMeaning && nextSentence !== existingSentence,
          };
        }
        return { expression: toExpression(existing), created: false, shouldFillMeaning: false };
      }

      // Every expression belongs to an accepted suggestion of a check run. A
      // captured word gets both, marked with provider 'capture' and model
      // 'none', so the existing schema and practice flow apply unchanged.
      const runId = newId();
      const suggestionId = newId();
      const expressionId = newId();
      const familiarity = input.familiarity ?? "new";
      db.prepare(
        `INSERT INTO check_runs
           (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at, text_epoch)
         VALUES (?, ?, ?, ?, ?, 'capture', 'none', 'ok', ?, ?)`,
      ).run(runId, learner.id, newId(), replayHashForDb(textHash, db), text.length, now, textEpoch(learner.id, db));
      db.prepare(
        `INSERT INTO suggestions
           (id, check_run_id, learner_id, "start", "end", original, replacement, category, reason,
            meaning_change, meaning, status, decided_at)
         VALUES (?, ?, ?, 0, ?, ?, ?, 'expression', 'Saved from a web page.', 0, ?, 'accepted', ?)`,
      ).run(suggestionId, runId, learner.id, text.length, text, text, meaning || null, now);
      db.prepare(
        `INSERT INTO expressions
           (id, learner_id, suggestion_id, text, meaning, familiarity, next_practice_at, created_at, ipa, source_sentence)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
      ).run(expressionId, learner.id, suggestionId, text, meaning, familiarity, now, sentence || null);

      return {
        expression: { id: expressionId, text, meaning, ipa: null, familiarity },
        created: true,
        shouldFillMeaning: !meaning,
      };
    }, db);

    if (result.shouldFillMeaning && !hasDisplayedMeaning(result.expression.text, result.expression.meaning)) {
      try {
        const providerAccess = providerAccessForRequest(learner, request);
        scheduleAfterResponse(async () => {
          await fillSavedWordMeaning(learner.id, result.expression.id, { providerAccess });
          joinOpenRound(learner.id, result.expression.id);
        });
      } catch {
        // A BYOK save remains available when no usable visitor key is supplied.
      }
    }

    // A new word with a meaning joins the round that is already open; one
    // still waiting for its meaning joins when the meaning arrives.
    if (result.created && result.expression.meaning.trim()) joinOpenRound(learner.id, result.expression.id);

    return jsonOk(CaptureExpressionResponse.parse(result));
  } catch (error) {
    return errorResponse(error);
  }
}

// Saving never fails because of the open round; the word still comes first in
// the next one.
function joinOpenRound(learnerId: string, expressionId: string): void {
  try {
    addSavedWordToOpenRound(learnerId, expressionId);
  } catch {
    // Ignored on purpose.
  }
}
