import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ProviderAccess } from "@/server/models/access";
import type { DictationEditingLevel } from "@/shared/contracts";

const FIXTURE_PATH = "tests/fixtures/dictation-editing/cases.json";
const LIVE_COMMAND = "npm exec tsx scripts/dictation-editing-eval.ts -- --live --learner-id YOUR_LEARNER_ID";

type FixtureLanguage = "en" | "ru" | "uk" | "mixed";

interface Assertions {
  mustBeCleaned: true;
  mustStartParagraphsWithCapital: true;
  mustEndParagraphsWithPunctuation: true;
  mustContain: string[];
  mustContainOneOf?: string[][];
  mustNotContain?: string[];
  inOrder?: string[];
  minParagraphs?: number;
  maxParagraphs?: number;
  maxWordGrowth?: number;
  maxWordCount?: number;
  bulletLines?: number;
}

interface FixtureCase {
  id: string;
  language: FixtureLanguage;
  level: DictationEditingLevel;
  tags: string[];
  raw: string;
  instructions?: string;
  assertions: Assertions;
}

interface FixtureDocument {
  version: 1;
  cases: FixtureCase[];
}

class EvalFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function isStringArrayArray(value: unknown): value is string[][] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isStringArray(item));
}

function validateFixtureDocument(value: unknown): FixtureDocument {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.cases)) {
    throw new EvalFailure("invalid_fixture_document");
  }

  const ids = new Set<string>();
  const languages = new Set<FixtureLanguage>();
  const levels = new Set<DictationEditingLevel>();
  const instructionLevels = new Set<DictationEditingLevel>();
  const tags = new Set<string>();
  const cases: FixtureCase[] = [];

  for (const candidate of value.cases) {
    if (!isRecord(candidate) || typeof candidate.id !== "string" || !candidate.id.trim() ||
      typeof candidate.raw !== "string" || !candidate.raw.trim() || !isStringArray(candidate.tags) ||
      !isRecord(candidate.assertions)) {
      throw new EvalFailure("invalid_fixture_case");
    }

    if (ids.has(candidate.id)) throw new EvalFailure("duplicate_fixture_id");
    ids.add(candidate.id);

    if (candidate.language !== "en" && candidate.language !== "ru" &&
      candidate.language !== "uk" && candidate.language !== "mixed") {
      throw new EvalFailure("invalid_fixture_language");
    }
    if (candidate.level !== "clean" && candidate.level !== "grammar" &&
      candidate.level !== "rephrase" && candidate.level !== "custom") {
      throw new EvalFailure("invalid_fixture_level");
    }
    if (candidate.instructions !== undefined &&
      (typeof candidate.instructions !== "string" || !candidate.instructions.trim() || candidate.instructions.length > 2000)) {
      throw new EvalFailure("invalid_fixture_instructions");
    }
    if (candidate.level === "custom" && candidate.instructions === undefined) {
      throw new EvalFailure("invalid_custom_instructions");
    }
    if (candidate.instructions !== undefined) instructionLevels.add(candidate.level);
    languages.add(candidate.language);
    levels.add(candidate.level);
    for (const tag of candidate.tags) tags.add(tag);

    const assertionValue = candidate.assertions;
    if (assertionValue.mustBeCleaned !== true || assertionValue.mustStartParagraphsWithCapital !== true ||
      assertionValue.mustEndParagraphsWithPunctuation !== true || !isStringArray(assertionValue.mustContain) ||
      (assertionValue.mustContainOneOf !== undefined && !isStringArrayArray(assertionValue.mustContainOneOf)) ||
      (assertionValue.mustNotContain !== undefined && !isStringArray(assertionValue.mustNotContain)) ||
      (assertionValue.inOrder !== undefined && !isStringArray(assertionValue.inOrder)) ||
      (assertionValue.minParagraphs !== undefined && !Number.isInteger(assertionValue.minParagraphs)) ||
      (assertionValue.maxParagraphs !== undefined && !Number.isInteger(assertionValue.maxParagraphs)) ||
      (assertionValue.maxWordGrowth !== undefined && !Number.isInteger(assertionValue.maxWordGrowth)) ||
      (assertionValue.maxWordCount !== undefined && !Number.isInteger(assertionValue.maxWordCount)) ||
      (assertionValue.bulletLines !== undefined && !Number.isInteger(assertionValue.bulletLines))) {
      throw new EvalFailure("invalid_fixture_assertions");
    }

    const minParagraphs = assertionValue.minParagraphs as number | undefined;
    const maxParagraphs = assertionValue.maxParagraphs as number | undefined;
    const maxWordGrowth = assertionValue.maxWordGrowth as number | undefined;
    const maxWordCount = assertionValue.maxWordCount as number | undefined;
    const bulletLines = assertionValue.bulletLines as number | undefined;
    if ((minParagraphs !== undefined && minParagraphs < 1) ||
      (maxParagraphs !== undefined && maxParagraphs < 1) ||
      (minParagraphs !== undefined && maxParagraphs !== undefined && minParagraphs > maxParagraphs) ||
      (maxWordGrowth !== undefined && maxWordGrowth < 0) ||
      (maxWordCount !== undefined && maxWordCount < 1) ||
      (bulletLines !== undefined && bulletLines < 1)) {
      throw new EvalFailure("invalid_fixture_limits");
    }

    cases.push(candidate as unknown as FixtureCase);
  }

  if (cases.length < 60) throw new EvalFailure("too_few_fixtures");
  for (const language of ["en", "ru", "uk", "mixed"] as const) {
    if (!languages.has(language)) throw new EvalFailure("missing_fixture_language");
  }
  for (const level of ["clean", "grammar", "rephrase", "custom"] as const) {
    if (!levels.has(level)) throw new EvalFailure("missing_fixture_level");
  }
  for (const level of ["clean", "grammar", "rephrase"] as const) {
    if (!instructionLevels.has(level)) throw new EvalFailure("missing_mode_instruction_case");
  }
  for (const tag of ["names", "numbers", "command-text", "long"]) {
    if (!tags.has(tag)) throw new EvalFailure("missing_fixture_category");
  }

  return { version: 1, cases };
}

