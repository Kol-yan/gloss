import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as exportDictationHistory } from "@/app/api/ai-settings/dictation-history/route";
import type { DictationEditingLevel } from "@/shared/contracts";
import { defaultMigrationsDir, openDatabase } from "@/server/db";
import { runImmediate } from "@/server/db/transaction";
import { forgetTexts, sweepExpiredText, textEpoch } from "@/server/privacy/text-storage";
import { readDictationHistory, saveDictationHistory } from "@/server/dictation/history";
import { saveDictationEditing } from "@/server/dictation/settings";
import { createTempDb, insertLearner, testConfig, type TempDb } from "./helpers/db";
import { db as appDb, fetchMock, installApp, login, session } from "./helpers/app";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
  vi.unstubAllEnvs();
});

installApp();

const localConfig = () => testConfig({ GLOSSY_EMBEDDED_LOCAL_MODE: "true" });

function save(
  learnerId: string,
  recordingId: string,
  rawText: string,
  finalText: string,
  level: DictationEditingLevel = "clean",
  capturedEpoch = textEpoch(learnerId, temp!.db),
) {
  return saveDictationHistory(
    { learnerId, recordingId, rawText, finalText, level, textEpoch: capturedEpoch },
    { db: temp!.db, config: localConfig() },
  );
}

