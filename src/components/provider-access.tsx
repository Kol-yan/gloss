"use client";

import { PROVIDER_KEY_MESSAGE } from "@/shared/provider-key";
import { useId, useState, type FormEvent } from "react";
import { enrollByok } from "@/features/api/client";
import { forgetProviderKey, isProviderKey } from "@/features/api/access-store";
import { useAccess } from "@/features/api/use-access";
import { BrandName, BrandedText } from "./brand";
import { Button } from "./ui/button";

export function ProviderKeyForm({ onReady, compact = false }: { onReady?: () => void; compact?: boolean }) {
  const inputId = useId();
  const descriptionId = useId();
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const access = useAccess();

  const visibleMessage = message === "Your key is ready." && !access.hasKey ? null : message;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    if (!isProviderKey(draft)) { setMessage(PROVIDER_KEY_MESSAGE); return; }
    setPending(true);
    setMessage(null);
    const result = await enrollByok(draft);
    setPending(false);
    if (!result.ok) {
      setMessage(result.message);
      return;
    }
    setDraft("");
    setMessage(result.data.accessMode === "byok" ? "Your key is ready." : "Your shared demo workspace is already active. Your key was not saved.");
    onReady?.();
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3 text-left">
      {!compact ? <h2 className="text-xl font-semibold">Use your own OpenRouter key</h2> : null}
      <p id={descriptionId} className="text-sm leading-snug text-ink-muted">
        Your key is stored only in this browser. For cloud requests, it passes temporarily through <BrandName /> to OpenRouter.
        The <BrandName /> server never saves it. OpenRouter charges your account for model use.
      </p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={inputId} className="text-sm font-semibold">OpenRouter key</label>
        <input
          id={inputId}
          aria-describedby={descriptionId}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={521}
          placeholder="Paste your OpenRouter key"
          className="w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink outline-none placeholder:text-ink-muted focus:border-accent focus:ring-4 focus:ring-accent/15"
        />
      </div>
      <Button type="submit" variant="primary" disabled={!draft.trim()} pending={pending}>
        {pending ? "Connecting…" : access.session?.accessMode === "byok" ? "Use this key" : "Start with my key"}
      </Button>
      {visibleMessage ? <p role="status" className="text-sm leading-snug text-ink-muted"><BrandedText text={visibleMessage} /></p> : null}
      {access.storageNotice ? <p role="status" className="text-sm leading-snug text-caution">{access.storageNotice}</p> : null}
    </form>
  );
}

export function EmbeddedSettingsPanel({ aiEnabled, aiTasks }: { aiEnabled: boolean; aiTasks?: { writing: { ready: boolean; provider: string | null; model: string | null; reason: string | null }; practice: { ready: boolean; provider: string | null; model: string | null; reason: string | null } } }) {
  return (
    <section aria-labelledby="settings-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
      <div>
        <p className="eyebrow">Settings</p>
        <h1 id="settings-title" className="mt-1 text-2xl font-semibold tracking-tight">Cloud access</h1>
      </div>
      <p className="text-sm leading-relaxed text-ink-muted">
        Provider keys are managed in the Gloss app: open <strong>Mac → Providers</strong> there to
        add a key or choose a model. Gloss syncs them to this local workspace automatically —
        no key needs to be entered in this browser.
      </p>
      <p className="text-sm text-ink-muted">
        {aiEnabled
          ? "A configured provider is ready. Practice, My words and Check with AI use it now."
          : "No usable provider is synced yet. Add one in the Gloss app (Mac → Providers), then retry here — your words and local checking keep working meanwhile."}
      </p>
      {aiTasks ? (
        <ul className="flex flex-col gap-1 text-sm text-ink-muted" aria-label="AI readiness by task">
          {(["writing", "practice"] as const).map((name) => {
            const t = aiTasks[name];
            return (
              <li key={name}>
                <strong className="text-ink">{name === "writing" ? "Check with AI" : "Practice"}:</strong>{" "}
                {t.ready
                  ? `ready (${t.provider ?? ""} ${t.model ?? ""})`.trim()
                  : t.reason === "model_not_selected"
                    ? "no model chosen — pick one in Mac → Providers → Models"
                    : t.reason === "ai_disabled"
                      ? "paused in the Gloss app"
                      : "no provider key synced — add one in Mac → Providers"}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!aiEnabled ? (
        <p className="text-sm text-ink-muted">
          To restore access: 1) in the Gloss app open Providers and add a key or choose a model
          for the task above; 2) wait for sync to finish; 3) press Retry here. If sync keeps
          failing, reopen the page from the Gloss app (Open Practice / tray) to re-run the Mac handoff.
        </p>
      ) : null}
      <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Retry</Button>
    </section>
  );
}

export function SettingsPanel() {
  const access = useAccess();
  const byok = access.session?.accessMode === "byok";
  // Embedded local (Mac app) mode: keys live in the app, synced to the local
  // engine. This browser panel must never offer to enter an OpenRouter key.
  if (access.session?.localDesktop) return <EmbeddedSettingsPanel aiEnabled={access.session.aiReady ?? access.session.aiEnabled} aiTasks={access.session.aiTasks} />;

  return (
    <section aria-labelledby="settings-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
      <div>
        <p className="eyebrow">Settings</p>
        <h1 id="settings-title" className="mt-1 text-2xl font-semibold tracking-tight">Cloud access</h1>
      </div>
      {access.session ? (
        <p className="text-sm text-ink-muted">
          {byok
            ? access.hasKey ? "Your OpenRouter key is ready in this browser." : "Add your OpenRouter key to continue this workspace."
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
