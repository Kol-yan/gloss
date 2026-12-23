"use client";

import { useEffect, useState } from "react";
import { getMe, saveCheckLanguages } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import {
  BASE_CHECK_LANGUAGE, CHECK_LANGUAGES, checkLanguageLabel, checkLanguagesFromRevision, type CheckLanguage,
} from "@/shared/writing/check-languages";

// One setting for the website, the extension and the Mac app: the server keeps it.
export function CheckLanguagesSettings() {
  const { session } = useAccess();
  const learnerId = session?.learner.id;
  const languages = checkLanguagesFromRevision(session?.settingsRevision);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The saved session can be older than a change made in another app.
  useEffect(() => {
    if (!learnerId) return;
    const refresh = () => { void getMe(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [learnerId]);

  const change = async (next: CheckLanguage[]) => {
    if (pending || !session) return;
    setPending(true);
    setError(null);
    const saved = await saveCheckLanguages(next);
    const read = saved.ok ? await getMe() : saved;
    if (!read.ok) setError("We couldn't save your languages. Please try again.");
    setPending(false);
  };

  const rest = CHECK_LANGUAGES.filter(({ code }) => !languages.includes(code));
  return <section id="check-languages" aria-labelledby="check-languages-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
    <div>
      <p className="eyebrow">Writing</p>
      <h2 id="check-languages-title" className="mt-1 text-xl font-semibold tracking-tight">Languages to check</h2>
      <p className="mt-2 text-sm leading-snug text-ink-muted">Languages other than English are checked by AI only.</p>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {languages.map((code) => <span key={code} className="inline-flex min-h-9 items-center gap-1 rounded-full bg-accent-soft px-3 text-sm font-semibold text-accent-strong">
        {checkLanguageLabel(code)}
        {code === BASE_CHECK_LANGUAGE ? null : <button
          type="button"
          aria-label={`Remove ${checkLanguageLabel(code)}`}
          disabled={pending}
          onClick={() => void change(languages.filter((other) => other !== code))}
          className="-mr-2 grid size-8 place-items-center rounded-full text-base leading-none outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >&times;</button>}
      </span>)}
      {rest.length > 0 ? <select
        aria-label="Add a language to check"
        value=""
        disabled={pending || !session}
        onChange={(event) => {
          const added = rest.find(({ code }) => code === event.target.value);
          if (added) void change([...languages, added.code]);
        }}
        className="min-h-9 rounded-field border border-line-strong bg-card px-3 text-sm text-ink outline-none focus:border-accent focus:ring-4 focus:ring-accent/15"
      >
        <option value="">Add language</option>
        {rest.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
      </select> : null}
    </div>
    {error ? <p role="alert" className="text-sm leading-snug text-error">{error}</p> : null}
  </section>;
}
