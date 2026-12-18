// A database as build b7af8d8 left it: migrations through 0039, sentence
// answers keyed and encrypted by that build, and a fixed sentence-cache key
// file beside the database. The hash and encryption formulas below are literal
// copies of the earlier code, so the fixture never checks the product's legacy
// functions against themselves. Golden values were recorded by running the
// b7af8d8 proofread and detect services with the same learner, key and
// settings (see PINS). Only numbers, hashes and fixed test strings are stored.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createCipheriv, createHash, createHmac, hkdfSync } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateToken, hashToken } from "@/server/auth/tokens";
import { migrate } from "@/server/db/migrate";
import { saveProviderKey } from "@/server/models/key-store";
import { normalizeText } from "@/shared/writing/text";

// The last migration of build b7af8d8. Later migrations are not applied.
const LAST_LEGACY_MIGRATION = 39;

// Fixed 32-byte sentence-cache key file, written before the first cache access.
export const LEGACY_KEY_FILE = "sentence-cache.key";
export const LEGACY_KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 3) & 0xff));

// Stored as the learner's OpenRouter connection. The route reads it back with
// GLOSSY_KEY_SECRET, which the test sets before any key is sealed.
export const LEGACY_PROVIDER_KEY = ["sk", "or", "v1", "legacy".repeat(8)].join("-");

export const LEGACY_LEARNER_ID = "00000000-0000-4000-8000-00000000a001";
export const LEGACY_HOSTED_LEARNER_ID = "00000000-0000-4000-8000-00000000a002";
export const LEGACY_NO_PREFERENCES_LEARNER_ID = "00000000-0000-4000-8000-00000000a003";

// Settings A as the earlier build stored its first save (saveModelPreferences
// wrote this exact text; cache_revision starts at 0).
export const LEGACY_PREFERENCES_A =
  '{"tasks":{"dictation":{"primary":{"provider":"openrouter","model":"meta/muse-voice-transcribe-1.0"}},' +
  '"writing":{"primary":{"provider":"openrouter","model":"test/model-a"},' +
  '"fallback":{"provider":"openrouter","model":"test/model-f1"}},' +
  '"practice":{"primary":{"provider":"openrouter","model":"meta/muse-spark-1.3"}}}}';

// Literal b7af8d8 inputs of the proofread context (src/server/proofread/prompt.ts
// and schema.ts). The OpenRouter route left its base URL unset, which the
// context hashes as null.
const LEGACY_PROOFREAD_PROMPT_VERSION = "proofread-v9";
const LEGACY_PROOFREAD_SCHEMA_JSON =
  '{"name":"proofread_sentences","schema":{"type":"object","additionalProperties":false,' +
  '"required":["corrections","improvements"],"properties":{"corrections":{"type":"array","items":' +
  '{"type":"object","additionalProperties":false,"required":["sentence_index","corrected","changes"],' +
  '"properties":{"sentence_index":{"type":"integer"},"corrected":{"type":"string"},"changes":{"type":"array",' +
  '"items":{"type":"object","additionalProperties":false,"required":["original","replacement","reason"],' +
  '"properties":{"original":{"type":"string"},"replacement":{"type":"string"},"reason":{"type":"string"}}}}}}},' +
  '"improvements":{"type":"array","items":{"type":"object","additionalProperties":false,' +
  '"required":["sentence_index","original","replacement","category","reason","meaning","ipa"],' +
  '"properties":{"sentence_index":{"type":"integer"},"original":{"type":"string"},"replacement":{"type":"string"},' +
  '"category":{"type":"string","enum":["style","expression"]},"reason":{"type":"string"},"meaning":{"type":"string"},' +
  '"ipa":{"type":"string"}}}}}}}';

