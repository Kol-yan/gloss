import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as appliedRoute } from "@/app/api/check-memory/applied/route";
import { POST as dismissedRoute, GET as getDismissed } from "@/app/api/check-memory/dismissed/route";
import { GET as stateRoute } from "@/app/api/check-memory/state/route";
import { POST as forgetRoute } from "@/app/api/privacy/forget-texts/route";
import { closeDb } from "@/server/db";
import { cacheKeysForDb } from "@/server/privacy/replay-crypto";
import { sweepExpiredText } from "@/server/privacy/text-storage";
import { compactSentenceResults, sentenceCacheId, sentenceContext } from "@/server/sentence-cache";
import { proofreadMemoryContext } from "@/server/sentence-cache/proofread-memory";
import { PROOFREAD_PROMPT_VERSION } from "@/server/proofread/prompt";
import { PROOFREAD_JSON_SCHEMA } from "@/server/proofread/schema";
import { filterDismissedFixes } from "@/server/sentence-cache/decisions";
import { splitSentences } from "@/shared/writing/text";
import { ProofreadResponse } from "@/shared/contracts";
import { db, fetchMock, installApp, login, postJson, proofreadReply, requestId, sentMessages, session } from "./helpers/app";
import {
  insertLegacyLearner, insertLegacySentenceRows, LEGACY_LEARNER_ID,
  legacyStandardRows, openLegacyDatabase, writeLegacyKeyFile,
} from "./helpers/sentence-memory-legacy";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();

const sentences = ["I has a cat.", "She go to school.", "We was happy."] as const;
const standard = sentences.join(" ");
const outputs = ["I have a cat.", "She goes to school.", "We were happy."].map((corrected, sentence_index) => ({
  corrected, sentence_index, changes: [],
}));
const before = sentences[1];
const edits = [{ start: 4, end: 6, replacement: "goes" }];
const corrected = outputs[1].corrected;
const epoch = 0;
const count = (table: "sentence_results" | "sentence_facts" | "fix_decisions", learnerId: string) =>
  Number(db().prepare(`SELECT count(*) AS n FROM ${table} WHERE learner_id = ?`).get(learnerId)?.n);

async function check(
  options: { text?: string; sentences?: string[]; knownEpoch?: number; memoryOnly?: boolean; requestId?: string },
  client = "desktop", handler = proofreadRoute,
) {
  const response = await handler(new Request("http://localhost/api/proofread", {
    method: "POST", headers: { "x-gloss-client": client },
    body: JSON.stringify({ requestId: requestId(), knownEpoch: 0, text: options.sentences?.join(" "), ...options }),
  }));
  expect(response.status).toBe(200);
  return ProofreadResponse.parse(await response.json());
}

function dismiss(decisionKey: string, knownEpoch = 0) {
  return postMemory(dismissedRoute, { decisionKey, knownEpoch });
}