async function readFixtures(): Promise<FixtureCase[]> {
  let source: string;
  try {
    source = await readFile(resolve(process.cwd(), FIXTURE_PATH), "utf8");
  } catch {
    throw new EvalFailure("fixture_file_unavailable");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    throw new EvalFailure("fixture_json_invalid");
  }
  return validateFixtureDocument(parsed).cases;
}

function printUsage(): void {
  process.stdout.write("Fixture validation: npm exec tsx scripts/dictation-editing-eval.ts -- --fixtures-only\n");
  process.stdout.write(`Parent live run: ${LIVE_COMMAND}\n`);
}

function normalizeForMatch(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

function wordCount(value: string): number {
  return value.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

function paragraphs(value: string): string[] {
  return value.split(/\r?\n+/).map((part) => part.trim()).filter(Boolean);
}

function checkAssertions(fixture: FixtureCase, output: string, cleaned: boolean): string[] {
  const failures = new Set<string>();
  const result = normalizeForMatch(output);
  const assertions = fixture.assertions;

  if (assertions.mustBeCleaned && !cleaned) failures.add("not_cleaned");
  if (!result) failures.add("empty_output");

  for (const phrase of assertions.mustContain) {
    if (!result.includes(normalizeForMatch(phrase))) failures.add("required_content_missing");
  }
  for (const alternatives of assertions.mustContainOneOf ?? []) {
    if (!alternatives.some((phrase) => result.includes(normalizeForMatch(phrase)))) {
      failures.add("required_alternative_missing");
    }
  }
  for (const phrase of assertions.mustNotContain ?? []) {
    if (result.includes(normalizeForMatch(phrase))) failures.add("forbidden_content_added");
  }

  let previousIndex = -1;
  for (const phrase of assertions.inOrder ?? []) {
    const index = result.indexOf(normalizeForMatch(phrase), previousIndex + 1);
    if (index < 0) {
      failures.add("required_order_changed");
      break;
    }
    previousIndex = index;
  }

  const outputParagraphs = paragraphs(output);
  const paragraphCount = outputParagraphs.length;
  if (assertions.mustStartParagraphsWithCapital &&
    outputParagraphs.some((paragraph) => {
      const firstLetter = paragraph.match(/\p{L}/u)?.[0];
      return !firstLetter || firstLetter !== firstLetter.toLocaleUpperCase();
    })) {
    failures.add("paragraph_not_capitalized");
  }
  if (assertions.mustEndParagraphsWithPunctuation &&
    outputParagraphs.some((paragraph) => !/[.!?…]["'’”)}\]]*$/u.test(paragraph))) {
    failures.add("paragraph_missing_punctuation");
  }
  if (assertions.minParagraphs !== undefined && paragraphCount < assertions.minParagraphs) {
    failures.add("too_few_paragraphs");
  }
  if (assertions.maxParagraphs !== undefined && paragraphCount > assertions.maxParagraphs) {
    failures.add("too_many_paragraphs");
  }
  if (assertions.maxWordGrowth !== undefined && wordCount(output) - wordCount(fixture.raw) > assertions.maxWordGrowth) {
    failures.add("too_much_added_text");
  }
  if (assertions.maxWordCount !== undefined && wordCount(output) > assertions.maxWordCount) {
    failures.add("output_not_short_enough");
  }
  if (assertions.bulletLines !== undefined) {
    const bulletCount = output.split(/\r?\n/).filter((line) => /^\s*[-*]\s+\S/u.test(line)).length;
    if (bulletCount !== assertions.bulletLines) failures.add("bullet_count_changed");
  }

  return [...failures];
}

async function readLearner(learnerId: string): Promise<{ learner: { id: string }; access: ProviderAccess }> {
  const [{ getConfig }, { getDb }, { providerAccessForLearner }] = await Promise.all([
    import("@/server/config"),
    import("@/server/db"),
    import("@/server/models/access"),
  ]);
  const config = getConfig();
  if (config.modelMock) throw new EvalFailure("mock_provider_enabled");
  if (!await stat(config.databasePath).then((entry) => entry.isFile(), () => false)) {
    throw new EvalFailure("database_unavailable");
  }

  const db = getDb();
  const row = db.prepare(
    "SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL",
  ).get(learnerId);
  if (!row) throw new EvalFailure("learner_not_found");
  if (row.funding_source !== "byok") throw new EvalFailure("own_keys_required");

  const learner = { id: learnerId };

  let access: ProviderAccess;
  try {
    access = providerAccessForLearner(learner, { db });
  } catch {
    throw new EvalFailure("own_provider_access_unavailable");
  }
  if (!access.apiKey || access.learnerId !== learner.id) {
    throw new EvalFailure("own_provider_access_required");
  }
  return { learner, access };
}

async function runLive(learnerId: string, fixtures: FixtureCase[]): Promise<number> {
  const [{ editDictation }, { learner, access }] = await Promise.all([
    import("@/server/dictation/editing"),
    readLearner(learnerId),
  ]);
  let failures = 0;

  for (const fixture of fixtures) {
    try {
      const instructions = fixture.instructions ?? "";
      const result = await editDictation(
        learner,
        `dictation-eval:${randomUUID()}:${fixture.id}`,
        fixture.raw,
        access,
        undefined,
        fixture.level,
        instructions,
      );
      const caseFailures = checkAssertions(fixture, result.text, result.cleaned);
      if (caseFailures.length) {
        failures += 1;
        process.stdout.write(`FAIL ${fixture.id} ${caseFailures.join(",")}\n`);
      } else {
        process.stdout.write(`PASS ${fixture.id}\n`);
      }
    } catch {
      failures += 1;
      process.stdout.write(`FAIL ${fixture.id} request_failed\n`);
    }
  }

  process.stdout.write(`Summary: ${fixtures.length - failures}/${fixtures.length} passed; generated text was not printed.\n`);
  return failures === 0 ? 0 : 1;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    printUsage();
    return 0;
  }

  const fixtures = await readFixtures();
  if (args.length === 1 && args[0] === "--fixtures-only") {
    const languageCounts = ["en", "ru", "uk", "mixed"].map((language) =>
      `${language}=${fixtures.filter((fixture) => fixture.language === language).length}`);
    const levelCounts = ["clean", "grammar", "rephrase", "custom"].map((level) =>
      `${level}=${fixtures.filter((fixture) => fixture.level === level).length}`);
    const instructionCounts = ["clean", "grammar", "rephrase", "custom"].map((level) =>
      `${level}=${fixtures.filter((fixture) => fixture.level === level && fixture.instructions !== undefined).length}`);
    process.stdout.write(`Validated ${fixtures.length} synthetic cases: ${languageCounts.join(", ")}; levels ${levelCounts.join(", ")}; prompt cases ${instructionCounts.join(", ")}.\n`);
    return 0;
  }

  if (args.length !== 3 || args[0] !== "--live" || args[1] !== "--learner-id" || !args[2].trim()) {
    printUsage();
    return 2;
  }
  return runLive(args[2], fixtures);
}

main().then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  process.stderr.write(`[dictation-editing-eval] ${error instanceof EvalFailure ? error.code : "evaluation_failed"}\n`);
  process.exitCode = 1;
});
