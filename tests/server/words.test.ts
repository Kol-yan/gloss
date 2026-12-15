import { describe, expect, it, vi } from "vitest";
import { WordStatusResponse, WordsResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as wordsRoute } from "@/app/api/words/route";
import { POST as wordStatusRoute } from "@/app/api/words/[expressionId]/route";
import { POST as undoRoute } from "@/app/api/words/[expressionId]/undo/route";
import { setWordStatus, undoWordMove, WORD_MOVE_UNDO_MS } from "@/server/learning/priority/engine";
import { rebuildLearningProgress } from "@/server/learning/events";
import {
  pickWordCheckEntries,
  recordWordCheckAnswers,
} from "@/server/learning/onboarding/word-check";
import { normalizeWord } from "@/server/learning/priority/intake";
import { practiceTranslationCacheKey } from "@/server/practice/translations";
import { newId } from "@/server/ids";
import { starterSet } from "@/server/learning/starter";
import { db, installApp, login, seedExpression, session } from "./helpers/app";

installApp();

const NOW = new Date("2026-11-04T09:00:00.000Z");

function get(query = "") {
  return wordsRoute(new Request(`http://localhost/api/words${query}`));
}

function seedProgress(
  learnerId: string,
  over: {
    text: string;
    source?: string;
    status?: string;
    answers?: number;
  },
) {
  const iso = NOW.toISOString();
  db().prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung,
        answers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'common', 1, ?, ?, ?)`,
  ).run(
    newId(),
    learnerId,
    over.text,
    normalizeWord(over.text),
    over.source ?? "starter",
    over.status ?? "learning",
    over.answers ?? 0,
    iso,
    iso,
  );
}

function rowCounts(learnerId: string) {
  const progress = db()
    .prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?")
    .get(learnerId) as unknown as { n: number };
  const expressions = db()
    .prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?")
    .get(learnerId) as unknown as { n: number };
  return { progress: progress.n, expressions: expressions.n };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT = Date.now() - 10 * DAY_MS;

function seedUse(
  learnerId: string,
  expressionId: string,
  kind: "independent_writing" | "independent_speaking",
  documentId: string,
  at: number,
) {
  db().prepare(
    `INSERT INTO evidence_events
       (id, learner_id, expression_id, kind, created_at, document_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(newId(), learnerId, expressionId, kind, new Date(at).toISOString(), documentId);
}

