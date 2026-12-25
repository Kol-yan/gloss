import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Suggestion } from "../../shared/contracts";
import { isSentenceRewrite } from "../../shared/writing/check-pipeline";
import { normalizeText, plainSpaces, type Sentence } from "../../shared/writing/text";
import { getDb, immediate } from "../db";
import { RateLimitedError } from "../errors";
import { cacheKeysForDb } from "../privacy/replay-crypto";
import { requireTextEpoch, textEpoch } from "../privacy/text-epoch";

const DISMISSALS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
// "Not now" on a word the learner is learning rests that word for this long,
// in every text: the same offer must not come back after an edit.
export const WORD_DISMISSAL_REST_DAYS = 30;
const restStart = (now: Date) => new Date(now.getTime() - WORD_DISMISSAL_REST_DAYS * 24 * 60 * MINUTE_MS).toISOString();

function wordDecisionKey(kId: Buffer, learnerId: string, word: string): string {
  return createHmac("sha256", kId).update(JSON.stringify(["gloss word decision v1", learnerId, word])).digest("hex");
}

/** The words the learner did not dismiss lately. */
export function withoutDismissedWords<T extends { normalized: string }>(
  db: DatabaseSync, learnerId: string, words: readonly T[], now: Date,
): T[] {
  if (!words.length) return [];
  const { kId } = cacheKeysForDb(db);
  const lookup = db.prepare(`SELECT 1 FROM fix_decisions
    WHERE learner_id = ? AND decision_key = ? AND key_generation = ? AND created_at > ?`);
  const current = generation(db);
  return words.filter((word) => !lookup.get(learnerId, wordDecisionKey(kId, learnerId, word.normalized), current, restStart(now)));
}

function generation(db: DatabaseSync): string {
  return createHmac("sha256", cacheKeysForDb(db).kId).update("gloss fix decision generation v1").digest("hex");
}

export function decisionsRevision(learnerId: string, db: DatabaseSync): number {
  return Number(db.prepare("SELECT decisions_revision FROM learners WHERE id = ? AND deleted_at IS NULL")
    .get(learnerId)?.decisions_revision ?? 0);
}

export function readDismissed(learnerId: string, since: number, db: DatabaseSync = getDb()) {
  return immediate((tx) => {
    const epoch = textEpoch(learnerId, tx);
    const revision = decisionsRevision(learnerId, tx);
    const keys = tx.prepare(`SELECT decision_key FROM fix_decisions
      WHERE learner_id = ? AND revision > ? AND key_generation = ? ORDER BY revision`)
      .all(learnerId, since, generation(tx)).map((row) => String(row.decision_key));
    return { textEpoch: epoch, decisionsRevision: revision, keys };
  }, db);
}

export function dismissFix(
  learnerId: string, key: string, knownEpoch: number, db: DatabaseSync = getDb(), now = new Date(),
) {
  return immediate((tx) => {
    const epoch = requireTextEpoch(learnerId, knownEpoch, tx);
    const recent = tx.prepare("SELECT accepted_at FROM fix_decision_rate WHERE learner_id = ?").get(learnerId);
    const at = now.getTime();
    const times: number[] = recent ? JSON.parse(String(recent.accepted_at)) : [];
    const current = times.filter((time) => time > at - MINUTE_MS);
    if (current.length >= DISMISSALS_PER_MINUTE) throw new RateLimitedError(current[0] + MINUTE_MS - at);
    current.push(at);
    tx.prepare(`INSERT INTO fix_decision_rate (learner_id, accepted_at) VALUES (?, ?)
      ON CONFLICT (learner_id) DO UPDATE SET accepted_at = excluded.accepted_at`).run(learnerId, JSON.stringify(current));

    const revision = decisionsRevision(learnerId, tx);
    const inserted = tx.prepare(`INSERT INTO fix_decisions (learner_id, decision_key, revision, created_at, key_generation)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (learner_id, decision_key) DO UPDATE
        SET revision = excluded.revision, created_at = excluded.created_at WHERE fix_decisions.created_at <= ?`)
      .run(learnerId, key, revision + 1, now.toISOString(), generation(tx), restStart(now));
    const next = revision + Number(inserted.changes);
    if (next !== revision) tx.prepare("UPDATE learners SET decisions_revision = ? WHERE id = ?").run(next, learnerId);
    return { textEpoch: epoch, decisionsRevision: next, keys: [key] };
  }, db);
}

export function filterDismissedFixes(
  db: DatabaseSync, learnerId: string, sentences: readonly Sentence[], suggestions: readonly Suggestion[],
  now = new Date(),
): Suggestion[] {
  if (!suggestions.length) return [];
  const { kId } = cacheKeysForDb(db);
  const currentGeneration = generation(db);
  const lookup = db.prepare("SELECT 1 FROM fix_decisions WHERE learner_id = ? AND decision_key = ? AND key_generation = ?");
  const restingWord = db.prepare(`SELECT 1 FROM fix_decisions
    WHERE learner_id = ? AND decision_key = ? AND key_generation = ? AND created_at > ?`);
  return suggestions.flatMap((fix) => {
    if (fix.origin === "learning" && fix.word) {
      const decisionKey = wordDecisionKey(kId, learnerId, fix.word.text);
      return restingWord.get(learnerId, decisionKey, currentGeneration, restStart(now)) ? [] : [{ ...fix, decisionKey }];
    }
    const sentence = sentences.find(({ start, end }) => fix.start >= start && fix.end <= end);
    if (!sentence) return [fix];
    // A dismissed rewrite means "leave this sentence as it is", so the key
    // has no wording: another model's version of it stays away too.
    const decisionKey = createHmac("sha256", kId).update(JSON.stringify(isSentenceRewrite(fix, sentence)
      ? ["gloss rewrite decision v1", learnerId, plainSpaces(normalizeText(sentence.text))]
      : [
        "gloss fix decision v1", learnerId, plainSpaces(normalizeText(sentence.text)),
        fix.category, plainSpaces(normalizeText(fix.original)), normalizeText(fix.replacement),
      ])).digest("hex");
    // An in-session derived fix can still carry the key of the original
    // fix. Honor that action while assigning the derived sentence its key.
    const keys = fix.decisionKey && fix.decisionKey !== decisionKey ? [decisionKey, fix.decisionKey] : [decisionKey];
    return keys.some((key) => lookup.get(learnerId, key, currentGeneration)) ? [] : [{ ...fix, decisionKey }];
  });
}

export function clearLearnerFixDecisions(learnerId: string, db: DatabaseSync): void {
  db.prepare("DELETE FROM fix_decisions WHERE learner_id = ?").run(learnerId);
  db.prepare("DELETE FROM fix_decision_rate WHERE learner_id = ?").run(learnerId);
}

export function clearUnreadableFixDecisions(db: DatabaseSync): number {
  return Number(db.prepare("DELETE FROM fix_decisions WHERE key_generation <> ?").run(generation(db)).changes);
}
