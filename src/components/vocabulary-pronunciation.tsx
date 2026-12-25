"use client";

import { useId, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { isSingleLexicalWord, sanitizeIpa } from "@/lib/pronunciation";
import {
  getPronunciationState,
  getServerPronunciationState,
  pronouncePhrase,
  pronounceWord,
  stopOwnedPronunciation,
  subscribePronunciation,
} from "@/features/speech/pronunciation";
import { Button } from "./ui/button";
import { SpeakerIcon } from "./ui/icons";
import "./listen-button.css";

export function VocabularyPronunciation({ text, ipa, allowPhrase = false, iconOnly = false, column = false, phoneClasses }: {
  text: string | null | undefined;
  ipa?: string | null;
  allowPhrase?: boolean;
  iconOnly?: boolean;
  // For word lists: the transcription and the round button each keep a fixed
  // place, so they line up from row to row.
  column?: boolean;
  // With `column`, for a list that lays its phone row out by itself: below the
  // `sm` width the transcription and the button become items of the row's own
  // grid, placed by these classes.
  phoneClasses?: { ipa: string; button: string };
}) {
  if (!text || (!isSingleLexicalWord(text) && (!allowPhrase || !/^[\p{L}\p{M}\p{N}'’ -]{1,120}$/u.test(text.trim())))) return null;
  const word = text.trim();
  // A phrase shows its audio even without a stored transcription: the local
  // voice reads it, and the IPA line appears when one is known.
  const pronunciation = sanitizeIpa(ipa, word);
  return <WordPronunciation key={word} word={word} ipa={pronunciation} allowPhrase={allowPhrase} iconOnly={iconOnly || column} column={column} phoneClasses={phoneClasses} />;
}

function place(wide: string, always: string, phone: string | undefined): string {
  return phone ? `${phone} ${wide}` : always;
}

function WordPronunciation({ word, ipa, allowPhrase, iconOnly = false, column = false, phoneClasses }: { word: string; ipa: string | null; allowPhrase: boolean; iconOnly?: boolean; column?: boolean; phoneClasses?: { ipa: string; button: string } }) {
  const [owner] = useState(() => Symbol("pronunciation"));
  const statusId = useId();
  const state = useSyncExternalStore(subscribePronunciation, getPronunciationState, getServerPronunciationState);
  const playing = state.activeOwner === owner;
  const failed = state.errorOwner === owner;
  const blocked = state.microphoneActive || state.availability !== "ready";

  useLayoutEffect(() => () => stopOwnedPronunciation(owner), [owner]);

  const label = state.microphoneActive ? "Audio paused"
    : state.availability === "loading" ? "Loading voice…"
      : state.availability === "unavailable" ? "Audio unavailable" : playing ? "Stop" : "Listen";
  const explanation = state.microphoneActive ? "Pronunciation is paused while the microphone is in use."
    : state.availability === "loading" ? "Loading local English voices from this device."
      : state.availability === "unavailable" ? "No local English voice is available on this device."
        : failed ? "Pronunciation could not play. Try again." : `Uses a local English voice (${state.voiceLanguage}) on this device.`;

  return (
    <div className={column
      ? `min-w-0 grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-2 gap-y-0.5 ${phoneClasses ? "contents sm:grid" : "grid"}`
      : "mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5"}>
      {ipa ? (
        <span aria-label={`US IPA: ${ipa}`} className={`text-sm leading-snug text-ink-muted${column ? ` ${place("sm:col-start-1 sm:row-start-1", "col-start-1 row-start-1", phoneClasses?.ipa)} min-w-0 [overflow-wrap:anywhere]` : ""}`}><span className="text-xs">US IPA </span>{ipa}</span>
      ) : null}
      <Button
        variant="quiet"
        size="sm"
        className={iconOnly ? `practice-pronunciation-listen${column ? ` ${place("sm:col-start-2 sm:row-span-1 sm:row-start-1", "col-start-2 row-start-1", phoneClasses?.button)}` : ""}` : "h-8 px-1 text-xs"}
        disabled={blocked && !playing}
        aria-label={playing ? `Stop pronunciation of ${word}` : `Pronounce ${word}`}
        aria-describedby={statusId}
        aria-pressed={playing}
        onClick={() => playing ? stopOwnedPronunciation(owner) : (isSingleLexicalWord(word) ? pronounceWord(word, owner) : allowPhrase && pronouncePhrase(word, owner))}
      >
        {iconOnly ? (<><SpeakerIcon size={20} /><span className="sr-only">{label}</span></>) : label}
      </Button>
      {state.availability === "ready" && state.voiceLanguage && !/^en-US(?:-|$)/i.test(state.voiceLanguage) ? (
        <span className={`text-xs leading-snug text-ink-muted${column ? (phoneClasses ? " col-span-full sm:col-span-2" : " col-span-2") : ""}`}>Device voice: {state.voiceLanguage}</span>
      ) : null}
      <span id={statusId} role={failed ? "status" : undefined} className={failed || state.availability === "unavailable" ? `text-xs leading-snug text-ink-muted${column ? (phoneClasses ? " col-span-full sm:col-span-2" : " col-span-2") : ""}` : "sr-only"}>
        {explanation}
      </span>
    </div>
  );
}
