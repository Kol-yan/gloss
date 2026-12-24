"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/api/use-access";
import { setCurrentSession } from "@/features/api/access-store";
import { getPracticeLanguageOptions, normalizeLanguageCode, practiceLanguageLabel } from "@/shared/practice-languages";
import { TranslationLanguageResponse } from "@/shared/contracts";

const NO_TRANSLATION = "none";

function subscribeToBrowserLanguage(): () => void {
  return () => {};
}

export function TranslationLanguageSettings() {
  const access = useAccess();
  const savedLanguage = access.session?.learner.translationLanguage ?? null;
  const browserLocale = useSyncExternalStore(
    subscribeToBrowserLanguage,
    () => navigator.language,
    () => null,
  );
  const [languageOverride, setLanguage] = useState<string | null>(null);
  // A saved language wins as stored (including an explicit "en"). With no
  // saved language, an English browser hint means no translation rather
  // than preselecting translation into the language being learned.
  const browserHint = normalizeLanguageCode(browserLocale);
  const language = languageOverride ?? (savedLanguage === NO_TRANSLATION
    ? NO_TRANSLATION
    : savedLanguage
      ? normalizeLanguageCode(savedLanguage)
      : browserHint === "en" ? NO_TRANSLATION : browserHint);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const options = useMemo(() => {
    const list = getPracticeLanguageOptions(browserLocale);
    if (language !== NO_TRANSLATION && !list.some((option) => option.code === language)) {
      list.unshift({ code: language, label: browserLocale ? practiceLanguageLabel(language) : language });
    }
    return list;
  }, [browserLocale, language]);

  const save = async () => {
    if (pending || !access.session) return;
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch("/api/settings/translation-language", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ translationLanguage: language }),
      });
      let body: unknown;
      try { body = await response.json(); } catch { body = undefined; }
      const parsed = TranslationLanguageResponse.safeParse(body);
      if (!response.ok || !parsed.success) {
        setMessage("We couldn't save your language. Please try again.");
        return;
      }
      setCurrentSession({
        ...access.session,
        learner: { ...access.session.learner, translationLanguage: parsed.data.translationLanguage },
      });
      setLanguage(parsed.data.translationLanguage);
      setMessage("Your practice language is saved.");
    } catch {
      setMessage("We couldn't save your language. Please try again.");
    } finally {
      setPending(false);
    }
  };

  return <section aria-labelledby="translation-language-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
    <div>
      <p className="eyebrow">Practice</p>
      <h2 id="translation-language-title" className="mt-1 text-xl font-semibold tracking-tight">Translation language</h2>
      <p className="mt-2 text-sm leading-snug text-ink-muted">Choose the language for word meanings during practice.</p>
    </div>
    <div className="flex flex-col gap-1.5">
      <label htmlFor="translation-language" className="text-sm font-semibold">Your language</label>
      <select
        id="translation-language"
        name="translationLanguage"
        value={language}
        onChange={(event) => setLanguage(event.target.value)}
        disabled={pending || !access.session}
        className="w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink outline-none focus:border-accent focus:ring-4 focus:ring-accent/15"
      >
        {options.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
        <option value={NO_TRANSLATION}>No translation</option>
      </select>
    </div>
    <Button type="button" variant="primary" disabled={!access.session} pending={pending} onClick={() => void save()}>
      {pending ? "Saving…" : "Save language"}
    </Button>
    {message ? <p role="status" className="text-sm leading-snug text-ink-muted">{message}</p> : null}
  </section>;
}
