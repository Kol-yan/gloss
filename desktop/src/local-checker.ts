// Shared offline Harper check used by the desktop worker and its focused test.
import { createLinter, collectLints } from "../../src/shared/writing/harper-lint";
import { mapLints } from "../../src/shared/writing/local-lint";
import type { Suggestion } from "../../src/shared/contracts";
import type { LocalLinter } from "harper.js";

let linter: Promise<LocalLinter> | null = null;

function getLinter(): Promise<LocalLinter> {
  if (!linter) {
    linter = import("harper.js/binary")
      .then(({ binary }) => createLinter(binary))
      .catch((error: unknown) => {
        linter = null;
        throw error;
      });
  }
  return linter;
}

/** Loads the checker ahead of the first text. */
export async function loadLocalChecker(): Promise<void> {
  await getLinter();
}

export async function checkLocalText(text: string): Promise<Suggestion[]> {
  return checkLocalTextWithLinter(text, await getLinter());
}

export async function checkLocalTextWithLinter(text: string, linter: LocalLinter): Promise<Suggestion[]> {
  return mapLints(text, await collectLints(linter, text));
}