describe("local dictation history", () => {
  it("keeps the raw transcript beside the final transcript when editing falls back to raw", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const rawText = "um we need to move the meeting to friday";

    expect(save(learnerId, "recording-one", rawText, rawText, "grammar")).toBe(true);

    expect(readDictationHistory(learnerId, { db: temp.db })).toMatchObject([
      { recordingId: "recording-one", rawText, finalText: rawText, level: "grammar" },
    ]);
  });

  it("stores nothing when history is off or the server is hosted", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    expect(save(learnerId, "earlier-recording", "earlier raw", "earlier final", "rephrase")).toBe(true);
    saveDictationEditing(learnerId, {
      enabled: true,
      instructions: "",
      model: null,
      level: "clean",
      keepHistory: false,
    }, temp.db);

    expect(save(learnerId, "off-recording", "spoken text", "edited text", "custom")).toBe(false);

    saveDictationEditing(learnerId, {
      enabled: true,
      instructions: "",
      model: null,
      level: "clean",
      keepHistory: true,
    }, temp.db);
    expect(saveDictationHistory(
      {
        learnerId,
        recordingId: "hosted-recording",
        rawText: "spoken text",
        finalText: "edited text",
        level: "clean",
        textEpoch: textEpoch(learnerId, temp.db),
      },
      { db: temp.db, config: testConfig(), now: Date.now() },
    )).toBe(false);
    expect(readDictationHistory(learnerId, { db: temp.db })).toMatchObject([
      { recordingId: "earlier-recording", rawText: "earlier raw", finalText: "earlier final", level: "rephrase" },
    ]);
  });

  it("deduplicates a stable recording identity and scopes rows to each learner", () => {
    temp = createTempDb();
    const firstLearner = insertLearner(temp.db);
    const secondLearner = insertLearner(temp.db);

    expect(save(firstLearner, "same-recording", "raw first", "final first")).toBe(true);
    expect(save(firstLearner, "same-recording", "raw replay", "final replay")).toBe(false);
    expect(save(secondLearner, "same-recording", "other raw", "other final")).toBe(true);

    expect(readDictationHistory(firstLearner, { db: temp.db })).toMatchObject([
      { recordingId: "same-recording", rawText: "raw first", finalText: "final first" },
    ]);
    expect(readDictationHistory(secondLearner, { db: temp.db })).toMatchObject([
      { recordingId: "same-recording", rawText: "other raw", finalText: "other final" },
    ]);
  });

  it("keeps transcript rows when the 24-hour readable-text sweep runs", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    expect(save(learnerId, "long-lived-recording", "raw", "final", "custom")).toBe(true);
    const oldAt = "2020-01-01T00:00:00.000Z";
    temp.db.prepare(
      `INSERT INTO check_runs
        (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at, text_epoch)
       VALUES ('expired-check', ?, 'expired-request', 'fingerprint', 8, 'mock', 'mock-model', 'ok', ?, 0)`,
    ).run(learnerId, oldAt);

    expect(sweepExpiredText(temp.db, temp.path, Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).erased).toBe(true);
    expect(readDictationHistory(learnerId, { db: temp.db })).toMatchObject([
      { recordingId: "long-lived-recording", rawText: "raw", finalText: "final", level: "custom" },
    ]);
  });

  it("does not let an in-flight dictation write across Forget my texts", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const capturedEpoch = textEpoch(learnerId, temp.db);
    expect(saveDictationHistory(
      { learnerId, recordingId: "in-flight-recording", rawText: "raw", finalText: "final", level: "clean", textEpoch: capturedEpoch },
      { db: temp.db, config: localConfig() },
    )).toBe(true);

    forgetTexts(learnerId, temp.db, temp.path);

    expect(saveDictationHistory(
      { learnerId, recordingId: "late-recording", rawText: "late raw", finalText: "late final", level: "clean", textEpoch: capturedEpoch },
      { db: temp.db, config: localConfig() },
    )).toBe(false);
    expect(readDictationHistory(learnerId, { db: temp.db })).toEqual([]);
  });

  it("does not retain text for inactive learners", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const capturedEpoch = textEpoch(learnerId, temp.db);
    temp.db.prepare("UPDATE learners SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), learnerId);

    expect(save(learnerId, "deleted-recording", "raw", "final", "clean", capturedEpoch)).toBe(false);
    expect(temp.db.prepare("SELECT 1 FROM dictation_history WHERE learner_id = ?").get(learnerId)).toBeUndefined();
  });

  it("preserves history through a database update and erases it from the automatic backup", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const rawText = "synthetic backup raw marker";
    expect(save(learnerId, "update-recording", rawText, "synthetic backup final marker", "grammar")).toBe(true);
    const migrationsDir = path.join(temp.dir, "migrations");
    mkdirSync(migrationsDir);
    for (const name of readdirSync(defaultMigrationsDir()).filter((entry) => entry.endsWith(".sql"))) {
      copyFileSync(path.join(defaultMigrationsDir(), name), path.join(migrationsDir, name));
    }
    writeFileSync(
      path.join(migrationsDir, "0999_history_update_scratch.sql"),
      "ALTER TABLE dictation_history ADD COLUMN update_marker TEXT;\n",
    );
    temp.db.close();

    temp.db = openDatabase(temp.path, { migrationsDir, backupVersion: "9.9.9-alpha.1" });

    expect(readDictationHistory(learnerId, { db: temp.db })).toMatchObject([
      {
        recordingId: "update-recording",
        rawText,
        finalText: "synthetic backup final marker",
        level: "grammar",
      },
    ]);
    expect(temp.db.prepare("PRAGMA table_info(dictation_history)").all().some((column) =>
      column.name === "update_marker")).toBe(true);

    const backupName = readdirSync(temp.dir).find((name) =>
      name.startsWith("test-before-") && name.endsWith(".db"));
    expect(backupName).toBeDefined();
    const backupPath = path.join(temp.dir, backupName!);
    const backup = new DatabaseSync(backupPath);
    try {
      expect(backup.prepare("SELECT count(*) AS count FROM dictation_history").get()).toEqual({ count: 0 });
      expect(backup.prepare("PRAGMA table_info(dictation_history)").all().some((column) =>
        column.name === "update_marker")).toBe(false);
    } finally {
      backup.close();
    }
    const backupBytes = readFileSync(backupPath);
    expect(backupBytes.includes(Buffer.from(rawText))).toBe(false);
    expect(backupBytes.includes(Buffer.from("synthetic backup final marker"))).toBe(false);
  });

  it("exports authenticated history through the local endpoint and hides it on hosted servers", async () => {
    const { learner } = login();
    const capturedEpoch = textEpoch(learner.id, appDb());
    expect(saveDictationHistory({
      learnerId: learner.id,
      recordingId: "local-export-recording",
      rawText: "raw transcript",
      finalText: "final transcript",
      level: "rephrase",
      textEpoch: capturedEpoch,
    }, { db: appDb(), config: localConfig() })).toBe(true);

    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const response = await exportDictationHistory();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain("gloss-dictation-history-");
    expect(await response.json()).toMatchObject({
      entries: [{
        recordingId: "local-export-recording",
        rawText: "raw transcript",
        finalText: "final transcript",
        level: "rephrase",
      }],
    });

    session.cookie = undefined;
    expect((await exportDictationHistory()).status).toBe(401);

    const another = login();
    expect(another.learner.id).not.toBe(learner.id);
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "false");
    expect((await exportDictationHistory()).status).toBe(404);
  });

  it("measures 50,000 synthetic rows with no model calls", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const at = new Date().toISOString();
    const levels: DictationEditingLevel[] = ["clean", "grammar", "rephrase", "custom"];
    runImmediate(temp.db, (tx) => {
      const insert = tx.prepare(`
        INSERT INTO dictation_history
          (learner_id, recording_id, raw_text, final_text, level, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (let index = 0; index < 50_000; index += 1) {
        insert.run(
          learnerId,
          `measurement-${index}`,
          `Synthetic spoken note ${index}: please move the short meeting to Friday afternoon.`,
          `Synthetic spoken note ${index}: Please move the short meeting to Friday afternoon.`,
          levels[index % levels.length],
          at,
        );
      }
    });
    temp.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    const databaseBytes = statSync(temp.path).size;

    console.info(`Dictation history measurement: rows=50000 databaseBytes=${databaseBytes} modelCalls=0`);
    expect(temp.db.prepare("SELECT count(*) AS count FROM dictation_history").get()).toEqual({ count: 50_000 });
    expect(databaseBytes).toBeLessThan(32 * 1024 * 1024);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
