"use client";

import type { FocusEvent } from "react";
import { Button } from "@/components/ui/button";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import {
  AlertIcon,
  BookmarkIcon,
  DeviceIcon,
  ErrorIcon,
  PenIcon,
  SparkIcon,
} from "@/components/ui/icons";
import type { Suggestion, SuggestionCategory, SuggestionSource } from "@/shared/contracts";
import { STYLE_LABEL } from "@/shared/suggestions/kinds";
import { changePieces, sentenceChange, spokenChange } from "@/shared/suggestions/sentence-change";
import { describeChange, splitSpaces, spoken, type ChangeView } from "./change-view";

// Each category differs in icon, label and colour, so Style and Expression never read as errors.
const CATEGORY: Record<SuggestionCategory, { label: string; className: string; Icon: typeof ErrorIcon }> = {
  error: { label: "Error", className: "bg-error-soft text-error", Icon: ErrorIcon },
  style: { label: "Style", className: "bg-caution-soft text-caution", Icon: PenIcon },
  expression: { label: "Expression", className: "bg-info-soft text-info", Icon: BookmarkIcon },
};

export function CategoryBadge({ category }: { category: SuggestionCategory }) {
  const { label, className, Icon } = CATEGORY[category];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${className}`}>
      <Icon size={14} />
      {label}
    </span>
  );
}

function SourceLabel({ source }: { source: SuggestionSource }) {
  const local = source === "local";
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-ink-muted">
      {local ? <DeviceIcon size={13} /> : <SparkIcon size={13} />}
      {local ? "On this device" : "AI check"}
    </span>
  );
}

// Spaces that would be invisible are drawn as a subtle marker, and announced.
function Visible({ text }: { text: string }) {
  return splitSpaces(text).map((part, i) =>
    part.marker ? (
      <span key={i} className="rounded-sm bg-ink/10 px-0.5 font-normal not-italic text-ink-muted">
        <span aria-hidden="true">{part.text}</span>
        <span className="sr-only">{part.text.length === 1 ? " space " : " spaces "}</span>
      </span>
    ) : (
      <span key={i}>{part.text}</span>
    ),
  );
}

// A rewritten sentence, drawn like the card in other apps: what goes is struck,
// what comes is bold, the rest is ordinary text. Only the new sentence is copied.
export function SentenceChangeText({ original, replacement, className = "" }: { original: string; replacement: string; className?: string }) {
  const change = sentenceChange(original, replacement);
  const old = "select-none text-error line-through decoration-1";
  const fresh = "font-bold text-success no-underline";
  return (
    <p className={`${className} whitespace-pre-wrap text-base leading-snug [overflow-wrap:anywhere]`}>
      <span className="sr-only select-none">{spokenChange(change)}</span>
      <span aria-hidden="true">
        {change.whole ? (
          <>
            <del className={`block ${old}`}>{change.parts[0].text}</del>
            <ins className={`mt-1 block ${fresh}`}>{change.parts[1].text}</ins>
          </>
        ) : changePieces(change.parts).map((piece, at) =>
          piece.kind === "removed" ? <del key={at} className={old}>{piece.text}</del>
            : piece.kind === "inserted" ? <ins key={at} className={fresh}>{piece.text}</ins>
              : <span key={at} className={piece.kind === "gap" ? "select-none" : undefined}>{piece.text}</span>)}
      </span>
    </p>
  );
}

// The change as one line: a label for punctuation and spacing edits, otherwise
// the old words struck through and the new ones in bold.
export function ChangeSummary({ suggestion, change, className = "" }: { suggestion: Suggestion; change: ChangeView; className?: string }) {
  const { original, replacement } = suggestion;
  return change.label ? (
    <p className={`${className} text-base font-semibold leading-snug`}>{change.label}</p>
  ) : (
    <p className={`${className} text-base leading-snug [overflow-wrap:anywhere]`}>
      <span className="sr-only">Change </span>
      <span className="text-error line-through decoration-1">
        <Visible text={original} />
      </span>
      <span aria-hidden="true" className="mx-1.5 text-ink-muted">
        →
      </span>
      <span className="sr-only"> to </span>
      {replacement === "" ? (
        <span className="font-semibold italic">remove it</span>
      ) : (
        <span className="font-bold text-success">
          <Visible text={replacement} />
        </span>
      )}
    </p>
  );
}

export function SuggestionCard({
  suggestion,
  text,
  active,
  onActivate,
  onDeactivate,
  onFocusCard,
  onApply,
  onDismiss,
  onAddToDictionary,
  compact = false,
  clarityRewrite = false,
}: {
  suggestion: Suggestion;
  // The current text, so the card can show the words around the change.
  text: string;
  active: boolean;
  onActivate: (id: string) => void;
  onDeactivate: (id: string) => void;
  // Keyboard focus also scrolls the text to the range; hovering does not.
  onFocusCard: (id: string) => void;
  // A spelling candidate overrides the suggestion's default replacement.
  onApply: (id: string, replacement?: string) => void;
  onDismiss: (id: string) => void;
  // Without a handler the dictionary action is not shown at all.
  onAddToDictionary?: (id: string) => void;
  compact?: boolean;
  clarityRewrite?: boolean;
}) {
  const { id, category, original, replacement, reason, meaningChange } = suggestion;
  const change = describeChange(text, suggestion);
  // Harper's message for a spacing or punctuation edit says what the label says.
  const showReason = !(change.label && suggestion.source === "local");
  const summary = clarityRewrite ? replacement : change.label ?? `${spoken(original)} to ${spoken(replacement)}`;
  // Local spelling suggestions list every offered replacement, best first.
  const spellingCandidates =
    suggestion.source === "local" ? (suggestion.candidates ?? []).slice(0, 3) : [];

  const handleBlur = (event: FocusEvent<HTMLLIElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onDeactivate(id);
  };

  return (
    <li
      data-suggestion-id={id}
      onMouseEnter={() => onActivate(id)}
      onMouseLeave={() => onDeactivate(id)}
      onFocus={() => {
        onActivate(id);
        onFocusCard(id);
      }}
      onBlur={handleBlur}
      className={
        "rounded-tile border bg-card p-3 transition-colors duration-150 " +
        (active ? "border-accent bg-accent-soft/40 ring-2 ring-accent/30" : "border-line")
      }
    >
      <div className="flex items-center justify-between gap-2">
        {compact ? (
          <span className="inline-flex items-center gap-2 text-xs font-semibold text-ink-muted">
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${clarityRewrite ? "bg-info" : category === "error" ? "bg-error" : category === "style" ? "bg-caution" : "bg-accent"}`} />
            {clarityRewrite ? STYLE_LABEL : CATEGORY[category].label}
          </span>
        ) : <CategoryBadge category={category} />}
        {!compact ? <SourceLabel source={suggestion.source} /> : null}
      </div>

      {clarityRewrite ? <SentenceChangeText original={original} replacement={replacement} className="mt-2" />
        : <ChangeSummary suggestion={suggestion} change={change} className="mt-2" />}

      {!compact && (change.before || change.after) ? (
        <p className="mt-1 text-sm leading-snug text-ink-muted [overflow-wrap:anywhere]">
          <span className="sr-only">In your text: </span>
          {change.before}
          {change.removed ? (
            <del className="rounded-sm bg-error-soft px-0.5 text-error decoration-1">
              <Visible text={change.removed} />
            </del>
          ) : null}
          {change.removed && change.added ? <span className="sr-only"> changed to </span> : null}
          {change.added ? (
            <ins className="rounded-sm bg-accent-soft px-0.5 font-semibold text-ink no-underline">
              <Visible text={change.added} />
            </ins>
          ) : null}
          {change.after}
        </p>
      ) : null}

      {category === "expression" ? <VocabularyPronunciation text={replacement} ipa={suggestion.ipa} /> : null}

      {showReason ? <p className="mt-1 text-sm leading-snug text-ink-muted">{reason}</p> : null}

      {meaningChange ? (
        <p className="mt-2 flex items-start gap-1.5 rounded-chip bg-caution-soft px-2 py-1.5 text-xs font-semibold leading-snug text-caution">
          <AlertIcon size={14} className="mt-px shrink-0" />
          <span>Changes meaning. Check it still says what you mean.</span>
        </p>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center gap-1">
        {spellingCandidates.length ? (
          spellingCandidates.map((candidate, index) => (
            <Button
              key={`${candidate}-${index}`}
              size="sm"
              variant="soft"
              onClick={() => onApply(id, candidate)}
              aria-label={`Apply: ${spoken(original)} to ${spoken(candidate)}`}
            >
              {candidate}
            </Button>
          ))
        ) : (
          <Button size="sm" variant="soft" onClick={() => onApply(id)} aria-label={`Apply: ${summary}`}>
            Apply
          </Button>
        )}
        {spellingCandidates.length && onAddToDictionary ? (
          <Button
            size="sm"
            variant="quiet"
            onClick={() => onAddToDictionary(id)}
            aria-label={`Add ${spoken(original)} to dictionary`}
          >
            Add to dictionary
          </Button>
        ) : null}
        <Button size="sm" variant="quiet" onClick={() => onDismiss(id)} aria-label={`Dismiss: ${change.label ?? spoken(original)}`}>
          Dismiss
        </Button>
      </div>
    </li>
  );
}