// Golden values from build b7af8d8: the proofread service with BYOK learner
// LEGACY_LEARNER_ID, settings A, the key file above and the standard text.
// The hosted and no-preferences values come from the same run with those learners.
export const PINS = {
  proofreadContextA: "02801991cdc908e8d0816f6eeb70554d547103895dfede413a32b9cdfa69fbc8",
  proofreadSentenceIdA1: "91f5c61befce8a52b1a6ffb28e092ff24e11360f6f3a66b8a4860940a38e3a52",
  proofreadSentenceIdA2: "055919409436010600f0f09c1f5c59bee12881ce541cbc1a30d355dbd24af0d1",
  proofreadSentenceIdA3: "c2dc1c68d88e4ba66ecfd85da655691b14f9e15289bb271c8b97737ee11cafa3",
  proofreadContextHosted: "771676a63401379526bec6a00a3120e93a5452cffe6043702a03a24354fb6dd7",
  proofreadContextNoPreferences: "77001fa4102ba273d2166517aedfa4947886e84b79c67fe1e12d048f9114a30f",
  keyGeneration: "11e37824787ea32430f2204a2850e6f319831b3fa40c2b4441cea6e5b2a193da",
  // The detect service with the same BYOK learner and settings A, for "She go to school.".
  detectContextA: "a1a844375fb30451188a00572beaaf2481c9beca54d71f2f401b35f6d6fe3e3c",
  detectSentenceIdA2: "4bb1f8b89a9263a9206ef525516a8cc825e5200beea452fa1126a36aa699a3be",
} as const;

export const LEGACY_STANDARD_SENTENCES = ["I has a cat.", "She go to school.", "We was happy."] as const;
export const LEGACY_STANDARD_TEXT = LEGACY_STANDARD_SENTENCES.join(" ");

// What the earlier build stored for each sentence: one correction per sentence.
const LEGACY_PROOFREAD_ANSWERS: Record<string, unknown> = {
  "I has a cat.": {
    corrections: [{ sentence_index: 0, corrected: "I have a cat.",
      changes: [{ original: "has", replacement: "have", reason: "Use the verb form that agrees with I." }] }],
    improvements: [],
  },
  "She go to school.": {
    corrections: [{ sentence_index: 0, corrected: "She goes to school.",
      changes: [{ original: "go", replacement: "goes", reason: "Use the third-person verb form." }] }],
    improvements: [],
  },
  "We was happy.": {
    corrections: [{ sentence_index: 0, corrected: "We were happy.",
      changes: [{ original: "was", replacement: "were", reason: "Use the plural past form with we." }] }],
    improvements: [],
  },
};
export const LEGACY_PROOFREAD_REPLACEMENTS = ["have", "goes", "were"] as const;

export const LEGACY_DETECT_PAYLOAD = { needs_correction: 1, needs_clarity: 0, needs_word_choice: 0 };

// --- literal b7af8d8 formulas -------------------------------------------------

interface LegacyKeys {
  kId: Buffer;
  kEnc: Buffer;
}

// src/server/privacy/replay-crypto.ts (splitKeys) at b7af8d8.
export function legacyKeys(secret: Buffer = LEGACY_KEY_BYTES): LegacyKeys {
  return {
    kId: Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "gloss-sentence-cache-k-id-v1", 32)),
    kEnc: Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "gloss-sentence-cache-k-enc-v1", 32)),
  };
}

// src/server/sentence-cache/index.ts (generation) at b7af8d8.
export function legacyGeneration(kId: Buffer): string {
  return createHmac("sha256", kId).update("gloss sentence cache generation v1").digest("hex");
}

// src/server/sentence-cache/index.ts (sentenceContext) at b7af8d8.
export function legacyContext(parts: { version: number; provider: string; model: string; mode: string; extra?: string }): string {
  return createHash("sha256")
    .update(JSON.stringify([parts.version, parts.provider, parts.model, parts.mode, parts.extra]))
    .digest("hex");
}

// src/server/models/settings.ts (modelSettingsSnapshot) at b7af8d8: "" without a
// preferences row, otherwise the stored text and the cache revision.
export function legacySettingsSnapshot(preferencesJson: string | null, cacheRevision: number): string {
  return preferencesJson === null ? "" : JSON.stringify([preferencesJson, cacheRevision]);
}

// src/server/proofread/service.ts (contextFor) at b7af8d8, for the mode "check".
// `snapshot` is null for a learner without a key (hosted) and the settings snapshot otherwise.
export function legacyProofreadContext(provider: string, model: string, snapshot: string | null): string {
  return legacyContext({
    version: 1, provider, model, mode: "check",
    extra: JSON.stringify(["proofread", LEGACY_PROOFREAD_PROMPT_VERSION, JSON.parse(LEGACY_PROOFREAD_SCHEMA_JSON),
      null, snapshot]),
  });
}

// src/server/sentence-cache/index.ts (sentenceCacheId) at b7af8d8.
export function legacyCacheId(learnerId: string, ctx: string, input: string, kId: Buffer): string {
  return createHmac("sha256", kId).update(JSON.stringify([learnerId, ctx, normalizeText(input)])).digest("hex");
}

