import Link from "next/link";
import { checkLanguageLabel } from "@/shared/writing/check-languages";
import { HELD_BACK_MESSAGE } from "@/shared/writing/secrets";

/** Says that a sentence stayed out of AI. Nothing went wrong, so it is quiet. */
export function HeldBackNote() {
  return <p role="status" className="mb-3 text-sm leading-snug text-ink-muted">{HELD_BACK_MESSAGE}</p>;
}

/** Says which language of the text is not checked, instead of "no suggestions".
 * `languages` comes from `leftOutLanguages`: codes, or null for a sentence
 * that fits several languages. */
export function LanguageNote({ languages }: { languages: ReadonlyArray<string | null> }) {
  if (languages.length === 0) return null;
  const known = languages.filter((code) => code !== "other");
  // Nothing in Settings can turn these on.
  if (known.length === 0) return <p role="status" className="mb-3 text-sm leading-snug text-caution">gloss can&apos;t check this language yet.</p>;
  const names = known.flatMap((code) => code === null ? [] : [checkLanguageLabel(code)]);
  const subject = names.length === 0 ? "This language" : names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return (
    <p role="status" className="mb-3 text-sm leading-snug text-caution">
      {subject} {names.length > 1 ? "aren't" : "isn't"} selected for checking.{" "}
      <Link href="/settings#check-languages" className="font-semibold text-accent underline underline-offset-2">Choose languages</Link>
    </p>
  );
}
