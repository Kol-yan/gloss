"use client";

import { PROVIDER_KEY_MESSAGE } from "@/shared/provider-key";
import { BROWSER_KEY_MISSING, BROWSER_KEY_READY, BROWSER_KEY_REJECTED, KEY_FORM, SERVER_KEY_HINT, SERVER_HAS_NO_KEY, SERVER_KEY_LINK, SERVER_TASK_COPY } from "@/shared/provider-key-copy";
import { useId, useState, type FormEvent } from "react";
import { enrollByok } from "@/features/api/client";
import { forgetProviderKey, isProviderKey } from "@/features/api/access-store";
import { useAccess } from "@/features/api/use-access";
import { serverHasNoKey } from "@/features/editor/cloud-access";
import { BrandName, BrandedText } from "./brand";
import { Button, buttonClasses } from "./ui/button";
import { LOCAL_PROVIDER } from "@/shared/ai-settings";
import type { MeResponse } from "@/shared/contracts";

export function ProviderKeyForm({ onReady, compact = false }: { onReady?: () => void; compact?: boolean }) {
  const inputId = useId();
  const descriptionId = useId();
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // What is wrong with the key in the field, shown at the field.
  const [keyError, setKeyError] = useState<string | null>(null);
  const errorId = useId();
  const access = useAccess();

  const visibleMessage = message === KEY_FORM.ready && (!access.hasKey || access.keyRejected) ? null : message;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setMessage(null);
    if (!isProviderKey(draft)) { setKeyError(PROVIDER_KEY_MESSAGE); return; }
    setPending(true);
    setKeyError(null);
    const result = await enrollByok(draft);
    setPending(false);
    if (!result.ok) {
      if (result.code === "invalid_request") setKeyError(result.message);
      else setMessage(result.message);
      return;
    }
    setDraft("");
    const doubt = result.data.keyCheck === "unverified" || result.data.keyCheck === "no_credit";
    setMessage(result.data.accessMode === "byok" ? (doubt ? null : KEY_FORM.ready) : KEY_FORM.notSaved);
    if (!doubt) onReady?.();
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3 text-left">
      {!compact ? <h2 className="text-xl font-semibold">{KEY_FORM.title}</h2> : null}
      <p id={descriptionId} className="text-sm leading-snug text-ink-muted">
        Your key is stored only in this browser. For cloud requests, it passes temporarily through <BrandName /> to OpenRouter.
        The <BrandName /> server never saves it. OpenRouter charges your account for model use.
      </p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={inputId} className="text-sm font-semibold">{KEY_FORM.label}</label>
        <input
          id={inputId}
          aria-describedby={keyError ? `${errorId} ${descriptionId}` : descriptionId}
          aria-invalid={keyError ? true : undefined}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={draft}
          onChange={(event) => { setDraft(event.target.value); setKeyError(null); }}
          maxLength={521}
          placeholder={KEY_FORM.placeholder}
          className="w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink outline-none placeholder:text-ink-muted focus:border-accent focus:ring-4 focus:ring-accent/15 aria-invalid:border-error"
        />
        {keyError ? <p id={errorId} role="alert" className="text-sm leading-snug text-error">{keyError}</p> : null}
      </div>
      <Button type="submit" variant="primary" disabled={!draft.trim()} pending={pending}>
        {pending ? "Checking your key…" : access.session?.accessMode === "byok" ? "Use this key" : "Start with my key"}
      </Button>
      {visibleMessage ? <p role="status" className="text-sm leading-snug text-ink-muted"><BrandedText text={visibleMessage} /></p> : null}
      {access.keyDoubt ? <p role="status" className="text-sm leading-snug text-caution">{access.keyDoubt === "no_credit" ? KEY_FORM.noCredit : KEY_FORM.unverified}</p> : null}
      {access.keyDoubt && onReady ? <Button variant="secondary" onClick={onReady}>Continue</Button> : null}
      {access.storageNotice ? <p role="status" className="text-sm leading-snug text-caution">{access.storageNotice}</p> : null}
    </form>
  );
}

/** Settings for a learner whose keys are managed in the Mac app: where the keys
 * are, what each task still needs, and a link that opens the right page. */
export function ServerKeysPanel({ aiTasks, localDesktop = false }: { aiTasks?: MeResponse["aiTasks"]; localDesktop?: boolean }) {
  // On one's own server the website itself manages a local model, below.
  if (!localDesktop && (aiTasks?.writing.provider === LOCAL_PROVIDER || aiTasks?.practice.provider === LOCAL_PROVIDER)) {
    return (
      <section aria-labelledby="settings-title" className="mx-auto flex w-full max-w-xl flex-col gap-1 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
        <p className="eyebrow">Settings</p>
        <h1 id="settings-title" className="text-2xl font-semibold tracking-tight">AI access</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-muted">You are using a local model.</p>
      </section>
    );
  }
  return (
    <section aria-labelledby="settings-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
      <div>
        <p className="eyebrow">Settings</p>
        <h1 id="settings-title" className="mt-1 text-2xl font-semibold tracking-tight">Cloud access</h1>
      </div>
      <p className="text-sm leading-relaxed text-ink-muted">{SERVER_KEY_HINT}</p>
      {aiTasks ? (
        <ul className="flex flex-col gap-1 text-sm text-ink-muted" aria-label="AI readiness by task">
          {([["Check with AI", aiTasks.writing], ["Practice", aiTasks.practice]] as const).map(([name, task]) => (
            <li key={name}>
              <strong className="text-ink">{name}:</strong> {SERVER_TASK_COPY[task.ready ? "ready" : task.reason ?? "missing_key"]}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <a href={SERVER_KEY_LINK} className={buttonClasses("primary", "sm")}>Open gloss</a>
        <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Check again</Button>
      </div>
    </section>
  );
}

export function SettingsPanel() {
  const access = useAccess();
  const byok = access.session?.accessMode === "byok";
  // Keys saved on the server are managed in the Mac app, so this panel must
  // never offer to enter one here.
  if (access.session?.keySource === "server") return <ServerKeysPanel aiTasks={access.session.aiTasks} localDesktop={access.session.localDesktop} />;

  return (
    <section aria-labelledby="settings-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
      <div>
        <p className="eyebrow">Settings</p>
        <h1 id="settings-title" className="mt-1 text-2xl font-semibold tracking-tight">Cloud access</h1>
      </div>
      {access.session && !access.keyDoubt ? (
        <p className="text-sm text-ink-muted">
          {byok
            ? !access.hasKey ? BROWSER_KEY_MISSING : access.keyRejected ? BROWSER_KEY_REJECTED : BROWSER_KEY_READY
            : serverHasNoKey(access.session) ? SERVER_HAS_NO_KEY
            : access.session.aiEnabled ? "The shared demo is active for this workspace." : "The shared demo is paused for this workspace."}
        </p>
      ) : null}
      <ProviderKeyForm compact />
      {byok && access.hasKey ? (
        <Button variant="secondary" size="sm" onClick={forgetProviderKey}>Forget key</Button>
      ) : null}
    </section>
  );
}
