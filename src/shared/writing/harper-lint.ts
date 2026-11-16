// The Harper-specific half of the local checker. Used by the worker and by the
// Node integration test, so it only touches the `LocalLinter` interface.
import { Dialect, LocalLinter, SuggestionKind } from "harper.js";
import type { RawFix, RawLint } from "./local-lint";

// Rules that push personal style choices or fight each other. A learner should
// not be told that a correct sentence is "too long" or lacks an Oxford comma.
const OPINIONATED_RULES = [
  "LongSentences",
  "AvoidContractions",
  "Hedging",
  "FillerWords",
  "BoringWords",
  "UseTitleCase",
  "OxfordComma",
  "NoOxfordComma",
  "SpelledNumbers",
  "Regionalisms",
  "Excellent",
];

const REGIONAL_DIALECTS = [Dialect.British, Dialect.Canadian, Dialect.Australian];

async function applyWritingConfig(linter: LocalLinter): Promise<void> {
  const defaults = await linter.getDefaultLintConfig();
  const config = { ...defaults };
  for (const rule of OPINIONATED_RULES) if (rule in defaults) config[rule] = false;
  if ("SpellCheck" in defaults) config.SpellCheck = true;
  await linter.setLintConfig(config);
}

export async function createLinter(binary: ConstructorParameters<typeof LocalLinter>[0]["binary"]): Promise<LocalLinter> {
  const linter = new LocalLinter({ binary, dialect: Dialect.American });
  await linter.setup();
  await applyWritingConfig(linter);
  return linter;
}

function readLints(groups: Awaited<ReturnType<LocalLinter["organizedLints"]>>): RawLint[] {
  const result: RawLint[] = [];
  for (const [rule, lints] of Object.entries(groups)) {
    for (const lint of lints) {
      const span = lint.span();
      const offered = lint.suggestions();
      const first = offered[0];
      let fix: RawFix | null = null;
      if (first) {
        const kind = first.kind();
        fix =
          kind === SuggestionKind.Remove
            ? { type: "remove" }
            : kind === SuggestionKind.InsertAfter
              ? { type: "insert_after", text: first.get_replacement_text() }
              : { type: "replace", text: first.get_replacement_text() };
      }
      result.push({
        rule,
        kind: lint.lint_kind(),
        start: span.start,
        end: span.end,
        problem: lint.get_problem_text(),
        message: lint.message(),
        fix,
        candidates: offered.filter((s) => s.kind() === SuggestionKind.Replace).slice(0, 8).map((s) => s.get_replacement_text()),
      });
    }
  }
  return result;
}

function spellingKey(lint: RawLint): string {
  return `${lint.start}:${lint.end}:${lint.problem.toLocaleLowerCase("en")}`;
}

async function collectLintsInAmerican(linter: LocalLinter, text: string): Promise<RawLint[]> {
  const groups = await linter.organizedLints(text, { language: "plaintext", dedup: true });
  const american = readLints(groups);
  const spelling = american.filter((lint) => lint.kind === "Spelling");
  if (spelling.length === 0) return american;

  const acceptedByRegionalDialect = new Set<string>();
  try {
    for (const dialect of REGIONAL_DIALECTS) {
      await linter.setDialect(dialect);
      await applyWritingConfig(linter);
      const regionalGroups = await linter.organizedLints(text, { language: "plaintext", dedup: true });
      const regionalSpelling = new Set(readLints(regionalGroups)
        .filter((lint) => lint.kind === "Spelling")
        .map(spellingKey));
      for (const lint of spelling) {
        if (!regionalSpelling.has(spellingKey(lint))) acceptedByRegionalDialect.add(spellingKey(lint));
      }
    }
  } finally {
    await linter.setDialect(Dialect.American);
    await applyWritingConfig(linter);
  }

  return american.filter((lint) => lint.kind !== "Spelling" || !acceptedByRegionalDialect.has(spellingKey(lint)));
}

const lintQueues = new WeakMap<LocalLinter, Promise<void>>();

export function collectLints(linter: LocalLinter, text: string): Promise<RawLint[]> {
  const previous = lintQueues.get(linter) ?? Promise.resolve();
  const result = previous.then(() => collectLintsInAmerican(linter, text));
  lintQueues.set(linter, result.then(() => undefined, () => undefined));
  return result;
}
