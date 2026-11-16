import { binary } from "harper.js/binary";
import type { Suggestion } from "@/shared/contracts";
import { collectLints, createLinter } from "@/shared/writing/harper-lint";
import { createLazySingleton } from "@/shared/writing/lazy-singleton";
import { mapLints } from "@/shared/writing/local-lint";
import { normalizeText } from "@/shared/writing/text";

const MAX_LOCAL_CHECK_LENGTH = 6_000;
const MAX_FIELD_ID_LENGTH = 256;
const MAX_QUEUED_CHECKS = 20;

export type LocalCheckRequest = { type: "local-check"; fieldId: string; text: string; dictionaryWords?: unknown };
export type LocalCheckReply =
  | { ok: true; fieldId: string; text: string; suggestions: Suggestion[] }
  | { ok: false; fieldId?: string; error: "invalid" | "busy" | "unavailable" };

type Linter = Awaited<ReturnType<typeof createLinter>>;
type RunLints = (linter: Linter, text: string, dictionaryWords: readonly string[]) => Promise<Suggestion[]>;

function checkedDictionaryWords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((word): word is string => typeof word === "string" && word.length <= 64)
    .map((word) => word.trim().normalize("NFC").toLocaleLowerCase("en"))
    .filter(Boolean))]
    .slice(0, 5000);
}

// One initialization promise per extension service-worker runtime. Chrome may
// stop the worker at any time; importing this module in the next runtime starts
// a fresh singleton instead of keeping process state outside MV3's lifecycle.
export function createHarperChecker(
  initialize: () => Promise<Linter> = () => createLinter(binary),
  runLints: RunLints = async (linter, text, dictionaryWords) => mapLints(text, await collectLints(linter, text), dictionaryWords),
) {
  let initializationCount = 0;
  const getLinter = createLazySingleton(() => {
    initializationCount += 1;
    return initialize();
  });
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;

  function handle(request: LocalCheckRequest): Promise<LocalCheckReply> {
    if (
      !request || request.type !== "local-check" ||
      typeof request.fieldId !== "string" || request.fieldId.length === 0 || request.fieldId.length > MAX_FIELD_ID_LENGTH ||
      typeof request.text !== "string" || request.text.length > MAX_LOCAL_CHECK_LENGTH
    ) return Promise.resolve({ ok: false, error: "invalid", ...(typeof request?.fieldId === "string" ? { fieldId: request.fieldId } : {}) });

    const text = normalizeText(request.text);
    const dictionaryWords = checkedDictionaryWords(request.dictionaryWords);
    if (!text.trim()) return Promise.resolve({ ok: true, fieldId: request.fieldId, text, suggestions: [] });
    if (pending >= MAX_QUEUED_CHECKS) return Promise.resolve({ ok: false, fieldId: request.fieldId, error: "busy" });

    pending += 1;
    const result = queue.then(async () => {
      try {
        return { ok: true, fieldId: request.fieldId, text, suggestions: await runLints(await getLinter(), text, dictionaryWords) } as const;
      } catch {
        // Device checking failed. The caller must report the local channel as
        // unavailable; it must never forward this text to a cloud checker.
        return { ok: false, fieldId: request.fieldId, error: "unavailable" } as const;
      }
    });
    queue = result.then(() => undefined, () => undefined).finally(() => { pending -= 1; });
    return result;
  }

  return { handle, getInitializationCount: () => initializationCount };
}

const checker = createHarperChecker();
export const handleLocalCheck = checker.handle;
export const getHarperInitializationCount = checker.getInitializationCount;