function postMemory(route: (request: Request) => Promise<Response>, body: unknown) {
  return route(new Request("http://localhost/api/check-memory", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
}

function runSends(learnerId: string): number[] {
  return db().prepare("SELECT sent_sentences FROM check_runs WHERE learner_id = ? ORDER BY rowid")
    .all(learnerId).map((row) => Number(row.sent_sentences));
}

it("T22: dismisses and derives through routes, restarts on disk, and sends only one unseen sentence", async () => {
  const { learner } = login();
  fetchMock.mockResolvedValueOnce(proofreadReply(outputs));
  const first = await check({ text: standard }, "extension");
  expect(first.suggestions).toHaveLength(3);
  expect(await dismiss(first.suggestions[0].decisionKey!)).toHaveProperty("status", 200);
  const action = await postMemory(appliedRoute, { before, edits, knownEpoch: epoch, settingsRevision: first.settingsRevision });
  expect(action.status).toBe(200);
  expect(await action.json()).toEqual({ derived: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  closeDb();
  vi.resetModules();
  const fresh = await import("@/app/api/proofread/route");
  const next = [sentences[0], corrected, sentences[2]].join(" ");
  const result = await check({ text: next }, "desktop", fresh.POST);
  expect(result.suggestions.map((fix) => fix.replacement)).toEqual(["were"]);
  expect(result.sentenceMemory).toEqual([{ index: 1, source: "derived" }]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockResolvedValueOnce(proofreadReply([{ sentence_index: 0, corrected: "They play football.", changes: [] }]));
  await check({ text: next + " They plays football." }, "desktop", fresh.POST);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(sentMessages(1)[1].content).toContain("[0] They plays football.");
  for (const known of next.split(/(?<=\.) /)) expect(sentMessages(1)[1].content).not.toContain(known);
  expect(runSends(learner.id)).toEqual([3, 0, 1]);
  (await import("@/server/db")).closeDb();
});

it("T17–T20: replays, new sessions and learners respect dismissals and Forget", async () => {
  const accessA = login();
  const rid = requestId();
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  const first = await check({ text: sentences[0], requestId: rid }, "extension");
  const key = first.suggestions[0].decisionKey!;
  expect(await dismiss(key)).toHaveProperty("status", 200);
  const state = await stateRoute();
  expect(await state.json()).toMatchObject({ decisionsRevision: 1, textEpoch: 0, settingsRevision: first.settingsRevision });
  const delta = await getDismissed(new Request("http://localhost/api/check-memory/dismissed?since=0"));
  expect(await delta.json()).toEqual({ textEpoch: 0, decisionsRevision: 1, keys: [key] });
  expect((await check({ text: sentences[0], requestId: rid }, "desktop")).suggestions).toEqual([]);
  expect((await check({ sentences: [sentences[0]], memoryOnly: true }, "desktop")).suggestions).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(runSends(accessA.learner.id)).toEqual([1, 0]);

  const accessB = login();
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  expect((await check({ text: sentences[0] }, "desktop")).suggestions[0].decisionKey).not.toBe(key);
  expect(runSends(accessB.learner.id)).toEqual([1]);
  expect(fetchMock).toHaveBeenCalledTimes(2);

  session.cookie = accessA.sessionToken;
  db().prepare(`INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at)
    SELECT learner_id, id, key_generation, key_version, created_at FROM sentence_results WHERE learner_id = ?`)
    .run(accessA.learner.id);
  for (const table of ["sentence_results", "sentence_facts", "fix_decisions"] as const) expect(count(table, accessA.learner.id)).toBe(1);
  const forgotten = await postJson(forgetRoute, {});
  expect([200, 202]).toContain(forgotten.status);
  expect((await forgotten.json()).epoch).toBe(1);
  for (const table of ["sentence_results", "sentence_facts", "fix_decisions"] as const) expect(count(table, accessA.learner.id)).toBe(0);
  expect(count("sentence_results", accessB.learner.id)).toBe(1);
  expect(await dismiss(key)).toHaveProperty("status", 409);
  const late = await postMemory(appliedRoute, { before: sentences[0], knownEpoch: 0, edits: [{ start: 2, end: 5, replacement: "have" }] });
  expect(late.status).toBe(409);
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  const fresh = await check({ text: sentences[0], knownEpoch: 1 });
  expect(fresh.suggestions.map((fix) => fix.replacement)).toEqual(["have"]);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("T29: answers used yesterday or last written two years ago survive the sweep", async () => {
  const { learner } = login();
  fetchMock.mockResolvedValueOnce(proofreadReply(outputs.slice(0, 2)));
  await check({ sentences: sentences.slice(0, 2) });
  const ctx = proofreadMemoryContext(learner)!.context;
  const { kId } = cacheKeysForDb(db());
  const update = db().prepare("UPDATE sentence_results SET created_at = ?, used_at = ? WHERE learner_id = ? AND id = ?");
  update.run("2026-01-01T00:00:00.000Z", "2026-01-08T00:00:00.000Z", learner.id, sentenceCacheId(learner.id, ctx, sentences[0], kId));
  update.run("2024-01-09T00:00:00.000Z", "2024-01-09T00:00:00.000Z", learner.id, sentenceCacheId(learner.id, ctx, sentences[1], kId));
  sweepExpiredText(db(), db().location()!, Date.parse("2026-01-09T00:00:00.000Z"));
  expect((await check({ sentences: sentences.slice(0, 2) })).suggestions).toHaveLength(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(runSends(learner.id)).toEqual([2, 0]);
});

it("T30: compacted answers stay checked after 60,000 more writes and a five-year sweep", { timeout: 30_000 }, async () => {
  const { learner } = login();
  fetchMock.mockResolvedValueOnce(proofreadReply(outputs.slice(0, 2)));
  await check({ sentences: sentences.slice(0, 2) });
  const ctx = proofreadMemoryContext(learner)!.context;
  const { kId } = cacheKeysForDb(db());
  const idL = sentenceCacheId(learner.id, ctx, sentences[0], kId);
  const idR = sentenceCacheId(learner.id, ctx, sentences[1], kId);
  const tx = db();
  tx.prepare("UPDATE sentence_results SET used_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", idL);
  tx.prepare("UPDATE sentence_results SET used_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", idR);
  const seed = tx.prepare(`INSERT INTO sentence_results
    (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext, key_version)
    SELECT ?, learner_id, ctx, created_at, ?, key_generation, served_model, bytes, nonce, ciphertext, 2
    FROM sentence_results WHERE id = ?`);
  const seedRange = (first: number, last: number) => {
    tx.exec("BEGIN IMMEDIATE");
    for (let i = first; i < last; i++) seed.run(`fixture-${i}`, new Date(Date.UTC(2001, 0, 1) + i * 1000).toISOString(), idR);
    tx.exec("COMMIT");
  };
  seedRange(0, 49_998);
  expect(count("sentence_results", learner.id)).toBe(50_000);
  const log = vi.spyOn(console, "log");
  try {
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    await check({ text: sentences[2] });
    expect(count("sentence_results", learner.id)).toBe(50_000);
    expect(log.mock.calls.filter((args) => args[0] === "[gloss] sentence memory compacted=1")).toHaveLength(1);
  } finally {
    log.mockRestore();
  }
  const request = requestId();
  const compacted = await check({ text: sentences[0], requestId: request });
  expect(compacted.suggestions).toEqual([]);
  expect(compacted.sentenceMemory).toEqual([{ index: 0, source: "fact" }]);
  expect(tx.prepare("SELECT 1 FROM usage_reservations WHERE request_id = ?").get(request)).toBeUndefined();
  expect((await check({ text: sentences[1] })).suggestions).toHaveLength(1);
  seedRange(49_998, 109_998);
  tx.exec("BEGIN IMMEDIATE");
  expect(compactSentenceResults(tx, learner.id)).toBe(60_000);
  tx.exec("COMMIT");
  sweepExpiredText(tx, tx.location()!, Date.now() + 5 * 365 * 86_400_000);
  expect((await check({ text: sentences[0] })).sentenceMemory).toEqual([{ index: 0, source: "fact" }]);
  expect(count("sentence_facts", learner.id)).toBe(60_001);
  expect(runSends(learner.id).slice(1)).toEqual([1, 0, 0, 0]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("T32: filters a freshly generated fix under different Writing settings", async () => {
  login();
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  const first = await check({ text: sentences[0] });
  expect(await dismiss(first.suggestions[0].decisionKey!)).toHaveProperty("status", 200);
  const oldModel = process.env.OPENROUTER_FAST_MODEL;
  process.env.OPENROUTER_FAST_MODEL = "openai/gpt-oss-120b:nitro";
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  const second = await check({ text: sentences[0] }).finally(() => {
    process.env.OPENROUTER_FAST_MODEL = oldModel;
  });
  expect(second.settingsRevision).not.toBe(first.settingsRevision);
  expect(second.suggestions).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("T32b: the oldest of 25,000 decisions still hides a new answer and no decision is evicted", async () => {
  const { learner } = login();
  const tx = db();
  const fixes = filterDismissedFixes(tx, learner.id, splitSentences(sentences[0]), [{
    id: "fixture-fix", source: "ai", category: "error", start: 2, end: 5,
    original: "has", replacement: "have", meaning: null, meaningChange: false, reason: "Use the right verb.",
  }]);
  const oldest = fixes[0].decisionKey!;
  expect(await dismiss(oldest)).toHaveProperty("status", 200);
  tx.exec("BEGIN IMMEDIATE");
  tx.prepare("UPDATE fix_decisions SET created_at = ? WHERE learner_id = ?").run("2000-01-01T00:00:00.000Z", learner.id);
  const seed = tx.prepare(`INSERT INTO fix_decisions (learner_id, decision_key, revision, created_at, key_generation)
    SELECT learner_id, ?, ?, '2001-01-01T00:00:00.000Z', key_generation FROM fix_decisions WHERE learner_id = ? AND decision_key = ?`);
  for (let n = 2; n <= 25_000; n++) seed.run(n.toString(16).padStart(64, "0"), n, learner.id, oldest);
  tx.prepare("UPDATE learners SET decisions_revision = 25000 WHERE id = ?").run(learner.id);
  tx.exec("COMMIT");
  fetchMock.mockResolvedValueOnce(proofreadReply([outputs[0]]));
  expect((await check({ text: sentences[0] })).suggestions).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(count("fix_decisions", learner.id)).toBe(25_000);
  expect(await dismiss("b".repeat(64))).toHaveProperty("status", 200);
  expect(count("fix_decisions", learner.id)).toBe(25_001);
});

it("caps dismissal posts at sixty per rolling minute and never deletes stored decisions", async () => {
  const { learner } = login();
  const { dismissFix } = await import("@/server/sentence-cache/decisions");
  const at = new Date("2026-01-09T00:00:00.000Z");
  for (let n = 1; n <= 60; n++) dismissFix(learner.id, n.toString(16).padStart(64, "0"), 0, db(), at);
  expect(() => dismissFix(learner.id, "a".repeat(64), 0, db(), new Date(at.getTime() + 59_999))).toThrow("rate limit");
  dismissFix(learner.id, "a".repeat(64), 0, db(), new Date(at.getTime() + 60_000));
  expect(count("fix_decisions", learner.id)).toBe(61);
});

it("migrates a 6d4e26b-shaped database without losing a version 2 answer", async () => {
  const originalFile = process.env.GLOSSY_DATABASE_PATH;
  const folder = mkdtempSync(path.join(tmpdir(), "gloss-memory-upgrade-"));
  const file = path.join(folder, "fixture.db");
  try {
    closeDb();
    writeLegacyKeyFile(file);
    const previous = openLegacyDatabase(file, 40);
    try {
      expect(previous.prepare("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1").get())
        .toEqual({ name: "0040_sentence_key_upgrade.sql" });
      const createdAt = "2024-01-09T00:00:00.000Z";
      session.cookie = insertLegacyLearner(previous, { createdAt, id: LEGACY_LEARNER_ID, funding: "hosted", preferences: null });
      previous.prepare("UPDATE sessions SET expires_at = ? WHERE learner_id = ?")
        .run("2099-01-01T00:00:00.000Z", LEGACY_LEARNER_ID);
      const ctx = sentenceContext({
        version: 2, provider: "openrouter", model: "openai/gpt-oss-120b", mode: "check",
        extra: JSON.stringify(["proofread", PROOFREAD_PROMPT_VERSION, PROOFREAD_JSON_SCHEMA, undefined, null]),
      });
      const rows = insertLegacySentenceRows(previous, LEGACY_LEARNER_ID, ctx, legacyStandardRows(), createdAt);
      for (const row of rows) previous.prepare("UPDATE sentence_results SET key_version = 2 WHERE id = ?").run(row.id);
    } finally {
      previous.close();
    }
    process.env.GLOSSY_DATABASE_PATH = file;
    const result = await check({ text: standard });
    expect(result.suggestions.map((fix) => fix.replacement)).toEqual(["have", "goes", "were"]);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(runSends(LEGACY_LEARNER_ID)).toEqual([0]);
    expect(count("sentence_results", LEGACY_LEARNER_ID)).toBe(3);
    expect(db().prepare("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1").get())
      .toEqual({ name: "0043_practice_exercise_sense_context.sql" });
  } finally {
    closeDb();
    process.env.GLOSSY_DATABASE_PATH = originalFile;
    rmSync(folder, { recursive: true, force: true });
  }
});

it("T21: concurrent desktop and extension requests for the same new sentence share one model call", async () => {
  login();
  const pending = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  fetchMock.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
  const first = check({ text: sentences[0] }, "desktop");
  await entered.promise;
  const second = check({ text: sentences[0] }, "extension");
  pending.resolve(proofreadReply([outputs[0]]));
  const replies = await Promise.all([first, second]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(replies.map(({ suggestions }) => suggestions[0].replacement)).toEqual(["have", "have"]);
  expect(replies[0].suggestions[0].decisionKey).toBe(replies[1].suggestions[0].decisionKey);
});

it("T14: engine derives surviving fixes at their shifted offsets and preserves the original answer", async () => {
  login();
  const original = "She go to school and we was late.";
  const edited = original.replace("go", "goes");
  fetchMock.mockResolvedValueOnce(proofreadReply([{
    sentence_index: 0, corrected: "She goes to school and we were late.", changes: [],
  }]));
  expect((await check({ text: original })).suggestions.map((fix) => fix.replacement)).toEqual(["goes", "were"]);
  const response = await postMemory(appliedRoute, { before: original, edits, knownEpoch: 0 });
  expect(await response.json()).toEqual({ derived: true });
  const result = await check({ text: edited });
  expect(result.suggestions).toMatchObject([{ start: edited.indexOf("was"), original: "was", replacement: "were" }]);
  expect((await check({ text: original })).suggestions.map((fix) => fix.replacement)).toEqual(["goes", "were"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
