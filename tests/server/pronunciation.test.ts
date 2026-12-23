import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { isSingleLexicalWord, sanitizeIpa } from "@/lib/pronunciation";
import { CreateExpressionResponse, ExpressionsResponse, ProofreadResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as decisionRoute } from "@/app/api/suggestions/[id]/route";
import { POST as expressionRoute, GET as historyRoute } from "@/app/api/expressions/route";
import { openDatabase } from "@/server/db";
import { defaultMigrationsDir, migrate } from "@/server/db/migrate";
import { preparePracticeSession } from "@/server/practice/sessions";
import { resolveEdits } from "@/server/proofread/edits";
import { parseProofreadOutput, PROOFREAD_JSON_SCHEMA } from "@/server/proofread/schema";
import { splitSentences } from "@/lib/text";
import { chatReply, db, fetchMock, installApp, login, requestId, seedExpression } from "./helpers/app";

installApp();

const WORD = "meticulous";
const IPA = "/məˈtɪkjələs/";

const jsonRequest = (body: unknown) => new Request("http://localhost/api/test", { method: "POST", body: JSON.stringify(body) });

describe("single-word pronunciation validation", () => {
  it("accepts Latin words with accents and internal apostrophes or hyphens", () => {
    for (const word of [WORD, "café", "cafe\u0301", "can't", "mother-in-law", "re\u2011enter"]) {
      expect(isSingleLexicalWord(word), word).toBe(true);
    }
    for (const phrase of ["", "two words", "have a say", "word?", "word123", "a/b", "a\u05b0", "\u043e\u043d\u0430"]) {
      expect(isSingleLexicalWord(phrase), phrase).toBe(false);
    }
  });

  it("normalizes plausible bounded IPA to slashes and discards prose or invalid data", () => {
    expect(sanitizeIpa(IPA, WORD)).toBe(IPA);
    expect(sanitizeIpa(" [məˈtɪkjələs] ", WORD)).toBe(IPA);
    expect(sanitizeIpa("məˈtɪkjələs", WORD)).toBe(IPA);
    expect(sanitizeIpa("/test/", "test")).toBe("/test/");
    for (const value of [null, 12, "test", "Say this word carefully", "<b>test</b>", "/two words/",
      "/123/", "/ˈ/", "/./", "//", "/\u043e\u043d\u0430/", "/test/ extra", "/" + "a".repeat(100) + "/"]) {
      expect(sanitizeIpa(value, WORD)).toBeNull();
    }
    expect(sanitizeIpa(IPA, "very meticulous")).toBeNull();
  });

  it("accepts one transcription per word for a short phrase and nothing else", () => {
    const ipa = "/\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m/";
    expect(sanitizeIpa(ipa, "action item")).toBe(ipa);
    expect(sanitizeIpa("[\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m]", "action item")).toBe(ipa);
    // The count of transcriptions must match the count of words.
    expect(sanitizeIpa("/\u02c8\u00e6k\u0283\u0259n/", "action item")).toBeNull();
    expect(sanitizeIpa("/\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m \u0259/", "action item")).toBeNull();
    // Prose, spelling and a single word's transcription stay out.
    expect(sanitizeIpa("action item", "action item")).toBeNull();
    expect(sanitizeIpa("Say this phrase", "action item")).toBeNull();
    expect(sanitizeIpa(ipa, "action")).toBeNull();
    // Long phrases and phrases with a non-word part are not transcribed.
    expect(sanitizeIpa(ipa, "a b c d e f g")).toBeNull();
    expect(sanitizeIpa(ipa, "action 12")).toBeNull();
    expect(sanitizeIpa(ipa, "action  item")).toBeNull();
  });

  it("requests IPA in the existing model schema and keeps it only on single-word expression edits", () => {
    expect(PROOFREAD_JSON_SCHEMA.schema.properties.improvements.items.required).toContain("ipa");
    const raw = { sentence_index: 0, original: "careful", replacement: WORD, category: "expression",
      reason: "A more precise word.", meaning: "very careful about details", ipa: IPA };
    const parsed = parseProofreadOutput(JSON.stringify({ corrections: [], improvements: [raw] }))!.improvements;
    const sentences = splitSentences("She is careful.");
    expect(resolveEdits(sentences, parsed)[0].ipa).toBe(IPA);
    expect(resolveEdits(sentences, [{ ...parsed[0], replacement: "very meticulous" }])[0].ipa).toBeNull();
    expect(resolveEdits(sentences, [{ ...parsed[0], category: "style" }])[0].ipa).toBeNull();
    expect(resolveEdits(sentences, [{ ...parsed[0], ipa: "Arbitrary prose" }])[0].ipa).toBeNull();
    expect(resolveEdits(sentences, [{ ...parsed[0], ipa: "" }])).toHaveLength(1);
  });
});