function seedSavedPracticeDetailsWithDistinctEngineId(learnerId: string, text: string) {
  const saved = seedExpression(learnerId, { text, meaning: "a stored meaning" });
  const engineWordId = newId();
  const createdAt = NOW.toISOString();
  db().prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'starter', 'learning', 'common', 1, ?, ?)`)
    .run(engineWordId, learnerId, text, normalizeWord(text), createdAt, createdAt);
  db().prepare(`INSERT INTO practice_word_data
    (learner_id, expression_id, translation, source, updated_at)
    VALUES (?, ?, ?, 'model', ?)`)
    .run(learnerId, engineWordId, "Saved translation", createdAt);
  db().prepare(`INSERT INTO practice_exercise_pool
    (id, learner_id, expression_id, rung, sentence, sentence_hash, prompt, options_json, answer, hint, example, created_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, NULL, ?, ?, ?, ?)`)
    .run(newId(), learnerId, engineWordId, "We used the expression in a saved example.", "distinct-id-hash",
      "Choose the meaning", text, "Think about the situation", "Saved example sentence.", createdAt);
  return { saved, engineWordId };
}

function cacheTranslation(learnerId: string, word: string, meaning: string, translation: string) {
  const createdAt = NOW.toISOString();
  db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learnerId);
  db().prepare(`INSERT INTO practice_translations
    (cache_key, status, translation, created_at, updated_at)
    VALUES (?, 'ready', ?, ?, ?)`)
    .run(practiceTranslationCacheKey({ word, meaning, language: "es" }), translation, createdAt, createdAt);
}

describe("GET /api/words", () => {
  it("combines saved expressions with word check progress", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    const round = pickWordCheckEntries(learner, { db: db(), now: NOW });
    const [edge] = round.entries;
    recordWordCheckAnswers(learner, [{ id: edge.id, answer: "know_unused" }], { db: db(), now: NOW });
    seedProgress(learner, { text: "starter-example", source: "starter" });

    const response = await get();
    expect(response.status).toBe(200);
    const body = WordsResponse.parse(await response.json());
    const texts = body.words.map((word) => word.expression.text);
    expect(texts).toContain("resolve");
    expect(texts).toContain(edge.text);
    const edgeWord = body.words.find((word) => word.expression.text === edge.text);
    expect(edgeWord).toMatchObject({ status: "ready", source: "word_check", expressionId: null });
    expect(edgeWord?.expression.ipa).toBe(starterSet().byText.get(normalizeWord(edge.text))?.pronunciation ?? null);
    expect(edgeWord?.reason).toMatch(/^You know this word but have not used it on your own yet\./);
    expect(body.words.find((word) => word.expression.text === "starter-example")?.reason)
      .toBe("This word was in your starting vocabulary set. It is a common English word.");
    const saved = body.words.find((word) => word.expression.text === "resolve");
    expect(saved).toMatchObject({ source: "saved" });
    expect(saved?.expressionId).toBeTruthy();
    expect(saved?.expression.meaning).toBe("to find a solution");
    expect(saved?.reason).toMatch(/^You saved this word to learn\./);
    expect(saved?.example).toBeTruthy();
    expect(saved).toHaveProperty("translation");
  });

  it("shows each word once, preferring the saved expression", async () => {
    const learner = login("pilot").learner.id;
    const round = pickWordCheckEntries(learner, { db: db(), now: NOW });
    const [target] = round.entries;
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "new" }], { db: db(), now: NOW });
    // The learner later saves the same word with different casing: one entry,
    // with the saved meaning and identity.
    seedExpression(learner, { text: ` ${target.text.toUpperCase()} `, meaning: "saved meaning" });

    const body = WordsResponse.parse(await (await get()).json());
    const matches = body.words.filter(
      (word) => normalizeWord(word.expression.text) === normalizeWord(target.text),
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ source: "word_check" });
    expect(matches[0].expression.meaning).toBe("saved meaning");
    expect(matches[0].expressionId).toBeTruthy();
    expect(matches[0].expression.ipa).toBe(starterSet().byText.get(normalizeWord(target.text))?.pronunciation ?? null);
    // The word is drawn at random, so only the progress part of the line is fixed.
    expect(matches[0].reason).toMatch(/^You saved this word to learn\./);
  });

  it("returns a cached language-specific practice translation and example", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "custom expression", meaning: "a stored meaning" });
    const createdAt = NOW.toISOString();
    db().prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'saved', 'learning', 'common', 1, ?, ?)`)
      .run(saved.expressionId, learner, "custom expression", normalizeWord("custom expression"), createdAt, createdAt);
    db().prepare(`INSERT INTO practice_word_data
      (learner_id, expression_id, translation, source, updated_at)
      VALUES (?, ?, ?, 'model', ?)`)
      .run(learner, saved.expressionId, "Saved translation", createdAt);
    db().prepare(`INSERT INTO practice_exercise_pool
      (id, learner_id, expression_id, rung, sentence, sentence_hash, prompt, options_json, answer, hint, example, created_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, NULL, ?, ?, ?, ?)`)
      .run(newId(), learner, saved.expressionId, "We used the expression in a saved example.", "test-hash",
        "Choose the meaning", "custom expression", "Think about the situation", "Saved example sentence.", createdAt);
    cacheTranslation(learner, "custom expression", "a stored meaning", "significado guardado");

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toContainEqual(expect.objectContaining({
      expressionId: saved.expressionId,
      translation: "significado guardado",
      example: "Saved example sentence.",
    }));
  });

  it("finds a saved translation when the engine word has a different ID", async () => {
    const learner = login("pilot").learner.id;
    const phrase = "translation test phrase";
    const { saved, engineWordId } = seedSavedPracticeDetailsWithDistinctEngineId(learner, phrase);
    cacheTranslation(learner, phrase, "a stored meaning", "significado compartido");

    expect(engineWordId).not.toBe(saved.expressionId);
    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.text === "translation test phrase");
    expect(word).toMatchObject({ expressionId: saved.expressionId, translation: "significado compartido" });
  });

  it("does not expose legacy translations before a learner chooses a language", async () => {
    const learner = login("pilot").learner.id;
    const { saved } = seedSavedPracticeDetailsWithDistinctEngineId(learner, "legacy translated phrase");
    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.id === saved.expressionId);
    expect(word?.translation).toBeNull();
  });

  it.each(["en", "none"])("does not return a cached translation when the learner chooses %s", async (language) => {
    const learner = login("pilot").learner.id;
    const { saved } = seedSavedPracticeDetailsWithDistinctEngineId(learner, `hidden translation ${language}`);
    cacheTranslation(learner, `hidden translation ${language}`, "a stored meaning", "significado guardado");
    db().prepare("UPDATE learners SET translation_language = ? WHERE id = ?").run(language, learner);
    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.id === saved.expressionId);
    expect(word?.translation).toBeNull();
  });

  it("finds a saved example when the engine word has a different ID", async () => {
    const learner = login("pilot").learner.id;
    const { saved, engineWordId } = seedSavedPracticeDetailsWithDistinctEngineId(learner, "example test phrase");

    expect(engineWordId).not.toBe(saved.expressionId);
    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.text === "example test phrase");
    expect(word).toMatchObject({ expressionId: saved.expressionId, example: "Saved example sentence." });
  });

  it("does not expose saved examples carrying an internal variation marker", async () => {
    const learner = login("pilot").learner.id;
    const { engineWordId } = seedSavedPracticeDetailsWithDistinctEngineId(learner, "custom marker phrase");
    db().prepare("UPDATE practice_exercise_pool SET example = ? WHERE learner_id = ? AND expression_id = ?")
      .run("We used custom marker phrase in a short update for batch abcdef12.", learner, engineWordId);

    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.text === "custom marker phrase");
    expect(word?.example ?? "").not.toMatch(/\bbatch\s+[0-9a-f]{8}\b/i);
  });

  it("returns stored word details, keeps distinct engine identity and isolates learners", async () => {
    const first = login("pilot").learner.id;
    const phrase = "detail test phrase";
    const { saved, engineWordId } = seedSavedPracticeDetailsWithDistinctEngineId(first, phrase);
    expect(engineWordId).not.toBe(saved.expressionId);
    db().prepare(`UPDATE practice_word_data
      SET origin = ?, morphology = ?, part_of_speech = ?, collocations_json = ?
      WHERE learner_id = ? AND expression_id = ?`)
      .run(
        "A native formation note.",
        "A base plus a neutral ending.",
        "noun",
        JSON.stringify([
          "detail test phrase in use",
          "detail test phrase in context",
          "detail test phrase in practice",
        ]),
        first,
        engineWordId,
      );
    const firstCookie = session.cookie;

    const second = login("pilot").learner.id;
    expect(second).not.toBe(first);
    seedExpression(second, { text: phrase, meaning: "other meaning" });

    const foreignBody = WordsResponse.parse(await (await get()).json());
    const foreign = foreignBody.words.find((entry) => entry.expression.text === phrase);
    expect(foreign?.details).toEqual({ partOfSpeech: null, origin: null, morphology: null, collocations: [] });

    session.cookie = firstCookie;
    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.text === phrase);
    expect(word).toMatchObject({ expressionId: saved.expressionId });
    expect(word?.details).toEqual({
      partOfSpeech: "noun",
      origin: "A native formation note.",
      morphology: "A base plus a neutral ending.",
      collocations: [
        "detail test phrase in use",
        "detail test phrase in context",
        "detail test phrase in practice",
      ],
    });
    expect(word).not.toHaveProperty("wordFamily");
  });

  it("falls back to curated starter details when the engine stored none", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "resolve" });
    const starter = starterSet().byText.get(normalizeWord("resolve"));
    expect(starter).toBeTruthy();

    const body = WordsResponse.parse(await (await get()).json());
    const word = body.words.find((entry) => entry.expression.text === "resolve");
    expect(word?.details).toEqual({
      partOfSpeech: starter?.partOfSpeech ?? null,
      origin: starter?.origin ?? null,
      morphology: starter?.morphology ?? null,
      collocations: starter?.collocations ?? [],
    });
  });

  it("never invents active for a saved word the learner already uses", async () => {
    const learner = login("pilot").learner.id;
    const seeded = seedExpression(learner, { text: "chat", meaning: "to talk" });
    db().prepare("UPDATE expressions SET familiarity = 'used' WHERE id = ?").run(seeded.expressionId);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ status: "learning", source: "saved" });
  });

  it("keeps hidden words out of My words", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "visible", meaning: "seen" });
    seedProgress(learner, { text: "buried", status: "hidden" });
    // A saved word the learner hid stays hidden even though the saved
    // expression is still there.
    const hidden = seedExpression(learner, { text: "tucked away", meaning: "hidden" });
    db().prepare(
      `INSERT INTO word_progress
         (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'word_check', 'hidden', 'common', 1, ?, ?)`,
    ).run(
      newId(), learner, "tucked away", normalizeWord("tucked away"),
      NOW.toISOString(), NOW.toISOString(),
    );
    void hidden;

    const body = WordsResponse.parse(await (await get()).json());
    const texts = body.words.map((word) => word.expression.text);
    expect(texts).toContain("visible");
    expect(texts).not.toContain("buried");
    expect(texts).not.toContain("tucked away");
  });

  it("searches by meaning and sorts or filters the learner's words", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "zebra", meaning: "an alpha animal" });
    seedExpression(learner, { text: "alpha", meaning: "a first option" });
    seedProgress(learner, { text: "ready item", status: "ready" });
    seedProgress(learner, { text: "hidden item", status: "hidden" });

    const searched = WordsResponse.parse(await (await get("?search=alpha&sort=alpha")).json());
    expect(searched.words.map((word) => word.expression.text)).toEqual(["alpha", "zebra"]);

    const byState = WordsResponse.parse(await (await get("?status=ready&sort=status")).json());
    expect(byState.words.map((word) => word.expression.text)).toEqual(["ready item"]);

    const hidden = WordsResponse.parse(await (await get("?status=hidden")).json());
    expect(hidden.words.map((word) => word.expression.text)).toEqual(["hidden item"]);

    const alphabetical = WordsResponse.parse(await (await get("?sort=alpha")).json());
    expect(alphabetical.words.map((word) => word.expression.text)).toEqual(["alpha", "ready item", "zebra"]);
  });

  it("rejects unknown word-list query values", async () => {
    login("pilot");
    expect((await get("?sort=unknown")).status).toBe(400);
    expect((await get("?status=all")).status).toBe(400);
  });

  it("isolates learners and never mutates on read", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedProgress(learner, { text: "starter word" });
    const before = rowCounts(learner);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(2);
    expect(rowCounts(learner)).toEqual(before);

    const other = login("pilot").learner.id;
    const alone = WordsResponse.parse(await (await get()).json());
    expect(alone.words).toHaveLength(0);
    expect(rowCounts(other)).toEqual({ progress: 0, expressions: 0 });
  });

  it("shows accepted spaced independent uses, not raw journal events", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedUse(learner, saved.expressionId, "independent_writing", "doc-1", RECENT);
    // The same day and one day short of the gap do not count.
    seedUse(learner, saved.expressionId, "independent_speaking", "doc-2", RECENT + 2 * DAY_MS);
    seedUse(learner, saved.expressionId, "independent_writing", "doc-3", RECENT + 3 * DAY_MS);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ activeProgress: { acceptedUses: 2, requiredUses: 2 } });
  });

  it("counts speech and writing once per document and shares the word identity", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedUse(learner, saved.expressionId, "independent_writing", "doc-1", RECENT);
    seedUse(learner, saved.expressionId, "independent_speaking", "speech:one", RECENT);

    const sameDay = WordsResponse.parse(await (await get()).json());
    expect(sameDay.words[0].activeProgress).toEqual({ acceptedUses: 1, requiredUses: 2 });

    seedUse(learner, saved.expressionId, "independent_speaking", "speech:two", RECENT + 3 * DAY_MS);
    const later = WordsResponse.parse(await (await get()).json());
    expect(later.words[0].activeProgress).toEqual({ acceptedUses: 2, requiredUses: 2 });
  });

  it("caps progress at the two accepted uses even after more spaced use", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    for (let index = 0; index < 4; index += 1) {
      seedUse(learner, saved.expressionId, "independent_writing", `doc-${index}`, RECENT + index * 3 * DAY_MS);
    }

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words[0].activeProgress).toEqual({ acceptedUses: 2, requiredUses: 2 });
  });

  it("ignores an unreadable journal timestamp instead of failing the list", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    db().prepare(
      `INSERT INTO evidence_events
         (id, learner_id, expression_id, kind, created_at, document_id)
       VALUES (?, ?, ?, 'independent_writing', '0000-not-a-date', 'doc-bad')`,
    ).run(newId(), learner, saved.expressionId);
    seedUse(learner, saved.expressionId, "independent_speaking", "speech:one", RECENT);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words[0].activeProgress).toEqual({ acceptedUses: 1, requiredUses: 2 });
  });

  it("does not let practice attempts or hidden words create active progress", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    db().prepare(
      `INSERT INTO evidence_events (id, learner_id, expression_id, kind, verdict, created_at)
       VALUES (?, ?, ?, 'written_attempt', 'used_well', ?)`,
    ).run(newId(), learner, saved.expressionId, new Date(RECENT).toISOString());
    seedProgress(learner, { text: "buried", status: "hidden" });

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ status: "learning", activeProgress: { acceptedUses: 0, requiredUses: 2 } });
  });

  it("requires a session", async () => {
    login("pilot");
    session.cookie = undefined;
    expect((await get()).status).toBe(401);
  });
});

