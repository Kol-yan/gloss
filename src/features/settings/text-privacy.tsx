"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { forgetTexts, forgetTextsStatus } from "@/features/api/client";
import { getAccessSnapshot } from "@/features/api/access-store";
import { publishTextPrivacy } from "@/features/api/text-privacy-events";
import { useAccess } from "@/features/api/use-access";
import { MeResponse, type ForgetTextsResponse } from "@/shared/contracts";

const POLL_MS = 3000;

export function TextPrivacySettings() {
  const { session } = useAccess();
  const learnerId = session?.learner.id;
  return <TextPrivacyControl key={learnerId ?? "signed-out"} learnerId={learnerId} />;
}

function TextPrivacyControl({ learnerId }: { learnerId?: string }) {
  const confirm = useRef<HTMLDialogElement>(null);
  const [operation, setOperation] = useState<ForgetTextsResponse | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = operation?.status === "pending";

  useEffect(() => {
    if (!pending || !operation || !learnerId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(id: number) {
      const result = await forgetTextsStatus(id);
      if (!active || getAccessSnapshot().session?.learner.id !== learnerId) return;
      if (result.ok && result.data.status === "done") {
        setOperation(result.data);
        return;
      }
      timer = setTimeout(() => void poll(id), POLL_MS);
    }
    timer = setTimeout(() => void poll(operation.operationId), POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending, operation, learnerId]);

  async function submit() {
    confirm.current?.close();
    if (sending || pending || !learnerId || getAccessSnapshot().session?.learner.id !== learnerId) return;
    setSending(true);
    setFailed(false);
    setOperation(null);
    const result = await forgetTexts();
    if (getAccessSnapshot().session?.learner.id !== learnerId) return;
    setSending(false);
    if (result.ok) {
      setOperation(result.data);
    } else {
      setFailed(true);
      void reconcile(learnerId);
    }
  }

  const message = sending || pending ? "Clearing writing checks…"
    : operation?.status === "done" ? "Writing checks cleared."
    : failed ? "Couldn't confirm the deletion. Try again." : null;

  return <section aria-labelledby="text-privacy-title" className="mx-auto flex w-full max-w-xl flex-col items-start gap-3 rounded-card border border-line bg-card p-5 shadow-card sm:p-7">
    <h2 id="text-privacy-title" className="text-xl font-semibold tracking-tight">Privacy</h2>
    <Button size="sm" disabled={!learnerId || sending || pending} aria-haspopup="dialog" onClick={() => confirm.current?.showModal()}>
      Forget my texts
    </Button>
    <p role="status" className={message ? "text-sm leading-snug text-ink-muted" : "sr-only"}>{message}</p>
    <dialog ref={confirm} aria-labelledby="forget-texts-title" aria-describedby="forget-texts-description"
      className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-card border border-line bg-card p-5 text-ink shadow-card backdrop:bg-ink/30 sm:p-6">
      <h2 id="forget-texts-title" className="text-xl font-semibold">Forget my texts?</h2>
      <p id="forget-texts-description" className="mt-2 text-sm text-ink-muted">Deletes checks, suggestions and dictation history. Your words and progress stay.</p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button size="sm" onClick={() => confirm.current?.close()}>Cancel</Button>
        <Button size="sm" variant="primary" onClick={() => void submit()}>Forget my texts</Button>
      </div>
    </dialog>
  </section>;
}

async function reconcile(learnerId: string): Promise<void> {
  try {
    const response = await fetch("/api/me", {
      cache: "no-store", credentials: "same-origin", headers: { "x-gloss-learner": learnerId },
    });
    if (!response.ok) return;
    const { learner, textEpoch } = MeResponse.parse(await response.json());
    if (textEpoch !== undefined && learner.id === learnerId && getAccessSnapshot().session?.learner.id === learnerId) {
      publishTextPrivacy(learnerId, textEpoch);
    }
  } catch {
    // Leave dispatch held until a fresh authenticated epoch is available.
  }
}