describe("phrases in practice", () => {
  it("gives a saved phrase the curated transcription when the learner's copy has none", () => {
    const { learner } = login();
    const { expressionId } = seedExpression(learner.id, { text: "action item", meaning: "a task that someone must do" });
    db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(expressionId);
    const readiness = preparePracticeSession(learner, { requestId: crypto.randomUUID(), size: 1 });
    const row = db().prepare("SELECT word_text, ipa FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.id, readiness.sessionId) as { word_text: string; ipa: string | null };
    expect(row.word_text).toBe("action item");
    expect(row.ipa).toBe("/\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m/");
  });
});

describe("pronunciation persistence", () => {
  it("upgrades existing rows from the previous schema and preserves IPA after reopening", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pronunciation-upgrade-"));
    const migrations = path.join(dir, "migrations");
    const file = path.join(dir, "test.db");
    mkdirSync(migrations);
    let connection: DatabaseSync | undefined;
    try {
      for (const name of readdirSync(defaultMigrationsDir()).filter(name => name.endsWith(".sql") && name < "0006")) {
        copyFileSync(path.join(defaultMigrationsDir(), name), path.join(migrations, name));
      }
      connection = new DatabaseSync(file);
      connection.exec("PRAGMA foreign_keys = ON");
      migrate(connection, migrations);
      connection.exec(`
        INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES ('l', 'Writer', 'pilot', '2026-11-03');
        INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
          VALUES ('r', 'l', 'request', 'hash', 4, 'meta', 'muse-spark-1.3', 'ok', '2026-11-03');
        INSERT INTO suggestions (id, check_run_id, learner_id, "start", "end", original, replacement, category, reason, meaning, status)
          VALUES ('s', 'r', 'l', 0, 4, 'careful', 'meticulous', 'expression', 'A reason', 'careful about details', 'accepted');
        INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
          VALUES ('e', 'l', 's', 'meticulous', 'careful about details', 'new', '2026-11-03');
      `);
      expect(migrate(connection)).toContain("0006_word_pronunciation.sql");
      expect(connection.prepare("SELECT ipa FROM suggestions WHERE id = 's'").get()?.ipa).toBeNull();
      expect(connection.prepare("SELECT ipa FROM expressions WHERE id = 'e'").get()?.ipa).toBeNull();
      connection.prepare("UPDATE suggestions SET ipa = ? WHERE id = 's'").run(IPA);
      connection.prepare("UPDATE expressions SET ipa = ? WHERE id = 'e'").run(IPA);
      expect(() => connection!.prepare("UPDATE expressions SET ipa = 'not IPA' WHERE id = 'e'").run()).toThrow();
      connection.close();
      connection = openDatabase(file);
      expect(connection.prepare("SELECT text, ipa FROM expressions WHERE id = 'e'").get()).toEqual({ text: WORD, ipa: IPA });
      expect(connection.prepare("SELECT ipa FROM suggestions WHERE id = 's'").get()?.ipa).toBe(IPA);
    } finally {
      connection?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries the same budgeted IPA through replay, acceptance and history", async () => {
    login();
    const id = requestId();
    const input = { requestId: id, text: "She is careful." };
    fetchMock.mockResolvedValueOnce(chatReply({ corrections: [], improvements: [{ sentence_index: 0, original: "careful",
      replacement: WORD, category: "expression", reason: "A more precise word.", meaning: "very careful about details", ipa: IPA }] }));
    const checked = ProofreadResponse.parse(await (await proofreadRoute(jsonRequest(input))).json());
    expect(checked.suggestions[0].ipa).toBe(IPA);
    const replay = ProofreadResponse.parse(await (await proofreadRoute(jsonRequest(input))).json());
    expect(replay.suggestions[0].ipa).toBe(IPA);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const suggestionId = checked.suggestions[0].id;
    await decisionRoute(jsonRequest({ decision: "accepted", textHash: checked.textHash }), { params: Promise.resolve({ id: suggestionId }) });
    const created = CreateExpressionResponse.parse(await (await expressionRoute(jsonRequest({ suggestionId, familiarity: "new" }))).json());
    expect(created.expression.ipa).toBe(IPA);
    const history = ExpressionsResponse.parse(await (await historyRoute()).json());
    expect(history.expressions.find(row => row.expression.id === created.expression.id)?.expression.ipa).toBe(IPA);

  });
});
