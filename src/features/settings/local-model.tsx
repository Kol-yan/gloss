"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { getMe } from "@/features/api/client";
import { getAccessSnapshot } from "@/features/api/access-store";
import { useAccess } from "@/features/api/use-access";
import { Button } from "@/components/ui/button";
import {
  LOCAL_PROVIDER, type AiKeyResult, type AiProviderView, type AiSettingsView, type AiTask,
} from "@/shared/ai-settings";

const FAILED = "We couldn't reach gloss. Try again.";
const FIELD = "w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink outline-none focus:border-accent focus:ring-4 focus:ring-accent/15";

type TextTask = Exclude<AiTask, "dictation">;
const TEXT_TASKS: ReadonlyArray<readonly [TextTask, string]> = [
  ["writing", "Checking your text"], ["practice", "Preparing practice"], ["answers", "Checking your answers"],
];

// A model on the owner's own server. The section exists only where the server's
// owner allowed an address for it, so on a shared server nobody sees it. The
// Mac app has its own Settings window for the same connection.
export function LocalModelSettings() {
  const { session, sessionRevision } = useAccess();
  const learnerId = session?.learner.id;
  if (!learnerId || session.localDesktop) return null;
  return <LocalModelControl key={learnerId} learnerId={learnerId} sessionRevision={sessionRevision} />;
}

