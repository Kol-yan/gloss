import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "@/server/db";
import {
  claimAndVacuum, ERASE_RETRY_MS, ERASE_SWEEP_INTERVAL_MS, forgetTexts, getForgetStatus,
  startTextStorage, SUGGESTION_TEXT_TTL_MS, sweepExpiredText, textEpoch, upgradeTextStorage,
} from "@/server/privacy/text-storage";
import { cacheKeysForDb, isReplayHash, replayHash, replayHashForDb } from "@/server/privacy/replay-crypto";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

const MARKER = "MarkerAlephSevenRawBytesCheckXQZ9";

function insertCheckRun(
  db: TempDb["db"],
  learnerId: string,
  textHash: string,
  createdAt: string,
): string {
  const id = randomBytes(8).toString("hex");
  db.prepare(
    `INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length,
     provider, model, status, created_at, text_epoch)
     VALUES (?, ?, ?, ?, ?, 'mock', 'mock-model', 'ok', ?, 0)`,
  ).run(id, learnerId, `req-${id}`, textHash, 42, createdAt);
  return id;
}

function insertSuggestion(db: TempDb["db"], learnerId: string, runId: string, text: string): void {
  db.prepare(
    `INSERT INTO suggestions (id, check_run_id, learner_id, "start", "end",
     original, replacement, category, reason, meaning, ipa)
     VALUES (?, ?, ?, 0, 5, ?, ?, 'error', ?, 'a cold', '/kold/')`,
  ).run(randomBytes(8).toString("hex"), runId, learnerId, text, text, text);
}

function insertDetectRun(
  db: TempDb["db"],
  learnerId: string,
  fingerprint: string,
  createdAt: string,
): void {
  const id = randomBytes(8).toString("hex");
  db.prepare(
    `INSERT INTO detect_runs (id, learner_id, request_id, fingerprint, provider,
     model, status, response_json, created_at, text_epoch)
     VALUES (?, ?, ?, ?, 'mock', 'mock-model', 'ok', ?, ?, 0)`,
  ).run(id, learnerId, `det-${id}`, fingerprint, `{"echo": "${MARKER}"}`, createdAt);
}

function fileBytes(dbPath: string): Buffer {
  return readFileSync(dbPath);
}

function containsTextBytes(dbPath: string, marker: string): boolean {
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].some((name) =>
    existsSync(name) && fileBytes(name).includes(Buffer.from(marker)));
}

