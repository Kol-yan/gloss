import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashText } from "@/lib/text";
import { createByokSession } from "@/server/auth/byok";
import { detect } from "@/server/detect/service";
import { ProofreadRequest, ProofreadResponse } from "@/shared/contracts";
import { closeDb } from "@/server/db";
import { decideSuggestion } from "@/server/proofread/decisions";
import { proofread } from "@/server/proofread/service";
import { forgetTexts } from "@/server/privacy/text-storage";
import { SentenceDetector } from "@/shared/writing/sentence-detect";
import { PUT as saveChoiceRoute } from "@/app/api/ai-settings/choice/route";
import { POST as detectRoute } from "@/app/api/detect/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { chatReply, db, ENV, fetchMock, installApp, login, proofreadReply, requestId, sentMessages } from "./helpers/app";
import {
  insertLegacyLearner, insertLegacySentenceRows, LEGACY_LEARNER_ID, LEGACY_PREFERENCES_A,
  LEGACY_PROOFREAD_REPLACEMENTS, LEGACY_STANDARD_TEXT, legacyDetectRow, legacyProofreadContext, legacyStandardRows,
  legacySettingsSnapshot, openLegacyDatabase, PINS, LegacyRow, storeLegacyProviderKey, writeLegacyKeyFile,
} from "./helpers/sentence-memory-legacy";

// Route handlers read the session cookie through next/headers; each test sets it.
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "glossy_session_3000" && sessionCookie ? { name, value: sessionCookie } : undefined,
  }),
  headers: async () => new Headers({ host: "localhost:3000" }),
}));

// The upgrade fixtures hold answers of the prompt before rewrites. Their tests
// are about settings and key versions, so there that prompt stays the current one.
const prompt = vi.hoisted(() => ({ fixture: false }));
vi.mock("@/server/proofread/sentence-results", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/proofread/sentence-results")>();
  return {
    ...original,
    proofreadContexts: (...args: Parameters<typeof original.proofreadContexts>) => {
      const contexts = original.proofreadContexts(...args);
      return prompt.fixture ? { ...contexts, ...contexts.previous!, previous: undefined } : contexts;
    },
  };
});

installApp();

const past = "She go home yesterday.";
const clean = "We keep the door open.";
const another = "Things usually work out.";
const fix = { sentence_index: 0, corrected: "She went home yesterday.", changes: [] };