async function send<T>(learnerId: string, path: string, method = "GET", body?: unknown): Promise<T | null> {
  try {
    const response = await fetch(`/api/ai-settings${path}`, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "x-gloss-learner": learnerId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

function LocalModelControl({ learnerId, sessionRevision }: { learnerId: string; sessionRevision: number }) {
  const [view, setView] = useState<AiSettingsView | null>(null);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const next = await send<AiSettingsView>(learnerId, "");
    // A slower answer for a previous learner must never land here.
    if (alive.current && next && getAccessSnapshot().session?.learner.id === learnerId) setView(next);
  }, [learnerId]);
  useEffect(() => {
    alive.current = true;
    const first = setTimeout(() => void load(), 0);
    return () => { alive.current = false; clearTimeout(first); };
  }, [load, sessionRevision]);

  const run = async (name: string, work: () => Promise<{ text: string; bad: boolean } | null>) => {
    if (busy) return;
    setBusy(name);
    setMessage(null);
    const result = await work();
    if (!alive.current) return;
    setMessage(result);
    setBusy(null);
  };
  const refresh = async () => { await Promise.all([load(), getMe()]); };

  const connect = (provider: string, body: { key: string; address?: string; model?: string }, done: string) =>
    run(provider, async () => {
      const result = await send<AiKeyResult>(learnerId, `/keys/${provider}`, "PUT", body);
      if (!result) return { text: FAILED, bad: true };
      if (!result.ok) return { text: result.message, bad: true };
      setEditing(false);
      await refresh();
      return { text: done, bad: false };
    });
  const test = () => run("test", async () => {
    const result = await send<AiKeyResult>(learnerId, `/keys/${LOCAL_PROVIDER}/test`, "POST");
    return result?.ok ? { text: "Your local server answers.", bad: false } : { text: result?.message ?? FAILED, bad: true };
  });
  const remove = () => run("remove", async () => {
    const next = await send<AiSettingsView>(learnerId, `/keys/${LOCAL_PROVIDER}`, "DELETE");
    if (!next) return { text: FAILED, bad: true };
    await refresh();
    return null;
  });
  // The choice is saved first; then the model answers one short request, so a
  // model that cannot help is named here and not in the middle of a text.
  const choose = (task: TextTask, value: string) => run(task, async () => {
    const row = view?.tasks[task]?.models.find((model) => `${model.provider}|${model.model}` === value);
    if (!row) return null;
    const backup = view?.tasks[task]?.backup ?? null;
    const primary = { provider: row.provider, model: row.model };
    const next = await send<AiSettingsView>(learnerId, "/choice", "PUT", {
      task, primary, backup: backup && `${backup.provider}|${backup.model}` !== value ? backup : null,
    });
    if (!next) return { text: "Your choice was not saved. Try again.", bad: true };
    setView(next);
    setMessage({ text: `Testing ${row.name}…`, bad: false });
    const checked = await send<AiKeyResult>(learnerId, "/check", "POST", { task, ...primary });
    void getMe();
    return checked?.ok ? { text: `${row.name} works.`, bad: false }
      : { text: `Saved, but ${row.name} did not answer. ${checked?.message ?? FAILED}`, bad: true };
  });

  const provider = view?.providers.find((item) => item.id === LOCAL_PROVIDER);
  if (!view || !provider) return null;
  return <LocalModelView
    view={view} provider={provider} message={message} busy={busy} editing={editing}
    onEdit={setEditing} onConnect={connect} onTest={test} onRemove={remove} onChoose={choose}
  />;
}

export interface LocalModelViewProps {
  view: AiSettingsView;
  provider: AiProviderView;
  message: { text: string; bad: boolean } | null;
  busy: string | null;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onConnect: (provider: string, body: { key: string; address?: string; model?: string }, done: string) => void;
  onTest: () => void;
  onRemove: () => void;
  onChoose: (task: TextTask, value: string) => void;
}

export function LocalModelView(props: LocalModelViewProps) {
  const { view, provider, message, busy, editing } = props;
  const status = message
    ? <p role={message.bad ? "alert" : "status"} className={`text-sm leading-snug ${message.bad ? "text-error" : "text-ink-muted"}`}>{message.text}</p>
    : null;
  if (!provider.keyAdded) {
    // Behind "More", like the other extra providers.
    return <details className="mx-auto w-full max-w-xl rounded-card border border-line bg-card shadow-card">
      <summary className="cursor-pointer px-5 py-4 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-accent sm:px-7">More: use a local model</summary>
      <div className="flex flex-col gap-4 px-5 pb-5 sm:px-7 sm:pb-7">
        <p className="text-sm leading-snug text-ink-muted">Your text goes to the model server you connect. If its model runs elsewhere, your text goes there too.</p>
        <ConnectForm {...props}>{status}</ConnectForm>
      </div>
    </details>;
  }
  const openRouter = view.providers.find((item) => item.id === "openrouter");
  return <section aria-labelledby="local-model-title" className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
    <div>
      <h2 id="local-model-title" className="text-xl font-semibold tracking-tight">Local model</h2>
      <p className="mt-1 break-all text-sm text-ink-muted">{provider.address}</p>
    </div>
    {editing ? <ConnectForm {...props}>{status}</ConnectForm> : <>
      {TEXT_TASKS.map(([task, label]) => <TaskChoice key={task} {...props} task={task} label={label} />)}
      {status}
      <div className="flex flex-wrap gap-3">
        <Button size="sm" onClick={props.onTest} pending={busy === "test"} disabled={busy !== null}>Test</Button>
        <Button size="sm" onClick={() => props.onEdit(true)} disabled={busy !== null}>Edit</Button>
        <Button size="sm" variant="quiet" onClick={props.onRemove} disabled={busy !== null}>Remove</Button>
      </div>
      {openRouter && !openRouter.keyAdded ? <OpenRouterKey {...props} /> : null}
    </>}
  </section>;
}

function TaskChoice({ view, task, label, busy, onChoose }: LocalModelViewProps & { task: TextTask; label: string }) {
  const id = useId();
  const data = view.tasks[task];
  if (!data) return null;
  const selected = data.selected ? `${data.selected.provider}|${data.selected.model}` : "";
  const listed = data.models.some((model) => `${model.provider}|${model.model}` === selected);
  return <div className="flex flex-col gap-1.5">
    <label htmlFor={id} className="text-sm font-semibold">{label}</label>
    <select id={id} value={selected} disabled={busy !== null} onChange={(event) => onChoose(task, event.target.value)} className={FIELD}>
      {listed ? null : <option value={selected}>{data.selected?.model ?? "Choose a model"}</option>}
      {data.models.map((model) => <option key={`${model.provider}|${model.model}`} value={`${model.provider}|${model.model}`}>
        {model.provider === LOCAL_PROVIDER ? model.model : `${model.name} (${model.providerName})`}
      </option>)}
    </select>
  </div>;
}

function ConnectForm({ provider, busy, editing, onEdit, onConnect, children }: LocalModelViewProps & { children: ReactNode }) {
  const id = useId();
  const addresses = provider.addresses ?? [];
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    onConnect(LOCAL_PROVIDER, { key: text("key"), address: text("address"), ...(text("model") ? { model: text("model") } : {}) },
      "Your local model is connected.");
  };
  return <form onSubmit={submit} className="flex flex-col gap-3">
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-address`} className="text-sm font-semibold">Address</label>
      <select id={`${id}-address`} name="address" defaultValue={provider.address ?? addresses[0]?.address} className={FIELD}>
        {addresses.map((item) => <option key={item.address} value={item.address}>
          {item.address.includes(item.name) ? item.address : `${item.name}: ${item.address}`}
        </option>)}
      </select>
    </div>
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-model`} className="text-sm font-semibold">Model name <span className="font-normal text-ink-muted">(optional)</span></label>
      <input id={`${id}-model`} name="model" type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={160} className={FIELD} />
    </div>
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-key`} className="text-sm font-semibold">Key <span className="font-normal text-ink-muted">(optional)</span></label>
      <input id={`${id}-key`} name="key" type="password" autoComplete="off" spellCheck={false} maxLength={512} className={FIELD} />
    </div>
    {children}
    <div className="flex flex-wrap gap-3">
      <Button type="submit" variant="primary" size="sm" pending={busy === LOCAL_PROVIDER} disabled={busy !== null}>Connect</Button>
      {editing ? <Button size="sm" onClick={() => onEdit(false)} disabled={busy !== null}>Cancel</Button> : null}
    </div>
  </form>;
}

// Dictation and a fallback still need a cloud provider. With a local model the
// server keeps the connections, so this key is saved there too.
function OpenRouterKey({ busy, onConnect }: LocalModelViewProps) {
  const id = useId();
  return <details className="border-t border-line pt-3">
    <summary className="cursor-pointer text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-accent">Add an OpenRouter key</summary>
    <form className="mt-3 flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      onConnect("openrouter", { key: String(new FormData(event.currentTarget).get("key") ?? "").trim() }, "OpenRouter is connected.");
    }}>
      <label htmlFor={id} className="text-sm leading-snug text-ink-muted">For dictation and other models. The key is saved on this server.</label>
      <input id={id} name="key" type="password" required autoComplete="off" spellCheck={false} maxLength={512} className={FIELD} />
      <Button type="submit" size="sm" className="self-start" pending={busy === "openrouter"} disabled={busy !== null}>Add key</Button>
    </form>
  </details>;
}