// src/server/sentence-cache/index.ts (rowCipherKey, associatedData, storePayload) at b7af8d8.
function legacyRowKey(kEnc: Buffer, id: string, ctx: string, input: string): Buffer {
  return Buffer.from(hkdfSync("sha256", kEnc, Buffer.from(id, "hex"),
    JSON.stringify(["gloss sentence cache v1", ctx, normalizeText(input)]), 32));
}

function legacySeal(payload: unknown, key: Buffer, id: string, ctx: string, nonce: Buffer): Buffer {
  const aad = Buffer.from(JSON.stringify([id, ctx]));
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(aad);
  return Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
}

// --- database fixture ---------------------------------------------------------

// Opens a database file the way openDatabase did at b7af8d8, applying only the
// migrations up to LAST_LEGACY_MIGRATION.
export function openLegacyDatabase(file: string, lastMigration = LAST_LEGACY_MIGRATION): DatabaseSync {
  const migrations = mkdtempSync(path.join(tmpdir(), "glossy-legacy-migrations-"));
  try {
    const source = path.resolve(process.cwd(), "db/migrations");
    for (const name of readdirSync(source).filter((entry) => entry.endsWith(".sql"))) {
      if (Number.parseInt(name, 10) <= lastMigration) copyFileSync(path.join(source, name), path.join(migrations, name));
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA secure_delete = ON");
    migrate(db, migrations);
    return db;
  } finally {
    rmSync(migrations, { recursive: true, force: true });
  }
}

export function writeLegacyKeyFile(file: string): void {
  writeFileSync(path.join(path.dirname(file), LEGACY_KEY_FILE), LEGACY_KEY_BYTES, { mode: 0o600 });
}

export interface LegacyLearnerSeed {
  id: string;
  funding: "byok" | "hosted";
  // Settings A saved with this cache revision, or null for no preferences row.
  preferences: { json: string; cacheRevision: number } | null;
  createdAt: string;
}

// A learner and a session the route handlers accept. The token is returned so
// the test can send it as the session cookie.
export function insertLegacyLearner(db: DatabaseSync, seed: LegacyLearnerSeed): string {
  const token = generateToken();
  const now = new Date(seed.createdAt);
  db.prepare("INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at) VALUES (?, 'Fixture', 'pilot', ?, ?)")
    .run(seed.id, seed.funding, seed.createdAt);
  db.prepare("INSERT INTO sessions (token_hash, learner_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(hashToken(token), seed.id, seed.createdAt, new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString());
  if (seed.preferences) {
    db.prepare("INSERT INTO learner_model_preferences (learner_id, preferences_json, updated_at, cache_revision) VALUES (?, ?, ?, ?)")
      .run(seed.id, seed.preferences.json, seed.createdAt, seed.preferences.cacheRevision);
  }
  return token;
}

export interface LegacyRow {
  input: string;
  id: string;
}

// Writes encrypted answers the way the earlier build did. Nonces are fixed per
// row: each row key is derived from its id, context and input, so nonces never repeat under one key.
export function insertLegacySentenceRows(
  db: DatabaseSync,
  learnerId: string,
  ctx: string,
  items: { input: string; payload: unknown }[],
  createdAt: string,
): LegacyRow[] {
  const { kId, kEnc } = legacyKeys();
  const keyGeneration = legacyGeneration(kId);
  const insert = db.prepare(`INSERT INTO sentence_results
    (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return items.map(({ input, payload }, index) => {
    const id = legacyCacheId(learnerId, ctx, input, kId);
    const nonce = Buffer.alloc(12, index + 1);
    const ciphertext = legacySeal(payload, legacyRowKey(kEnc, id, ctx, input), id, ctx, nonce);
    insert.run(id, learnerId, ctx, createdAt, createdAt, keyGeneration, "unlisted", ciphertext.length, nonce, ciphertext);
    return { input, id };
  });
}

export function legacyStandardRows(): { input: string; payload: unknown }[] {
  return LEGACY_STANDARD_SENTENCES.map((input) => ({ input, payload: LEGACY_PROOFREAD_ANSWERS[input] }));
}

export function legacyDetectRow(): { input: string; payload: unknown } {
  return { input: JSON.stringify(["She go to school.", []]), payload: LEGACY_DETECT_PAYLOAD };
}

export function storeLegacyProviderKey(db: DatabaseSync, learnerId: string): void {
  saveProviderKey(learnerId, "openrouter", LEGACY_PROVIDER_KEY, {}, { db });
}