describe("persistent writing reuse", () => {
  it("sends only misses, relocates corrections, and creates independent decision IDs on full hits", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(proofreadReply([fix])).mockResolvedValueOnce(proofreadReply([]));
    const firstId = requestId();
    const first = await proofread(learner, { requestId: firstId, text: past }, { client: "desktop" });
    const movedText = `${clean} ${past}`;
    const second = await proofread(learner, { requestId: requestId(), text: movedText }, { client: "extension" });
    expect(sentMessages(1)[1].content).toContain(`[0] ${clean}`);
    expect(sentMessages(1)[1].content).not.toContain(past);
    expect(second.suggestions[0].start).toBe(first.suggestions[0].start + clean.length + 1);
    expect(second.suggestions[0].id).not.toBe(first.suggestions[0].id);
    expect(decideSuggestion(learner, first.suggestions[0].id, "accepted").status).toBe("accepted");
    expect(decideSuggestion(learner, second.suggestions[0].id, "rejected").status).toBe("rejected");

    closeDb();
    const hitId = requestId();
    const hit = await proofread(learner, { requestId: hitId, text: movedText }, { client: "web" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hit.suggestions[0].id).not.toBe(second.suggestions[0].id);
    expect(hit.quota.used).toBe(second.quota.used);
    expect(db().prepare("SELECT 1 FROM usage_reservations WHERE request_id = ?").get(hitId)).toBeUndefined();
    expect(db().prepare("SELECT cached_sentences, sent_sentences FROM check_runs WHERE request_id = ?").get(hitId))
      .toEqual({ cached_sentences: 2, sent_sentences: 0 });
  });

  it("joins overlapping requests and refreshes a result only on a fresh check", async () => {
    const { learner } = login();
    const pending = Promise.withResolvers<Response>();
    const admitted = Promise.withResolvers<void>();
    fetchMock.mockImplementationOnce(() => {
      admitted.resolve();
      return pending.promise;
    });
    const first = proofread(learner, { requestId: requestId(), text: past });
    await admitted.promise;
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const second = proofread(learner, { requestId: requestId(), text: `${clean} ${past}` });
    await viWaitForCalls(2);
    expect(sentMessages(1)[1].content).toContain(clean);
    expect(sentMessages(1)[1].content).not.toContain(past);
    pending.resolve(proofreadReply([fix]));
    const [a, b] = await Promise.all([first, second]);
    expect(a.suggestions).toHaveLength(1);
    expect(b.suggestions).toHaveLength(1);
    expect(a.suggestions[0].id).not.toBe(b.suggestions[0].id);

    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const forced = await proofread(learner, { requestId: requestId(), text: past, fresh: true });
    expect(forced.suggestions).toEqual([]);
    const cached = await proofread(learner, { requestId: requestId(), text: past });
    expect(cached.suggestions).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("isolates settings, learner, and a new epoch after forgetting", async () => {
    const { learner } = login();
    const { learner: other } = login();
    fetchMock.mockImplementation(() => Promise.resolve(proofreadReply([fix])));
    await proofread(learner, { requestId: requestId(), text: past });
    await proofread(learner, { requestId: requestId(), text: past }, { mode: "verify" });
    await proofread(other, { requestId: requestId(), text: past });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const erased = forgetTexts(learner.id);
    expect(erased.status).toBe("done");
    expect(db().prepare("SELECT 1 FROM sentence_results WHERE learner_id = ?").get(learner.id)).toBeUndefined();
    expect(db().prepare("SELECT 1 FROM sentence_results WHERE learner_id = ?").get(other.id)).toBeDefined();
    await proofread(learner, { requestId: requestId(), text: past, knownEpoch: erased.epoch });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("batches equal hashes by their local ranges through the real detector service", async () => {
    const { learner } = login();
    const field = `${past} ${past}`;
    const ranges = [{ start: past.length + 1, end: past.length + 4 }];
    const api = async (sentences: Parameters<typeof detect>[1]["sentences"]) => {
      const answer = await detect(learner, { requestId: requestId(), sentences });
      return { ok: true as const, results: answer.sentences.map((item) => ({
        hash: item.hash,
        scores: { correction: item.needs_correction, clarity: item.needs_clarity, word_choice: item.needs_word_choice },
      })) };
    };
    fetchMock.mockResolvedValueOnce(chatReply({ sentences: [scores(1)] }))
      .mockResolvedValueOnce(chatReply({ sentences: [scores(0)] }));
    const detector = new SentenceDetector({ detect: api });
    const input = () => ({ text: field, localRanges: ranges, holdRanges: [] });
    detector.flush(input);
    await viWaitForCalls(2);
    await vi.waitFor(() => expect(detector.getStatus()).toBe("idle"));
    expect(detector.flagsFor(field, [], ranges).map((flag) => flag.start)).toEqual([0]);
    detector.flush(input);
    await vi.waitFor(() => expect(detector.getStatus()).toBe("idle"));
    const hash = await hashText(past);
    const warm = await api([{ hash, text: past, localRanges: [{ start: 0, end: 2 }, { start: 1, end: 3 }] }]);
    expect(warm.results[0].scores.correction).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    detector.stop();
  });

  it("replays focus, edit, page change and restart with at least thirty percent fewer provider requests", async () => {
    const { learner: baseline } = login();
    const { learner: candidate } = login();
    const sequence = [
      { client: "desktop", text: past },
      { client: "desktop", text: clean },
      { client: "desktop", text: past },
      { client: "extension", text: past },
      { client: "desktop", text: another },
      { client: "desktop", text: clean, restart: true },
      { client: "extension", text: another },
      { client: "web", text: `${another} ${past}` },
    ] as const;
    fetchMock.mockImplementation(() => Promise.resolve(proofreadReply([])));
    const replay = async (learner: typeof baseline, fresh: boolean) => {
      const before = fetchMock.mock.calls.length;
      for (const event of sequence) {
        if ("restart" in event) closeDb();
        await proofread(learner, { requestId: requestId(), text: event.text, fresh }, { client: event.client });
      }
      return fetchMock.mock.calls.length - before;
    };
    const before = await replay(baseline, true);
    const after = await replay(candidate, false);
    expect({ before, after }).toEqual({ before: 8, after: 3 });
    expect((before - after) / before).toBeGreaterThanOrEqual(0.30);
  });
});

function scores(correction: number) {
  return { sentence_index: 0, needs_correction: correction, needs_clarity: 0, needs_word_choice: 0 };
}

function viWaitForCalls(count: number) {
  return vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(count));
}

// --- settings saves and the upgrade from build b7af8d8 (wave 109 A) -----------

const SITE = "http://localhost:3000";
const KEY_SECRET = "wave109 legacy fixture secret 0001";
const SENTENCE = "She go to school.";
const MIGRATED_PROOFREAD = "[gloss] sentence memory migrated=3 role=proofread client=desktop";
const goesFix = {
  sentence_index: 0,
  corrected: "She goes to school.",
  changes: [{ original: "go", replacement: "goes", reason: "Use the third-person verb form." }],
};
const choice = (model: string) => ({ provider: "openrouter", model });
// Save bodies as the choice route receives them. Settings A is the legacy fixture's.
const SETTINGS = {
  A: { task: "writing", primary: choice("test/model-a"), backup: choice("test/model-f1") },
  B: { task: "writing", primary: choice("test/model-b"), backup: choice("test/model-f1") },
  F: { task: "writing", primary: choice("test/model-a"), backup: choice("test/model-f2") },
  D: { task: "dictation", primary: choice("test/model-d"), backup: null },
};

// Routes in use: the imports above, or fresh instances after an engine restart.
let routes = { proofread: proofreadRoute, detect: detectRoute, choice: saveChoiceRoute };
const legacyDirs: string[] = [];

// Records each console.info line of the engine while a test runs.
function captureInfo(): () => string[] {
  let spy: { mock: { calls: unknown[][] }; mockRestore: () => void } | undefined;
  beforeEach(() => {
    spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => spy?.mockRestore());
  return () => (spy?.mock.calls ?? []).map((args) => args.map(String).join(" "));
}

// Sets the key secret that seals provider keys, and restores the environment and
// the database singleton after each test.
function useFixtureEnvironment(): void {
  let saved: { databasePath?: string; keySecret?: string } = {};
  beforeEach(() => {
    saved = { databasePath: process.env.GLOSSY_DATABASE_PATH, keySecret: process.env.GLOSSY_KEY_SECRET };
    process.env.GLOSSY_KEY_SECRET = KEY_SECRET;
  });
  afterEach(() => {
    closeDb();
    restoreVariable("GLOSSY_DATABASE_PATH", saved.databasePath);
    restoreVariable("GLOSSY_KEY_SECRET", saved.keySecret);
    routes = { proofread: proofreadRoute, detect: detectRoute, choice: saveChoiceRoute };
    sessionCookie = undefined;
    for (const dir of legacyDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
}

function restoreVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

interface LegacyFixture {
  file: string;
  token: string;
  learnerId: string;
  rows: LegacyRow[];
  lastMigration: string;
  hasKeyVersion: boolean;
}

// A database as build b7af8d8 left it, written by the fixture helper. The learner
// has a session the route handlers accept and, unless stored is false, an OpenRouter key.
function seedLegacy(options: {
  funding?: "byok" | "hosted";
  preferences?: { json: string; cacheRevision: number };
  storeKey?: boolean;
  ctx: string;
  items: { input: string; payload: unknown }[];
}): LegacyFixture {
  const dir = mkdtempSync(path.join(tmpdir(), "glossy-legacy-"));
  legacyDirs.push(dir);
  const file = path.join(dir, "test.db");
  writeLegacyKeyFile(file);
  const legacy: DatabaseSync = openLegacyDatabase(file);
  try {
    const createdAt = new Date().toISOString();
    const token = insertLegacyLearner(legacy, {
      id: LEGACY_LEARNER_ID, funding: options.funding ?? "byok", preferences: options.preferences ?? null, createdAt,
    });
    if (options.storeKey ?? true) storeLegacyProviderKey(legacy, LEGACY_LEARNER_ID);
    const rows = insertLegacySentenceRows(legacy, LEGACY_LEARNER_ID, options.ctx, options.items, createdAt);
    const last = legacy.prepare("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1").get();
    const columns = legacy.prepare("PRAGMA table_info(sentence_results)").all();
    return {
      file, token, learnerId: LEGACY_LEARNER_ID, rows,
      lastMigration: String(last?.name),
      hasKeyVersion: columns.some((column) => column.name === "key_version"),
    };
  } finally {
    legacy.close();
  }
}

// Settings A as the earlier build saved them, with the standard text answered under them.
function seedSettingsA(cacheRevision = 0): LegacyFixture {
  return seedLegacy({
    preferences: { json: LEGACY_PREFERENCES_A, cacheRevision },
    ctx: legacyProofreadContext("openrouter", "test/model-a", legacySettingsSnapshot(LEGACY_PREFERENCES_A, cacheRevision)),
    items: legacyStandardRows(),
  });
}

// Closes the database handle and opens the same file with the current engine, so
// the migrations after 0039 run now. Route modules are imported again, as a restart does.
async function restartEngine(legacy: LegacyFixture): Promise<void> {
  closeDb();
  sessionCookie = legacy.token;
  process.env.GLOSSY_DATABASE_PATH = legacy.file;
  vi.resetModules();
  const database = await import("@/server/db");
  database.getDb();
  routes = {
    proofread: (await import("@/app/api/proofread/route")).POST,
    detect: (await import("@/app/api/detect/route")).POST,
    choice: (await import("@/app/api/ai-settings/choice/route")).PUT,
  };
}

async function saveSettings(body: unknown): Promise<void> {
  const response = await routes.choice(new Request(`${SITE}/api/ai-settings/choice`, {
    method: "PUT", body: JSON.stringify(body),
  }));
  expect(response.status).toBe(200);
}

async function checkText(text: string, client = "desktop") {
  const id = requestId();
  const response = await routes.proofread(new Request(`${SITE}/api/proofread`, {
    method: "POST", headers: { "x-gloss-client": client }, body: JSON.stringify({ requestId: id, text }),
  }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { suggestions: { replacement: string }[] };
  return { requestId: id, replacements: body.suggestions.map((suggestion) => suggestion.replacement) };
}

async function checkDetect(text: string) {
  const id = requestId();
  const response = await routes.detect(new Request(`${SITE}/api/detect`, {
    method: "POST",
    headers: { "x-gloss-client": "desktop" },
    body: JSON.stringify({ requestId: id, sentences: [{ hash: await hashText(text), text }] }),
  }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { sentences: { needs_correction: number }[] };
  return { requestId: id, needsCorrection: body.sentences.map((sentence) => sentence.needs_correction) };
}

function cacheRevision(learnerId: string): number {
  return Number(db().prepare("SELECT cache_revision FROM learner_model_preferences WHERE learner_id = ?")
    .get(learnerId)?.cache_revision);
}

function sentenceVersions(learnerId: string): number[][] {
  return db().prepare("SELECT key_version, COUNT(*) AS n FROM sentence_results WHERE learner_id = ? GROUP BY key_version ORDER BY key_version")
    .all(learnerId).map((row) => [Number(row.key_version), Number(row.n)]);
}

function sentenceRowCount(learnerId: string): number {
  return Number(db().prepare("SELECT COUNT(*) AS n FROM sentence_results WHERE learner_id = ?").get(learnerId)?.n);
}

function legacyRowCount(learnerId: string): number {
  return Number(db().prepare("SELECT COUNT(*) AS n FROM sentence_memory_legacy WHERE learner_id = ?").get(learnerId)?.n);
}

function reservationFor(requestIdValue: string) {
  return db().prepare("SELECT 1 FROM usage_reservations WHERE request_id = ?").get(requestIdValue);
}

function checkRunCounts(requestIdValue: string) {
  return db().prepare("SELECT cached_sentences, sent_sentences FROM check_runs WHERE request_id = ?").get(requestIdValue);
}

function detectRunCounts(requestIdValue: string) {
  return db().prepare("SELECT cached_sentences, sent_sentences FROM detect_runs WHERE request_id = ?").get(requestIdValue);
}

async function withoutLegacyAnswerLookups<T>(check: () => Promise<T>): Promise<T> {
  const prepare = vi.spyOn(db(), "prepare");
  try {
    const result = await check();
    expect(prepare.mock.calls.map(([sql]) => sql).filter((sql) =>
      /SELECT .* FROM sentence_results\s+WHERE .*key_version = 1/.test(sql))).toEqual([]);
    return result;
  } finally {
    prepare.mockRestore();
  }
}

describe("model settings saves keep sentence answers", () => {
  useFixtureEnvironment();

  // T31: saves with identical values change nothing; a real change sends its check once.
  it("T31: identical saves keep the answer and a real change makes exactly one call", async () => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    sessionCookie = sessionToken;
    storeLegacyProviderKey(db(), learner.id);
    await saveSettings(SETTINGS.A);
    fetchMock.mockResolvedValueOnce(proofreadReply([goesFix]));
    const answered = await checkText(SENTENCE);
    expect(answered.replacements).toEqual(["goes"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const originalTime = "2026-01-01T00:00:00.000Z";
    db().prepare("UPDATE learner_model_preferences SET updated_at = ? WHERE learner_id = ?")
      .run(originalTime, learner.id);
    const revision = cacheRevision(learner.id);
    await saveSettings(SETTINGS.A);
    await saveSettings(SETTINGS.A);
    expect(cacheRevision(learner.id)).toBe(revision);
    expect(db().prepare("SELECT updated_at FROM learner_model_preferences WHERE learner_id = ?").get(learner.id))
      .toEqual({ updated_at: originalTime });

    const repeated = await checkText(SENTENCE);
    expect(repeated.replacements).toEqual(["goes"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(checkRunCounts(repeated.requestId)).toEqual({ cached_sentences: 1, sent_sentences: 0 });

    await saveSettings(SETTINGS.B);
    fetchMock.mockResolvedValueOnce(proofreadReply([goesFix]));
    await checkText(SENTENCE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("b7af8d8 sentence memory upgrade", () => {
  useFixtureEnvironment();
  beforeEach(() => { prompt.fixture = true; });
  afterEach(() => { prompt.fixture = false; });
  const engineLog = captureInfo();

  const memoryLines = () => engineLog().filter((line) => line.startsWith("[gloss] sentence memory"));

  // Steps (1) and (2) of the replay: the first check after the upgrade and a second one.
  // Nothing is sent, the three answers come from the fixture, and only one migration line appears.
  async function expectReplayFromLegacyAnswers(legacy: LegacyFixture): Promise<void> {
    await restartEngine(legacy);
    const first = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(first.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(reservationFor(first.requestId)).toBeUndefined();
    expect(checkRunCounts(first.requestId)).toEqual({ cached_sentences: 3, sent_sentences: 0 });
    expect(memoryLines()).toEqual([MIGRATED_PROOFREAD]);
    expect(sentenceVersions(legacy.learnerId)).toEqual([[2, 3]]);
    expect(legacyRowCount(legacy.learnerId)).toBe(0);

    const second = await withoutLegacyAnswerLookups(() => checkText(LEGACY_STANDARD_TEXT));
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(second.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(checkRunCounts(second.requestId)).toEqual({ cached_sentences: 3, sent_sentences: 0 });
    expect(memoryLines()).toEqual([MIGRATED_PROOFREAD]);
  }

  // T37 base: the full replay from the step table in D-plan section 7, wave 1.
  it("T37: a b7af8d8 database answers the standard text after the upgrade and keeps them through saves", async () => {
    const legacy = seedSettingsA(0);
    // (0) before the upgrade: the fixture carries the golden ids and context of build b7af8d8.
    expect(legacy.lastMigration).toBe("0039_sentence_results.sql");
    expect(legacy.hasKeyVersion).toBe(false);
    expect(legacyProofreadContext("openrouter", "test/model-a", legacySettingsSnapshot(LEGACY_PREFERENCES_A, 0)))
      .toBe(PINS.proofreadContextA);
    expect(legacy.rows.map((row) => row.id)).toEqual([
      PINS.proofreadSentenceIdA1, PINS.proofreadSentenceIdA2, PINS.proofreadSentenceIdA3,
    ]);

    // (1) and (2): the upgrade, then the same check again.
    await expectReplayFromLegacyAnswers(legacy);

    // (3) save B, then check: the three sentences go out once.
    await saveSettings(SETTINGS.B);
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const third = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const line of ["[0] I has a cat.", "[1] She go to school.", "[2] We was happy."]) {
      expect(sentMessages(0)[1].content).toContain(line);
    }
    expect(checkRunCounts(third.requestId)).toEqual({ cached_sentences: 0, sent_sentences: 3 });
    expect(sentenceRowCount(legacy.learnerId)).toBe(6);

    // (4) save A again, then check: the A answers are still there.
    await saveSettings(SETTINGS.A);
    const fourth = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fourth.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);

    // (5) save A once more without a change: the revision stays, and the check is a hit.
    const revision = cacheRevision(legacy.learnerId);
    await saveSettings(SETTINGS.A);
    expect(cacheRevision(legacy.learnerId)).toBe(revision);
    const fifth = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fifth.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(sentenceRowCount(legacy.learnerId)).toBe(6);
  });

  it("T37 a: a cache revision of 3 in the earlier row is upgraded the same way", async () => {
    const legacy = seedLegacy({
      preferences: { json: LEGACY_PREFERENCES_A, cacheRevision: 3 },
      ctx: legacyProofreadContext("openrouter", "test/model-a", legacySettingsSnapshot(LEGACY_PREFERENCES_A, 3)),
      items: legacyStandardRows(),
    });
    await expectReplayFromLegacyAnswers(legacy);
  });

  it("T37 b: a hosted learner without a key upgrades its answers", async () => {
    const legacy = seedLegacy({
      funding: "hosted",
      storeKey: false,
      ctx: legacyProofreadContext("openrouter", ENV.OPENROUTER_FAST_MODEL, null),
      items: legacyStandardRows(),
    });
    expect(legacyProofreadContext("openrouter", ENV.OPENROUTER_FAST_MODEL, null)).toBe(PINS.proofreadContextHosted);
    await expectReplayFromLegacyAnswers(legacy);
  });

  it("T37 c: a BYOK learner without a preferences row upgrades its answers", async () => {
    const legacy = seedLegacy({
      ctx: legacyProofreadContext("openrouter", ENV.OPENROUTER_FAST_MODEL, ""),
      items: legacyStandardRows(),
    });
    expect(legacyProofreadContext("openrouter", ENV.OPENROUTER_FAST_MODEL, "")).toBe(PINS.proofreadContextNoPreferences);
    await expectReplayFromLegacyAnswers(legacy);
  });

  it("T37 d: a b7af8d8 detect answer is reused on the first detect of the same sentence", async () => {
    const legacy = seedLegacy({
      preferences: { json: LEGACY_PREFERENCES_A, cacheRevision: 0 },
      ctx: PINS.detectContextA,
      items: [legacyDetectRow()],
    });
    expect(legacy.rows[0].id).toBe(PINS.detectSentenceIdA2);
    await restartEngine(legacy);
    const first = await checkDetect(SENTENCE);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(first.needsCorrection).toEqual([1]);
    expect(reservationFor(first.requestId)).toBeUndefined();
    expect(detectRunCounts(first.requestId)).toEqual({ cached_sentences: 1, sent_sentences: 0 });
    expect(memoryLines()).toEqual(["[gloss] sentence memory migrated=1 role=detect client=desktop"]);
    expect(legacyRowCount(legacy.learnerId)).toBe(0);

    const second = await withoutLegacyAnswerLookups(() => checkDetect(SENTENCE));
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(second.needsCorrection).toEqual([1]);
    expect(detectRunCounts(second.requestId)).toEqual({ cached_sentences: 1, sent_sentences: 0 });
    expect(memoryLines()).toHaveLength(1);
  });

  // Variant e: the snapshot is frozen at the upgrade, so later saves do not hide the earlier answers.
  it("T37 e: saves after the upgrade do not hide the answers frozen at the upgrade", async () => {
    const legacy = seedSettingsA(0);
    await restartEngine(legacy);
    await saveSettings(SETTINGS.B);
    await saveSettings(SETTINGS.A);
    const first = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(first.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(memoryLines()).toEqual([MIGRATED_PROOFREAD]);
    expect(checkRunCounts(first.requestId)).toEqual({ cached_sentences: 3, sent_sentences: 0 });
  });

  // Variant f: only the fallback differs, so the earlier answers stay for A and F sends its own check.
  it("T37 f: a fallback-only change sends the check once and A still finds its answers", async () => {
    const legacy = seedSettingsA(0);
    await restartEngine(legacy);
    const frozen = db().prepare("SELECT * FROM sentence_memory_legacy WHERE learner_id = ?");
    const before = frozen.get(legacy.learnerId);
    const oldRows = db().prepare(`SELECT id, ctx, nonce, ciphertext FROM sentence_results
      WHERE learner_id = ? AND key_version = 1 ORDER BY id`);
    const beforeRows = oldRows.all(legacy.learnerId);
    await saveSettings(SETTINGS.F);
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const underF = await withoutLegacyAnswerLookups(() => checkText(LEGACY_STANDARD_TEXT));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const line of ["[0] I has a cat.", "[1] She go to school.", "[2] We was happy."]) {
      expect(sentMessages(0)[1].content).toContain(line);
    }
    expect(checkRunCounts(underF.requestId)).toEqual({ cached_sentences: 0, sent_sentences: 3 });
    expect(memoryLines()).toEqual([]);
    expect(frozen.get(legacy.learnerId)).toEqual(before);
    expect(oldRows.all(legacy.learnerId)).toEqual(beforeRows);
    expect(sentenceVersions(legacy.learnerId)).toEqual([[1, 3], [2, 3]]);

    await saveSettings(SETTINGS.A);
    const underA = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(underA.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(memoryLines()).toEqual([MIGRATED_PROOFREAD]);
    expect(checkRunCounts(underA.requestId)).toEqual({ cached_sentences: 3, sent_sentences: 0 });
    expect(reservationFor(underA.requestId)).toBeUndefined();
    expect(sentenceVersions(legacy.learnerId)).toEqual([[2, 6]]);
    expect(legacyRowCount(legacy.learnerId)).toBe(0);
  });

  // Variant g: only dictation changes, and writing keeps its context, so the earlier answers apply.
  it("T37 g: a change to another task keeps the writing answers", async () => {
    const legacy = seedSettingsA(0);
    await restartEngine(legacy);
    await saveSettings(SETTINGS.D);
    const first = await checkText(LEGACY_STANDARD_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(first.replacements).toEqual(LEGACY_PROOFREAD_REPLACEMENTS);
    expect(memoryLines()).toEqual([MIGRATED_PROOFREAD]);
    expect(checkRunCounts(first.requestId)).toEqual({ cached_sentences: 3, sent_sentences: 0 });
  });
});

describe("sentence reuse log names the client", () => {
  const engineLog = captureInfo();

  it("[gloss] sentence reuse ends with the client that sent the check", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(proofreadReply([fix]));
    await proofread(learner, { requestId: requestId(), text: past }, { client: "desktop" });
    await proofread(learner, { requestId: requestId(), text: past }, { client: "extension" });
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    await proofread(learner, { requestId: requestId(), text: clean });
    expect(engineLog().filter((line) => line.startsWith("[gloss] sentence reuse"))).toEqual([
      "[gloss] sentence reuse role=proofread client=desktop cached=0 sent=1",
      "[gloss] sentence reuse role=proofread client=extension cached=1 sent=0",
      "[gloss] sentence reuse role=proofread client=unknown cached=0 sent=1",
    ]);
  });

  it("[gloss] sentence reuse for detect names the client too", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(chatReply({ sentences: [scores(0)] }));
    await detect(learner, { requestId: requestId(), sentences: [{ hash: await hashText(past), text: past }] }, { client: "web" });
    expect(engineLog().filter((line) => line.startsWith("[gloss] sentence reuse"))).toEqual([
      "[gloss] sentence reuse role=detect client=web cached=0 sent=1",
    ]);
  });
});

describe("memory-only proofread lookups", () => {
  const engineLog = captureInfo();
  function browserLogin() {
    const result = login();
    sessionCookie = result.sessionToken;
    return result;
  }

  const fixSentence = "She go to school.";
  const cleanSentence = "We keep the door open.";
  const unknownSentence = "Clean start here.";
  const sheFix = {
    sentence_index: 0,
    corrected: "She goes to school.",
    changes: [{ original: "go", replacement: "goes", reason: "Use the third-person verb form." }],
  };

  function postProofread(body: unknown, client?: string) {
    return proofreadRoute(new Request("http://localhost/api/proofread", {
      method: "POST",
      headers: client === undefined ? {} : { "x-gloss-client": client },
      body: JSON.stringify(body),
    }));
  }

  async function warm(text: string, corrections: unknown[]) {
    fetchMock.mockResolvedValueOnce(proofreadReply(corrections));
    const response = await postProofread({ requestId: requestId(), text }, "desktop");
    expect(response.status).toBe(200);
    return ProofreadResponse.parse(await response.json());
  }

  it("parses memory-only requests and keeps the normal explicit sentence limit", () => {
    const id = requestId();
    const parsed = ProofreadRequest.parse({ requestId: id, memoryOnly: true, sentences: [fixSentence] });
    expect(parsed).toMatchObject({ requestId: id, memoryOnly: true, sentences: [fixSentence], text: fixSentence });
    expect(() => ProofreadRequest.parse({ requestId: id, memoryOnly: true, fresh: true, sentences: [fixSentence] })).toThrow();
    expect(() => ProofreadRequest.parse({ requestId: id, memoryOnly: true, sentences: [] })).toThrow();
    expect(() => ProofreadRequest.parse({ requestId: id, memoryOnly: true })).toThrow();
    expect(() => ProofreadRequest.parse({
      requestId: id, memoryOnly: true, sentences: Array.from({ length: 257 }, (_, index) => `Item ${index} works.`),
    })).toThrow();
    expect(() => ProofreadRequest.parse({
      requestId: id, memoryOnly: true, sentences: ["a".repeat(4000), "b".repeat(4000)],
    })).toThrow();
    expect(() => ProofreadRequest.parse({
      requestId: id, memoryOnly: true, sentences: [fixSentence], text: cleanSentence,
    })).toThrow();
    expect(() => ProofreadRequest.parse({ requestId: id, sentences: [fixSentence] })).toThrow();
    const nine = Array.from({ length: 9 }, (_, index) => `Item ${index} works.`);
    expect(() => ProofreadRequest.parse({ requestId: id, text: nine.join(" "), sentences: nine })).toThrow();
  });

  it("answers known clean and fixed sentences with UTF-16 ranges and lists unknown positions", async () => {
    const { learner } = browserLogin();
    await warm(`${fixSentence} ${cleanSentence}`, [sheFix]);
    const reservations = db().prepare("SELECT COUNT(*) AS n FROM usage_reservations").get();
    const id = requestId();
    const response = await postProofread({
      requestId: id, memoryOnly: true, knownEpoch: 0, sentences: [unknownSentence, fixSentence, cleanSentence],
    }, "desktop");
    expect(response.status).toBe(200);
    const body = ProofreadResponse.parse(await response.json());
    expect(body.unknown).toEqual([0]);
    expect(body.suggestions).toEqual([expect.objectContaining({
      start: 22, end: 24, original: "go", replacement: "goes", category: "error", source: "ai",
    })]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()).toEqual(reservations);
    expect(db().prepare(
      "SELECT purpose, client, status, cached_sentences, sent_sentences FROM check_runs WHERE id = ?",
    ).get(body.checkRunId)).toEqual({
      purpose: "proofread", client: "desktop", status: "ok", cached_sentences: 2, sent_sentences: 0,
    });
    expect(engineLog().at(-1)).toBe("[gloss] sentence reuse role=proofread client=desktop cached=2 sent=0");
    expect(decideSuggestion(learner, body.suggestions[0].id, "accepted").status).toBe("accepted");

    const replay = await postProofread({
      requestId: id, memoryOnly: true, sentences: [unknownSentence, fixSentence, cleanSentence],
    }, "desktop");
    expect(replay.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers a full miss with every position unknown and no model call or reservation", async () => {
    const { learner } = browserLogin();
    const response = await postProofread({
      requestId: requestId(), memoryOnly: true, sentences: ["Alpha one works.", "Beta two works."],
    }, "extension");
    expect(response.status).toBe(200);
    const body = ProofreadResponse.parse(await response.json());
    expect(body.suggestions).toEqual([]);
    expect(body.unknown).toEqual([0, 1]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ?").get(learner.id))
      .toEqual({ n: 0 });
    expect(db().prepare(
      "SELECT purpose, client, status, cached_sentences, sent_sentences FROM check_runs WHERE id = ?",
    ).get(body.checkRunId)).toEqual({
      purpose: "proofread", client: "extension", status: "ok", cached_sentences: 0, sent_sentences: 0,
    });
  });

  it("accepts twelve sentences in one memory-only lookup and caps memory-only at 256", async () => {
    browserLogin();
    await warm(fixSentence, [sheFix]);
    const unknown = Array.from({ length: 11 }, (_, index) => `Thing number ${index + 1} happens.`);
    const sentences = [...unknown.slice(0, 3), fixSentence, ...unknown.slice(3)];
    const response = await postProofread({ requestId: requestId(), memoryOnly: true, sentences }, "extension");
    expect(response.status).toBe(200);
    const body = ProofreadResponse.parse(await response.json());
    expect(body.unknown).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(body.suggestions).toHaveLength(1);
    const prefix = sentences.slice(0, 3).join(" ").length + 1;
    expect(body.suggestions[0]).toMatchObject({ start: prefix + 4, end: prefix + 6, original: "go", replacement: "goes" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const normal = await postProofread({
      requestId: requestId(), text: sentences.join(" "), sentences,
    }, "desktop");
    expect(normal.status).toBe(400);
    const tooMany = await postProofread({
      requestId: requestId(), memoryOnly: true,
      sentences: Array.from({ length: 257 }, (_, index) => `Item ${index} works.`),
    }, "extension");
    expect(tooMany.status).toBe(400);
    const tooLong = await postProofread({
      requestId: requestId(), memoryOnly: true, sentences: ["a".repeat(4000), "b".repeat(4000)],
    }, "extension");
    expect(tooLong.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not join or wait for an in-flight model call", async () => {
    const { learner } = browserLogin();
    const pending = Promise.withResolvers<Response>();
    let admitted!: () => void;
    const started = new Promise<void>((resolve) => { admitted = resolve; });
    fetchMock.mockImplementationOnce(() => {
      admitted();
      return pending.promise;
    });
    const inFlight = postProofread({ requestId: requestId(), text: fixSentence }, "desktop");
    await started;
    const response = await postProofread({
      requestId: requestId(), memoryOnly: true, sentences: [fixSentence, cleanSentence],
    }, "desktop");
    expect(response.status).toBe(200);
    const body = ProofreadResponse.parse(await response.json());
    expect(body.suggestions).toEqual([]);
    expect(body.unknown).toEqual([0, 1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ?").get(learner.id))
      .toEqual({ n: 1 });
    expect(db().prepare(
      "SELECT cached_sentences, sent_sentences FROM check_runs WHERE id = ?",
    ).get(body.checkRunId)).toEqual({ cached_sentences: 0, sent_sentences: 0 });

    pending.resolve(proofreadReply([sheFix]));
    const answered = await inFlight;
    expect(answered.status).toBe(200);
    const after = await postProofread({
      requestId: requestId(), memoryOnly: true, sentences: [fixSentence],
    }, "desktop");
    expect(after.status).toBe(200);
    const afterBody = ProofreadResponse.parse(await after.json());
    expect(afterBody.unknown).toEqual([]);
    expect(afterBody.suggestions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale epoch and returns unknown after texts were forgotten", async () => {
    const { learner } = browserLogin();
    await warm(fixSentence, [sheFix]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const erased = forgetTexts(learner.id);
    expect(erased.status).toBe("done");
    const stale = await postProofread({
      requestId: requestId(), memoryOnly: true, knownEpoch: 0, sentences: [fixSentence],
    }, "desktop");
    expect(stale.status).toBe(409);
    const legacy = await postProofread({
      requestId: requestId(), memoryOnly: true, sentences: [fixSentence],
    }, "desktop");
    expect(legacy.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const current = await postProofread({
      requestId: requestId(), memoryOnly: true, knownEpoch: erased.epoch, sentences: [fixSentence],
    }, "desktop");
    expect(current.status).toBe(200);
    const body = ProofreadResponse.parse(await current.json());
    expect(body.unknown).toEqual([0]);
    expect(body.suggestions).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare("SELECT COUNT(*) AS n FROM check_runs WHERE learner_id = ?").get(learner.id)).toEqual({ n: 2 });
  });

  it("treats an unconfigured model route as an empty lookup, not a failure", async () => {
    browserLogin();
    await warm(fixSentence, [sheFix]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const saved = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      const response = await postProofread({
        requestId: requestId(), memoryOnly: true, knownEpoch: 0, sentences: [fixSentence],
      }, "desktop");
      expect(response.status).toBe(200);
      const body = ProofreadResponse.parse(await response.json());
      expect(body.unknown).toEqual([0]);
      expect(body.suggestions).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(db().prepare(
        "SELECT provider, model, cached_sentences, sent_sentences FROM check_runs WHERE id = ?",
      ).get(body.checkRunId)).toEqual({ provider: "-", model: "-", cached_sentences: 0, sent_sentences: 0 });
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
    const restored = await postProofread({
      requestId: requestId(), memoryOnly: true, knownEpoch: 0, sentences: [fixSentence],
    }, "desktop");
    expect(restored.status).toBe(200);
    const body = ProofreadResponse.parse(await restored.json());
    expect(body.unknown).toEqual([]);
    expect(body.suggestions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("web Check with AI retries only missing sentences even with the legacy fresh bit", async () => {
    browserLogin();
    const phrases = ["She go to school.", "We was happy.", "They has two cats."];
    const text = phrases.join(" ");
    await warm(phrases[0], [sheFix]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(new Response("provider down", { status: 500 }));
    const first = await postProofread({ requestId: requestId(), text, fresh: true }, "web");
    expect(first.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentMessages(1)[1].content).toContain(phrases[1]);
    expect(sentMessages(1)[1].content).toContain(phrases[2]);
    expect(sentMessages(1)[1].content).not.toContain(phrases[0]);

    fetchMock.mockResolvedValueOnce(proofreadReply([
      { sentence_index: 0, corrected: "We were happy.", changes: [] },
      { sentence_index: 1, corrected: "They have two cats.", changes: [] },
    ]));
    const retry = await postProofread({ requestId: requestId(), text, fresh: true }, "web");
    expect(retry.status).toBe(200);
    const body = ProofreadResponse.parse(await retry.json());
    expect(body.suggestions.map(({ start, end, original, replacement }) => ({
      start, end, original, replacement,
    }))).toEqual([
      { start: 4, end: 6, original: "go", replacement: "goes" },
      { start: 21, end: 24, original: "was", replacement: "were" },
      { start: 37, end: 40, original: "has", replacement: "have" },
    ]);
    expect(body.unknown).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentMessages(2)[1].content).toContain(phrases[1]);
    expect(sentMessages(2)[1].content).toContain(phrases[2]);
    expect(sentMessages(2)[1].content).not.toContain(phrases[0]);
    expect(db().prepare(
      "SELECT cached_sentences, sent_sentences, status FROM check_runs WHERE id = ?",
    ).get(body.checkRunId)).toEqual({ cached_sentences: 1, sent_sentences: 2, status: "ok" });
  });

  it("keeps fresh for non-web callers", async () => {
    browserLogin();
    await warm(fixSentence, [sheFix]);
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const response = await postProofread({
      requestId: requestId(), text: fixSentence, fresh: true,
    }, "desktop");
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentMessages(1)[1].content).toContain(fixSentence);
  });
});