function move(expressionId: string, status: string) {
  return wordStatusRoute(new Request(`http://localhost/api/words/${expressionId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status }),
  }), { params: Promise.resolve({ expressionId }) });
}

function progressRow(learnerId: string, expressionId: string) {
  return db().prepare(`SELECT status, rung, next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?`)
    .get(learnerId, expressionId) as { status: string; rung: number; next_at: string | null };
}

describe("word frequency label", () => {
  it("maps the stored bands to three plain labels", async () => {
    const learner = login("pilot").learner.id;
    for (const [text, band] of [["alpha word", "core"], ["beta word", "common"], ["gamma word", "uncommon"], ["delta word", "rare"]] as const) {
      seedProgress(learner, { text });
      db().prepare("UPDATE word_progress SET band = ? WHERE learner_id = ? AND normalized = ?")
        .run(band, learner, normalizeWord(text));
    }
    const body = WordsResponse.parse(await (await get()).json());
    const label = (text: string) => body.words.find((word) => word.expression.text === text)?.frequency;
    expect(label("alpha word")).toBe("common");
    expect(label("beta word")).toBe("common");
    expect(label("gamma word")).toBe("uncommon");
    expect(label("delta word")).toBe("rare");
  });
});

describe("POST /api/words/{id}", () => {
  it("marks a word as known, hides it, and brings it back to learning", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "steady pace" });
    const id = (await (await get()).json() as { words: Array<{ expression: { id: string } }> }).words[0].expression.id;

    const known = await move(id, "ready");
    expect(known.status).toBe(200);
    expect(WordStatusResponse.parse(await known.json())).toEqual({ status: "ready" });
    expect(progressRow(learner, id)).toMatchObject({ status: "ready", rung: 2 });
    expect(progressRow(learner, id).next_at).not.toBeNull();

    await move(id, "hidden");
    expect(progressRow(learner, id)).toMatchObject({ status: "hidden", next_at: null });
    // A hidden word leaves the default list and appears under the Hidden filter.
    expect(WordsResponse.parse(await (await get()).json()).words).toHaveLength(0);
    expect(WordsResponse.parse(await (await get("?status=hidden")).json()).words).toHaveLength(1);

    await move(id, "learning");
    // The word keeps the rung it earned; only a word without one starts on rung 1.
    expect(progressRow(learner, id)).toMatchObject({ status: "learning", rung: 2 });
    expect(WordsResponse.parse(await (await get()).json()).words).toHaveLength(1);
  });

  it("keeps a manual move when progress is rebuilt from the journal", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "steady pace" });
    const id = (await (await get()).json() as { words: Array<{ expression: { id: string } }> }).words[0].expression.id;
    await move(id, "hidden");
    const before = progressRow(learner, id);
    rebuildLearningProgress(db(), learner);
    expect(progressRow(learner, id)).toEqual(before);
  });

  it("never moves an active word and rejects Active as a target", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedUse(learner, saved.expressionId, "independent_writing", "doc-1", RECENT);
    seedUse(learner, saved.expressionId, "independent_writing", "doc-2", RECENT + 3 * DAY_MS);
    expect((await move(saved.expressionId, "hidden")).status).toBe(409);
    expect((await move(saved.expressionId, "active")).status).toBe(400);
    // The refused move changed nothing: the word is still listed and not hidden.
    expect(WordsResponse.parse(await (await get("?status=hidden")).json()).words).toHaveLength(0);
    expect(WordsResponse.parse(await (await get()).json()).words).toHaveLength(1);
  });

  it("only moves the signed-in learner's own words", async () => {
    const other = login("judge").learner.id;
    seedProgress(other, { text: "steady pace" });
    const id = (db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ?").get(other) as { expression_id: string }).expression_id;
    login("pilot");
    expect((await move(id, "hidden")).status).toBe(404);
    expect(progressRow(other, id).status).toBe("learning");
  });
});

function undo(expressionId: string) {
  return undoRoute(new Request(`http://localhost/api/words/${expressionId}/undo`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }), { params: Promise.resolve({ expressionId }) });
}

function fullRow(learnerId: string, expressionId: string) {
  const row = db()
    .prepare("SELECT * FROM word_progress WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, expressionId) as Record<string, unknown>;
  // The touch time of the row is the one thing an Undo may change.
  delete row.updated_at;
  return row;
}

// A word that already earned rung 3 with a review time and an error streak.
function seedRung3(learnerId: string, status: string, nextAt: string | null) {
  seedProgress(learnerId, { text: "steady pace", status });
  db().prepare(
    "UPDATE word_progress SET rung = 3, consecutive_errors = 1, answers = 6, correct_answers = 4, next_at = ? WHERE learner_id = ?",
  ).run(nextAt, learnerId);
  return (db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ?").get(learnerId) as { expression_id: string }).expression_id;
}

describe("Undo of a hand move", () => {
  const REVIEW = "2026-11-20T08:00:00.000Z";
  const cases: Array<[string, string, string | null, "learning" | "ready" | "hidden"]> = [
    ["Mark as known", "learning", REVIEW, "ready"],
    ["Hide", "learning", REVIEW, "hidden"],
    ["Hide a known word", "ready", REVIEW, "hidden"],
    ["Practice now on a hidden word", "hidden", null, "learning"],
    ["Practice now on a known word", "ready", REVIEW, "learning"],
  ];

  for (const [label, from, nextAt, to] of cases) {
    it(`${label}: move then Undo through the routes gives back the same row at rung 3`, async () => {
      const learner = login("pilot").learner.id;
      const id = seedRung3(learner, from, nextAt);
      const rowBefore = fullRow(learner, id);
      const listBefore = WordsResponse.parse(await (await get(`?status=${from}`)).json()).words[0];

      expect((await move(id, to)).status).toBe(200);
      const undone = await undo(id);
      expect(undone.status).toBe(200);
      expect(WordStatusResponse.parse(await undone.json())).toEqual({ status: from });

      expect(fullRow(learner, id)).toEqual(rowBefore);
      expect(fullRow(learner, id)).toMatchObject({ rung: 3, next_at: nextAt, consecutive_errors: 1 });
      expect(WordsResponse.parse(await (await get(`?status=${from}`)).json()).words[0]).toEqual(listBefore);
      // The journal agrees: a rebuild reproduces the restored word.
      rebuildLearningProgress(db(), learner);
      expect(fullRow(learner, id)).toMatchObject({ status: from, rung: 3, next_at: nextAt });
    });
  }

  it("moving to learning on purpose keeps the rung of a word that has one", () => {
    const learner = login("pilot").learner.id;
    const id = seedRung3(learner, "hidden", null);
    setWordStatus({ learnerId: learner, expressionId: id, status: "learning" }, { db: db(), now: NOW });
    expect(progressRow(learner, id)).toMatchObject({ status: "learning", rung: 3 });
  });

  it("restores the exact row at the engine level too", () => {
    const learner = login("pilot").learner.id;
    const id = seedRung3(learner, "learning", REVIEW);
    const before = fullRow(learner, id);
    setWordStatus({ learnerId: learner, expressionId: id, status: "ready" }, { db: db(), now: NOW });
    expect(undoWordMove({ learnerId: learner, expressionId: id }, { db: db(), now: new Date(NOW.getTime() + 5000) })).toEqual({ status: "learning" });
    expect(fullRow(learner, id)).toEqual(before);
  });

  it("answers a conflict when there is nothing to undo, and once the move was undone", async () => {
    const learner = login("pilot").learner.id;
    const id = seedRung3(learner, "learning", REVIEW);
    expect((await undo(id)).status).toBe(409);
    await move(id, "hidden");
    expect((await undo(id)).status).toBe(200);
    expect((await undo(id)).status).toBe(409);
  });

  it("refuses an Undo that came too late or after the word changed again", () => {
    const learner = login("pilot").learner.id;
    const id = seedRung3(learner, "learning", REVIEW);
    setWordStatus({ learnerId: learner, expressionId: id, status: "hidden" }, { db: db(), now: NOW });
    expect(() => undoWordMove({ learnerId: learner, expressionId: id }, { db: db(), now: new Date(NOW.getTime() + WORD_MOVE_UNDO_MS + 1) })).toThrow();
    expect(progressRow(learner, id)).toMatchObject({ status: "hidden", rung: 3 });

    setWordStatus({ learnerId: learner, expressionId: id, status: "learning" }, { db: db(), now: NOW });
    setWordStatus({ learnerId: learner, expressionId: id, status: "ready" }, { db: db(), now: NOW });
    // Only the last move is undone, and it goes back one step.
    expect(undoWordMove({ learnerId: learner, expressionId: id }, { db: db(), now: NOW })).toEqual({ status: "learning" });
  });

  it("keeps the snapshot on the server: the request cannot set a state", async () => {
    const learner = login("pilot").learner.id;
    const id = seedRung3(learner, "learning", REVIEW);
    await move(id, "hidden");
    const forged = await undoRoute(new Request(`http://localhost/api/words/${id}/undo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "ready", rung: 9 }),
    }), { params: Promise.resolve({ expressionId: id }) });
    expect(forged.status).toBe(200);
    expect(progressRow(learner, id)).toMatchObject({ status: "learning", rung: 3 });
  });

  it("only undoes the signed-in learner's own words", async () => {
    const other = login("judge").learner.id;
    const id = seedRung3(other, "learning", REVIEW);
    await move(id, "hidden");
    login("pilot");
    expect((await undo(id)).status).toBe(404);
    expect(progressRow(other, id).status).toBe("hidden");
  });
});
