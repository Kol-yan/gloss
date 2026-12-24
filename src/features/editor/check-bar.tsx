"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { KeyHint } from "@/components/key-hint";
import { Button } from "@/components/ui/button";
import { AlertIcon, SparkIcon } from "@/components/ui/icons";
import { MAX_TEXT_LENGTH } from "@/shared/contracts";
import { checkKeyCopy, type KeyProblem } from "@/shared/provider-key-copy";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import type { DetectorStatus } from "./sentence-detect";
import type { CheckStatus } from "./types";
import type { LocalCheckStatus } from "./local-checker";
import { ProviderPauseNotice } from "./provider-pause-notice";
import type { ProviderPause } from "./types";

const MESSAGES: Partial<Record<CheckStatus, ReactNode>> = {
  pending: "Checking your text…",
  failed: "We couldn't check your text just now. Your text is safe. Try again.",
  quota: (
    <>
      {TODAY_FREE_CHECKS_USED_UP} <KeyHint linkClassName="font-semibold text-accent underline underline-offset-2" />
    </>
  ),
  unavailable: "AI checking isn't available today. Checks on this device still work.",
};

export function CheckBar({
  status,
  checksLeft,
  textIsEmpty,
  length,
  suggestionCount,
  onCheck,
  onOpenSheet,
  localCheckStatus,
  detectStatus = "idle",
  providerPause = null,
  localModelNote = null,
  keysOnServer = false,
  keyProblem = null,
  languageNote = null,
}: {
  status: CheckStatus;
  // null when the number is unknown; the slot is then hidden.
  checksLeft: number | null;
  textIsEmpty: boolean;
  length: number;
  suggestionCount: number;
  onCheck: () => void;
  onOpenSheet: () => void;
  localCheckStatus?: LocalCheckStatus;
  // Automatic sentence scanning. Only "scanning" (a request is really running)
  // and "quota" (it stopped for today) say anything.
  detectStatus?: DetectorStatus;
  providerPause?: ProviderPause | null;
  // Why the model on the person's own computer did not answer. Automatic
  // checks report it too, so it does not wait for the button.
  localModelNote?: string | null;
  // Keys are managed in the Mac app: Settings says what is missing instead of
  // implying a browser key. Local checks keep working either way.
  keysOnServer?: boolean;
  keyProblem?: KeyProblem | null;
  // The panel's note about a language nobody chose, repeated here on a narrow
  // screen, where the panel is closed.
  languageNote?: ReactNode;
}) {
  // An empty editor explains itself; the "unavailable" note only matters once there is text to check.
  const keyCopy = keyProblem && (keyProblem === "provider_key_rejected" ? status === "failed" || status === "idle" : status === "unavailable")
    ? checkKeyCopy(keyProblem, keysOnServer ? "server" : "browser") : null;
  const message = status === "unavailable" && textIsEmpty ? undefined
    : keyCopy ? (
      <>
        {keyCopy.text} Checks on this device still work.{" "}
        <Link href="/settings" className="font-semibold text-accent underline underline-offset-2">{keyCopy.action}</Link>
      </>
    )
    : status === "unavailable" && keysOnServer ? (
      <>
        AI checking isn&apos;t ready. Checks on this device still work.{" "}
        <Link href="/settings" className="font-semibold text-accent underline underline-offset-2">
          See what&apos;s missing
        </Link>
      </>
    ) : localModelNote && (status === "failed" || status === "idle") ? `${localModelNote} Checks on this device still work.`
    : MESSAGES[status];
  const blocked = status === "quota" || status === "unavailable";
  const pending = status === "pending";
  const nearLimit = length >= MAX_TEXT_LENGTH * 0.8;

  const slotParts: string[] = [];
  if (checksLeft !== null) slotParts.push(`${checksLeft} ${checksLeft === 1 ? "check" : "checks"} left today`);
  if (nearLimit) slotParts.push(`${length.toLocaleString("en-US")} / ${MAX_TEXT_LENGTH.toLocaleString("en-US")} characters`);

  return (
    <div className="relative shrink-0 border-t border-line bg-paper/95 px-4 py-2.5">
      <ProviderPauseNotice pause={providerPause} />
      {localCheckStatus === "starting" ? (
        <p role="status" className="mb-2 text-sm leading-snug text-ink-muted">Starting on-device checks…</p>
      ) : null}
      {detectStatus === "scanning" ? (
        <p role="status" className="mb-2 text-sm leading-snug text-ink-muted">Looking for sentences to improve…</p>
      ) : null}
      {detectStatus === "quota" ? (
        <p role="status" className="mb-2 flex items-start gap-1.5 text-sm leading-snug text-caution">
          <AlertIcon size={16} className="mt-0.5 shrink-0" />
          <span>Automatic suggestions are used up for today. Check with AI still works.</span>
        </p>
      ) : null}
      {pending ? (
        <div
          role="progressbar"
          aria-label="Checking your text"
          className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-accent-soft"
        >
          <div className="h-full w-1/4 animate-slide bg-accent" />
        </div>
      ) : null}

      {languageNote ? <div className="@3xl:hidden">{languageNote}</div> : null}
      {message ? (
        <p
          role={status === "failed" ? "alert" : "status"}
          className={
            "mb-2 flex items-start gap-1.5 text-sm leading-snug " +
            (status === "pending" ? "text-ink-muted" : "text-caution")
          }
        >
          {status === "pending" ? null : <AlertIcon size={16} className="mt-0.5 shrink-0" />}
          <span>{message}</span>
        </p>
      ) : null}

      <div className="flex flex-col gap-2 @3xl:flex-row @3xl:items-center @3xl:justify-between">
        <p
          id="editor-limit"
          className={"min-h-4 text-xs tabular-nums text-ink-muted " + (checksLeft === 0 ? "font-semibold text-caution" : "")}
        >
          {slotParts.join(" · ")}
        </p>
        <div className="flex items-center justify-end gap-2">
          {suggestionCount > 0 ? (
            <Button className="@3xl:hidden" variant="secondary" onClick={onOpenSheet}>
              {suggestionCount} {suggestionCount === 1 ? "suggestion" : "suggestions"}
            </Button>
          ) : null}
          <Button
            variant="primary"
            onClick={onCheck}
            pending={pending}
            disabled={textIsEmpty || blocked}
          >
            {pending ? null : <SparkIcon size={16} />}
            {pending ? "Checking…" : status === "failed" ? "Try again" : "Check with AI"}
          </Button>
        </div>
      </div>
    </div>
  );
}