describe("text erasure storage", () => {
  it("opens databases with secure_delete enabled", () => {
    temp = createTempDb();
    expect(temp.db.prepare("PRAGMA secure_delete").get()).toMatchObject({ secure_delete: 1 });
  });

  it("derives stable keys per database, ephemeral for in-memory handles", () => {
    temp = createTempDb();
    const sha = "ab".repeat(32);
    const first = cacheKeysForDb(temp.db, temp.path);
    expect(cacheKeysForDb(temp.db, temp.path).kId.equals(first.kId)).toBe(true);
    expect(replayHashForDb(sha, temp.db)).toBe(replayHash(sha, first.kId));
    const mem = new DatabaseSync(":memory:");
    try {
      const a = cacheKeysForDb(mem);
      const b = cacheKeysForDb(mem);
      expect(a.kId.equals(b.kId)).toBe(true);
      expect(a.keyPath).toBe(":memory:");
    } finally {
      mem.close();
    }
  });

  it("forgetTexts bumps the epoch, clears fields and leaves no raw bytes", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const runId = insertCheckRun(temp.db, learnerId, "cd".repeat(32), new Date().toISOString());
    insertSuggestion(temp.db, learnerId, runId, MARKER);
    insertDetectRun(temp.db, learnerId, "ef".repeat(32), new Date().toISOString());

    const first = forgetTexts(learnerId, temp.db, temp.path);
    expect(first.epoch).toBe(1);
    expect(first.status).toBe("done");
    const second = forgetTexts(learnerId, temp.db, temp.path);
    expect(second.epoch).toBe(2);
    // Unique op fence: two erases in the same second get distinct operations.
    expect(second.operationId).not.toBe(first.operationId);

    expect(textEpoch(learnerId, temp.db)).toBe(2);
    expect(getForgetStatus(learnerId, first.operationId, temp.db, temp.path)?.status).toBe("done");
    // Scoped by learner: unknown operations and other learners read as null.
    expect(getForgetStatus(learnerId, 999999, temp.db, temp.path)).toBeNull();
    const otherId = insertLearner(temp.db);
    expect(getForgetStatus(otherId, first.operationId, temp.db, temp.path)).toBeNull();
    expect(
      temp.db.prepare("SELECT text_hash FROM check_runs WHERE id = ?").get(runId),
    ).toMatchObject({ text_hash: "" });
    const wiped = temp.db.prepare(
      "SELECT original, replacement, reason, meaning, ipa FROM suggestions WHERE check_run_id = ?",
    ).get(runId) as Record<string, string | null>;
    expect(wiped).toMatchObject({ original: "", replacement: "", reason: "", meaning: null, ipa: null });

    temp.db.close();
    // A second connection sees the same file the sweeper checkpoints.
    const reopened = openDatabase(temp.path);
    reopened.close();
    expect(fileBytes(temp.path).includes(Buffer.from(MARKER))).toBe(false);
  });

  it("sweepExpiredText erases only fragments past the 24h lifetime", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const oldAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const freshAt = new Date().toISOString();
    const oldRun = insertCheckRun(temp.db, learnerId, "aa".repeat(32), oldAt);
    insertSuggestion(temp.db, learnerId, oldRun, MARKER);
    const freshRun = insertCheckRun(temp.db, learnerId, "bb".repeat(32), freshAt);
    insertSuggestion(temp.db, learnerId, freshRun, "fresh visible text");

    const result = sweepExpiredText(temp.db, temp.path);
    expect(result.erased).toBe(true);
    expect(result.checkpointClean).toBe(true);
    const oldRow = temp.db.prepare("SELECT original FROM suggestions WHERE check_run_id = ?").get(oldRun) as { original: string };
    expect(oldRow.original).toBe("");
    const freshRow = temp.db.prepare("SELECT original FROM suggestions WHERE check_run_id = ?").get(freshRun) as { original: string };
    expect(freshRow.original).toBe("fresh visible text");

    temp.db.close();
    expect(fileBytes(temp.path).includes(Buffer.from(MARKER))).toBe(false);
  });

  it("a stale vacuum claim is taken over without another restart", () => {
    temp = createTempDb();
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    temp.db.prepare(
      "INSERT INTO erase_state (k, claim, claim_at, updated_at) VALUES ('vacuum_pending', 'pid-1-0', ?, ?)",
    ).run(stale, stale);
    expect(claimAndVacuum(temp.db, temp.path)).toBe(true);
    expect(
      temp.db.prepare("SELECT 1 FROM erase_state WHERE k = 'vacuum_pending'").get(),
    ).toBeUndefined();
  });

  it("a live vacuum claim blocks a second worker", () => {
    temp = createTempDb();
    const at = new Date().toISOString();
    temp.db.prepare(
      "INSERT INTO erase_state (k, claim, claim_at, updated_at) VALUES ('vacuum_pending', 'pid-9-9', ?, ?)",
    ).run(at, at);
    expect(claimAndVacuum(temp.db, temp.path)).toBe(false);
  });

  it("upgradeTextStorage converts young hashes to HMAC and drops old ones", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const youngSha = "12".repeat(32);
    const youngAt = new Date().toISOString();
    const youngRun = insertCheckRun(temp.db, learnerId, youngSha, youngAt);
    const oldRun = insertCheckRun(
      temp.db,
      learnerId,
      "34".repeat(32),
      new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    );
    const { kId } = cacheKeysForDb(temp.db, temp.path);

    upgradeTextStorage(temp.db, temp.path);

    const young = temp.db.prepare("SELECT text_hash FROM check_runs WHERE id = ?").get(youngRun) as { text_hash: string };
    expect(young.text_hash).toBe(replayHash(youngSha, kId));
    const old = temp.db.prepare("SELECT text_hash FROM check_runs WHERE id = ?").get(oldRun) as { text_hash: string };
    expect(old.text_hash).toBe("");
  });

  it("keeps all outstanding erase operations pending across restart until a busy reader releases the WAL", () => {
    vi.useFakeTimers();
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    upgradeTextStorage(temp.db, temp.path);
    const now = new Date().toISOString();
    const runId = insertCheckRun(temp.db, learnerId, "89".repeat(32), now);
    insertSuggestion(temp.db, learnerId, runId, MARKER.repeat(240));
    insertDetectRun(temp.db, learnerId, "ab".repeat(32), now);
    const reader = new DatabaseSync(temp.path);
    let restarted: DatabaseSync | undefined;
    let stop: (() => void) | undefined;
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT original FROM suggestions WHERE check_run_id = ?").get(runId);
      const first = forgetTexts(learnerId, temp.db, temp.path);
      const second = forgetTexts(learnerId, temp.db, temp.path);
      expect(first.status).toBe("pending");
      expect(second.status).toBe("pending");
      expect(second.operationId).toBeGreaterThan(first.operationId);
      expect(containsTextBytes(temp.path, MARKER)).toBe(true);
      temp.db.close();
      restarted = openDatabase(temp.path);
      stop = startTextStorage(restarted, temp.path);
      expect(getForgetStatus(learnerId, first.operationId, restarted, temp.path)?.status).toBe("pending");

      reader.exec("COMMIT");
      vi.advanceTimersByTime(ERASE_RETRY_MS);
      expect(restarted.prepare("SELECT status FROM erase_requests ORDER BY id").all()).toEqual([
        { status: "done" }, { status: "done" },
      ]);
      for (const marker of [MARKER, "89".repeat(32), "ab".repeat(32)]) {
        expect(containsTextBytes(temp.path, marker)).toBe(false);
      }
    } finally {
      stop?.();
      restarted?.close();
      reader.close();
      vi.useRealTimers();
    }
  });

  it("expires readable text on an idle server and removes remnants left by the old schema", () => {
    vi.useFakeTimers();
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const historical = "HistoryMarkerLeftInOldFreePagesQ8";
    const at = new Date(Date.now() - SUGGESTION_TEXT_TTL_MS + 60_000).toISOString();
    temp.db.exec("PRAGMA secure_delete = OFF");
    const run = insertCheckRun(temp.db, learner, "bc".repeat(32), at);
    insertSuggestion(temp.db, learner, run, historical.repeat(240));
    temp.db.prepare("DELETE FROM suggestions WHERE check_run_id = ?").run(run);
    insertSuggestion(temp.db, learner, run, MARKER);
    temp.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(containsTextBytes(temp.path, historical)).toBe(true);
    temp.db.exec("PRAGMA secure_delete = ON");
    const stop = startTextStorage(temp.db, temp.path);
    try {
      expect(containsTextBytes(temp.path, historical)).toBe(false);
      expect(containsTextBytes(temp.path, MARKER)).toBe(true);
      vi.advanceTimersByTime(ERASE_SWEEP_INTERVAL_MS);
      expect(containsTextBytes(temp.path, MARKER)).toBe(false);
      expect(temp.db.prepare("SELECT original FROM suggestions WHERE check_run_id = ?").get(run)).toEqual({ original: "" });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
});
