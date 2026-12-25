// What a person sees of a model's answer. The app runs every answer through the
// check on the device before it shows any of it: advice waits while its sentence
// has a mistake, advice with a mistake in it is fixed or dropped, and a sentence
// that is fine gets no synonyms. The bench runs the same shared code.
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Suggestion } from "@/shared/contracts";
import { AdviceCheck } from "@/shared/writing/advice-check";
import { mergeCheckSuggestions } from "@/shared/writing/check-pipeline";
import { mapLints } from "@/shared/writing/local-lint";

// The checker's package is ES modules only and the bench runs as CommonJS, so
// the app's own wrapper is bundled with it into one module first.
async function startChecker() {
  const directory = await mkdtemp(join(tmpdir(), "gloss-bench-checker-"));
  try {
    const outfile = join(directory, "checker.mjs");
    await build({
      stdin: {
        contents: 'export { collectLints, createLinter } from "./src/shared/writing/harper-lint"; export { binaryInlined } from "harper.js/binaryInlined";',
        resolveDir: process.cwd(),
      },
      bundle: true, format: "esm", platform: "node", logLevel: "silent", outfile,
    });
    const { collectLints, createLinter, binaryInlined } = await import(/* @vite-ignore */ pathToFileURL(outfile).href) as
      typeof import("@/shared/writing/harper-lint") & typeof import("harper.js/binaryInlined");
    const linter = await createLinter(binaryInlined);
    return (text: string) => collectLints(linter, text);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

let checker: ReturnType<typeof startChecker> | null = null;
// One text at a time: the checker keeps state between its calls.
let queue: Promise<unknown> = Promise.resolve();

/** Starts the device check, so a failure shows before any paid call. */
export async function prepareScreen(): Promise<void> {
  checker ??= startChecker();
  await checker;
}

function lint(text: string): Promise<Suggestion[]> {
  const started = checker ??= startChecker();
  const result = queue.then(async () => mapLints(text, await (await started)(text)));
  queue = result.catch(() => undefined);
  return result;
}

/** The suggestions for `text` on the screen, from this device and the model,
 * without those the person `dismissed`. */
export async function onScreen(
  text: string, model: readonly Suggestion[], dismissed: (suggestion: Suggestion) => boolean = () => false,
): Promise<Suggestion[]> {
  const locals = await lint(text);
  let waiting = 0;
  let settled: () => void = () => undefined;
  const advice = new AdviceCheck(async (candidate) => {
    waiting += 1;
    try {
      return await lint(candidate);
    } finally {
      waiting -= 1;
    }
  }, () => settled());
  for (;;) {
    const answered = new Promise<void>((resolve) => { settled = resolve; });
    const reviewed = advice.review(text, model);
    if (waiting === 0) return mergeCheckSuggestions(text, locals, reviewed, dismissed);
    await answered;
  }
}
