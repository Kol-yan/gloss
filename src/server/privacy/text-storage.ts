import { DatabaseSync } from "node:sqlite";
import { getConfig } from "../config";
import { getDb } from "../db/connection";
import { runImmediate } from "../db/transaction";
import { clearLearnerSentenceResults, clearUnreadableSentenceResults } from "../sentence-cache";
import { clearLearnerFixDecisions, clearUnreadableFixDecisions } from "../sentence-cache/decisions";
import { textEpoch } from "./text-epoch";
export { textEpoch } from "./text-epoch";
import { cacheKeysForDb, replayHash } from "./replay-crypto";

// W3 step 0: readable-fragment lifetime and erasure coordination. Logs carry
// counts only, never learner text and never exception messages.
export const SUGGESTION_TEXT_TTL_MS = 24 * 60 * 60 * 1000;
// Dictation history is a local exception and remains until "Forget my texts".
export const ERASE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
export const ERASE_RETRY_MS = 60 * 1000;
export const VACUUM_CLAIM_TTL_MS = 2 * 60 * 1000;
export const CHECKPOINT_BUSY_TIMEOUT_MS = 250;

// Empty restored columns mark an erased suggestion fragment; meaning and ipa
// are wiped to NULL everywhere. Readers treat all-empty text columns with
// NULL meaning/ipa as "erased", never as content.
export const ERASED_TEXT = "";
export const ERASED_RESPONSE_JSON = "{}";

const SUGGESTION_WIPE_SET = `original = ?, replacement = ?, reason = ?, meaning = NULL, ipa = NULL`;
const SUGGESTION_WIPE_DIRTY = `(original != ? OR replacement != ? OR reason != ? OR meaning IS NOT NULL OR ipa IS NOT NULL)`;

export interface CheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export function isCheckpointClean(result: CheckpointResult): boolean {
  return result.busy === 0 && result.log === 0 && result.checkpointed === 0;
}

