import Link from "next/link";
import { HELD_BACK_MESSAGE } from "@/shared/writing/secrets";
import { languageNote } from "@/shared/writing/unchecked-note";

/** Says that a sentence stayed out of AI. Nothing went wrong, so it is quiet. */
export function HeldBackNote() {
  return <p role="status" className="mb-3 text-sm leading-snug text-ink-muted">{HELD_BACK_MESSAGE}</p>;
}

/** Says which language of the text is not checked, instead of "no suggestions".
 * `languages` comes from `leftOutLanguages`: codes, or null for a sentence
 * that fits several languages. */
export function LanguageNote({ languages }: { languages: ReadonlyArray<string | null> }) {
  const note = languageNote(languages);
  if (!note) return null;
  return (
    <p role="status" className="mb-3 text-sm leading-snug text-caution">
      {note.text}
      {note.canChoose ? <>{" "}<Link href="/settings#check-languages" className="font-semibold text-accent underline underline-offset-2">Choose languages</Link></> : null}
    </p>
  );
}