function checkpointOn(dbPath: string): CheckpointResult {
  if (dbPath === ":memory:") return { busy: 0, log: 0, checkpointed: 0 };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${CHECKPOINT_BUSY_TIMEOUT_MS}`);
    // A dedicated connection so the server never blocks on its own snapshot.
    const row = db
      .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
      .get() as unknown as CheckpointResult;
    return { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
  } finally {
    db.close();
  }
}

function nowIso(now: number = Date.now()): string {
  return new Date(now).toISOString();
}

// The single op sequence: every erasure inserts one row and fences on its id,
// so erasures in the same second still order uniquely.
function nextOp(db: DatabaseSync, kind: "forget" | "sweep" | "upgrade", at: string): number {
  const info = db
    .prepare("INSERT INTO erase_ops (kind, created_at) VALUES (?, ?)")
    .run(kind, at);
  return Number(info.lastInsertRowid);
}

function markErasePending(db: DatabaseSync, opId: number, at: string): void {
  db.prepare(
    `INSERT INTO erase_state (k, op_id, updated_at) VALUES ('physical_erase_pending', ?, ?)
     ON CONFLICT (k) DO UPDATE SET op_id = excluded.op_id, updated_at = excluded.updated_at`,
  ).run(opId, at);
}

function hasVacuumPending(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT 1 FROM erase_state WHERE k = 'vacuum_pending'").get() !== undefined
  );
}

// Checkpoint reconciliation: with a fully truncated journal and no pending
// one-shot VACUUM, every erase up to the pre-checkpoint fence is physically
// erased, so all bound requests flip to done together.
function reconcileCheckpoint(db: DatabaseSync, dbPath: string, now: number): boolean {
  const before = db
    .prepare("SELECT op_id FROM erase_state WHERE k = 'physical_erase_pending'")
    .get() as { op_id: number } | undefined;
  if (!before) return !hasVacuumPending(db);
  const result = checkpointOn(dbPath);
  if (!isCheckpointClean(result)) return false;
  return runImmediate(db, () => {
    if (hasVacuumPending(db)) return false;
    db.prepare("DELETE FROM erase_state WHERE k = 'physical_erase_pending' AND op_id <= ?").run(
      before.op_id,
    );
    db.prepare(
      `UPDATE erase_requests SET status = 'done', completed_at = ?
       WHERE status = 'pending' AND op_id <= ?`,
    ).run(nowIso(now), before.op_id);
    return true;
  });
}

export interface ForgetResult {
  epoch: number;
  operationId: number;
  status: "pending" | "done";
}

// "Forget my texts": bump the epoch, erase readable fragments, drop the
// learner's cached rows, and fence the physical erase with a unique op id in
// the same COMMIT. A crash between COMMIT and checkpoint keeps the duty.
export function forgetTexts(
  learnerId: string,
  db: DatabaseSync = getDb(),
  dbPath: string = getConfig().databasePath,
  now: number = Date.now(),
): ForgetResult {
  const at = nowIso(now);
  const outcome = runImmediate(db, () => {
    const row = db
      .prepare("SELECT text_epoch FROM learners WHERE id = ?")
      .get(learnerId) as { text_epoch: number } | undefined;
    if (!row) throw new Error("Unknown learner");
    const epoch = row.text_epoch + 1;
    db.prepare("UPDATE learners SET text_epoch = ? WHERE id = ?").run(epoch, learnerId);
    db.prepare(`UPDATE suggestions SET ${SUGGESTION_WIPE_SET} WHERE learner_id = ?`).run(
      ERASED_TEXT,
      ERASED_TEXT,
      ERASED_TEXT,
      learnerId,
    );
    db.prepare("UPDATE check_runs SET text_hash = ? WHERE learner_id = ?").run("", learnerId);
    db.prepare(
      "UPDATE detect_runs SET fingerprint = ?, response_json = NULL WHERE learner_id = ? AND status != 'ok'",
    ).run("", learnerId);
    db.prepare(
      "UPDATE detect_runs SET fingerprint = ?, response_json = ? WHERE learner_id = ? AND status = 'ok'",
    ).run("", ERASED_RESPONSE_JSON, learnerId);
    db.prepare("DELETE FROM dictation_history WHERE learner_id = ?").run(learnerId);
    // The learner's sentences behind accepted corrections go too, as in the
    // database copies (erase-copy.ts). A grammar point keeps its rule, short
    // phrase and progress, and gets a new example with the next mistake.
    db.prepare(
      "UPDATE mistake_events SET original = '', replacement = '', reason = '', context = NULL, span_start = NULL WHERE learner_id = ?",
    ).run(learnerId);
    db.prepare(
      "UPDATE grammar_points SET example_wrong = NULL, example_right = NULL, example_start = NULL WHERE learner_id = ?",
    ).run(learnerId);
    db.prepare("DELETE FROM grammar_rewrite_tasks WHERE learner_id = ?").run(learnerId);
    clearLearnerSentenceResults(learnerId, db);
    clearLearnerFixDecisions(learnerId, db);
    const opId = nextOp(db, "forget", at);
    const info = db
      .prepare(
        "INSERT INTO erase_requests (learner_id, op_id, requested_at, status) VALUES (?, ?, ?, 'pending')",
      )
      .run(learnerId, opId, at);
    markErasePending(db, opId, at);
    return { epoch, operationId: Number(info.lastInsertRowid) };
  });

  reconcileCheckpoint(db, dbPath, now);
  const status = db.prepare("SELECT status FROM erase_requests WHERE id = ? AND learner_id = ?")
    .get(outcome.operationId, learnerId)?.status;
  return { ...outcome, status: status === "done" ? "done" : "pending" };
}

export interface ForgetStatus {
  status: "pending" | "done";
  epoch: number;
}

// Scoped by learner; null when this learner has no such operation.
export function getForgetStatus(
  learnerId: string,
  operationId: number,
  db: DatabaseSync = getDb(),
  dbPath: string = getConfig().databasePath,
  now: number = Date.now(),
): ForgetStatus | null {
  const row = db
    .prepare("SELECT status FROM erase_requests WHERE id = ? AND learner_id = ?")
    .get(operationId, learnerId) as { status: string } | undefined;
  if (!row) return null;
  if (row.status === "done") return { status: "done", epoch: textEpoch(learnerId, db) };
  reconcileCheckpoint(db, dbPath, now);
  const current = db.prepare("SELECT status FROM erase_requests WHERE id = ? AND learner_id = ?")
    .get(operationId, learnerId);
  return { status: current?.status === "done" ? "done" : "pending", epoch: textEpoch(learnerId, db) };
}

export interface SweepResult {
  erased: boolean;
  checkpointClean: boolean;
}

// Idle/write-time sweep: erase expired readable fragments, then fence the
// physical erase exactly like forgetTexts does.
export function sweepExpiredText(
  db: DatabaseSync = getDb(),
  dbPath: string = getConfig().databasePath,
  now: number = Date.now(),
): SweepResult {
  const changed = runImmediate(db, () => {
    const fragments = sweepExpiredTextInner(db, now);
    if (fragments === 0) return false;
    markErasePending(db, nextOp(db, "sweep", nowIso(now)), nowIso(now));
    return true;
  });
  return { erased: changed, checkpointClean: reconcileCheckpoint(db, dbPath, now) };
}

// One-shot code upgrade after the 0038 migration (VACUUM cannot run inside a
// migration transaction and HMAC needs the key file). Stage 1 commits erase +
// hash conversion + pending markers atomically; stage 2 VACUUMs under a short
// claim and checkpoints to (0,0,0) before clearing vacuum_pending.
export function upgradeTextStorage(
  db: DatabaseSync = getDb(),
  dbPath: string = getConfig().databasePath,
  now: number = Date.now(),
): { stage: string } {
  const { kId } = cacheKeysForDb(db, dbPath);
  runImmediate(db, () => {
    // Rechecked under the write lock: a second starter waits here and then
    // sees the marker, so the HMAC conversion never runs twice.
    const done = db.prepare("SELECT 1 FROM erase_state WHERE k = 'hash_stage_done'").get();
    if (done) return;
    sweepExpiredTextInner(db, now);
    for (const table of ["check_runs", "detect_runs"] as const) {
      const column = table === "check_runs" ? "text_hash" : "fingerprint";
      const rows = db
        .prepare(`SELECT rowid AS id, ${column} AS value, created_at FROM ${table}`)
        .all() as { id: number; value: string; created_at: string }[];
      const cutoff = nowIso(now - SUGGESTION_TEXT_TTL_MS);
      for (const row of rows) {
        // No format sniffing: a stored SHA-256 and a converted HMAC are both
        // 64 hex chars. Double conversion is ruled out by hash_stage_done,
        // committed in this same transaction.
        if (row.value === "") continue;
        const next = row.created_at < cutoff ? "" : safeReplayHash(row.value, kId);
        db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(next, row.id);
      }
    }
    markErasePending(db, nextOp(db, "upgrade", nowIso(now)), nowIso(now));
    db.prepare(
      "INSERT INTO erase_state (k, updated_at) VALUES ('vacuum_pending', ?) ON CONFLICT (k) DO NOTHING",
    ).run(nowIso(now));
    db.prepare(
      "INSERT INTO erase_state (k, updated_at) VALUES ('hash_stage_done', ?) ON CONFLICT (k) DO NOTHING",
    ).run(nowIso(now));
  });
  claimAndVacuum(db, dbPath, now);
  reconcileCheckpoint(db, dbPath, now);
  return { stage: "ok" };
}

function safeReplayHash(value: string, kId: Buffer): string {
  try {
    return replayHash(value, kId);
  } catch {
    return "";
  }
}

function sweepExpiredTextInner(db: DatabaseSync, now: number): number {
  const cutoff = nowIso(now - SUGGESTION_TEXT_TTL_MS);
  const suggestions = db.prepare(`UPDATE suggestions SET ${SUGGESTION_WIPE_SET}
    WHERE check_run_id IN (SELECT id FROM check_runs WHERE created_at <= ?)
      AND ${SUGGESTION_WIPE_DIRTY}`)
    .run(ERASED_TEXT, ERASED_TEXT, ERASED_TEXT, cutoff, ERASED_TEXT, ERASED_TEXT, ERASED_TEXT);
  const proofread = db.prepare("UPDATE check_runs SET text_hash = '' WHERE created_at <= ? AND text_hash <> ''").run(cutoff);
  const detected = db.prepare("UPDATE detect_runs SET fingerprint = '' WHERE created_at <= ? AND fingerprint <> ''").run(cutoff);
  const replies = db.prepare(`UPDATE detect_runs SET response_json = ?
    WHERE created_at <= ? AND status = 'ok' AND response_json <> ?`)
    .run(ERASED_RESPONSE_JSON, cutoff, ERASED_RESPONSE_JSON);
  return Number(suggestions.changes) + Number(proofread.changes) + Number(detected.changes)
    + Number(replies.changes);
}

// Short claim so exactly one process VACUUMs; a stale claim is taken over by
// the retry timer without another restart. Removal is conditional on still
// holding the unique claim, and a failed VACUUM keeps vacuum_pending so the
// next attempt retries after the claim TTL.
export function claimAndVacuum(
  db: DatabaseSync,
  dbPath: string,
  now: number = Date.now(),
): boolean {
  if (!hasVacuumPending(db)) return true;
  const claim = `pid-${process.pid}-${now}-${Math.floor(Math.random() * 1e9)}`;
  const cutoff = nowIso(now - VACUUM_CLAIM_TTL_MS);
  const taken = db
    .prepare(
      `UPDATE erase_state SET claim = ?, claim_at = ? WHERE k = 'vacuum_pending'
       AND (claim IS NULL OR claim_at IS NULL OR claim_at < ?)`,
    )
    .run(claim, nowIso(now), cutoff);
  if (Number(taken.changes) !== 1) return false;
  if (dbPath !== ":memory:") {
    // VACUUM cannot run in a transaction and blocks its connection; it runs
    // here once at startup or on stale-claim takeover, never per request.
    try {
      db.exec("VACUUM");
    } catch {
      return false;
    }
  }
  if (!isCheckpointClean(checkpointOn(dbPath))) return false;
  const removed = db
    .prepare("DELETE FROM erase_state WHERE k = 'vacuum_pending' AND claim = ?")
    .run(claim);
  return Number(removed.changes) === 1;
}

// Startup entry: pending checkpoint first (before any request), then expiry,
// then the one-shot upgrade, then the timers: a 60s retry loop for pending
// checkpoints and stale VACUUM claims, and the 15min expiry sweep.
// Returns a stop function.
export function startTextStorage(
  db: DatabaseSync = getDb(),
  dbPath: string = getConfig().databasePath,
): () => void {
  reconcileCheckpoint(db, dbPath, Date.now());
  sweepExpiredText(db, dbPath, Date.now());
  upgradeTextStorage(db, dbPath);
  runImmediate(db, () => {
    if (clearUnreadableSentenceResults(db) + clearUnreadableFixDecisions(db) === 0) return;
    const now = nowIso();
    markErasePending(db, nextOp(db, "sweep", now), now);
  });
  reconcileCheckpoint(db, dbPath, Date.now());
  const pendingMinutes = (): number | null => {
    const pending = db
      .prepare("SELECT updated_at FROM erase_state WHERE k = 'physical_erase_pending'")
      .get() as { updated_at: string } | undefined;
    if (!pending) return null;
    return Math.floor((Date.now() - Date.parse(pending.updated_at)) / 60000);
  };
  const retry = setInterval(() => {
    try {
      reconcileCheckpoint(db, dbPath, Date.now());
      if (claimAndVacuum(db, dbPath)) reconcileCheckpoint(db, dbPath, Date.now());
      const minutes = pendingMinutes();
      if (minutes !== null && minutes >= 60) {
        console.error(`[gloss] text erase pending minutes=${minutes}`);
      }
    } catch {
      console.error("[gloss] text erase retry failed");
    }
  }, ERASE_RETRY_MS);
  const sweep = setInterval(() => {
    try {
      sweepExpiredText(db, dbPath);
      const minutes = pendingMinutes();
      if (minutes !== null && minutes >= 60) {
        console.error(`[gloss] text erase pending minutes=${minutes}`);
      }
    } catch {
      console.error("[gloss] text sweep failed");
    }
  }, ERASE_SWEEP_INTERVAL_MS);
  if (typeof retry.unref === "function") retry.unref();
  if (typeof sweep.unref === "function") sweep.unref();
  return () => {
    clearInterval(retry);
    clearInterval(sweep);
  };
}
