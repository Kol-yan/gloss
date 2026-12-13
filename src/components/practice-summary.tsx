import Link from "next/link";
import type { PracticeSessionFinishResponse } from "@/shared/contracts";
import "./practice-summary.css";

// Words practised in the finished round, in session order. Rendered inside the
// practice end screen below the existing title and summary; it never repeats
// them, it only lists what happened to each answered word. Every word stays
// visible: the page scrolls, the list does not.
export function PracticeSummary({ words }: { words: PracticeSessionFinishResponse["words"] }) {
  if (!words || words.length === 0) return null;
  return (
    <section className="practice-summary" aria-label="Words in this round">
      <ul className="practice-summary-list">
        {words.map((entry, index) => {
          // An unchecked answer never moved anything, so it is shown with its
          // plain state and a "Not checked" mark instead of any transition.
          // The position keeps keys unique when one word is asked twice.
          const moved = entry.checked && entry.beforeStatus !== entry.status;
          return (
            <li key={`${index}-${entry.word}`} className="practice-summary-item">
              <span className="practice-summary-word">{entry.word}</span>
              <span className="practice-summary-state" data-outcome={entry.outcome}>
                {stateText(entry, moved)}
              </span>
              <span className="practice-summary-return">{returnText(entry.comesBackText)}</span>
            </li>
          );
        })}
      </ul>
      <p className="practice-summary-note">Use these words in your writing to make them active.</p>
      <Link className="practice-summary-link" href="/words">My words</Link>
    </section>
  );
}

// One plain line per word: how the answer went, then where the word stands.
// Older summaries carry no outcome and keep the plain state text.
function stateText(entry: NonNullable<PracticeSessionFinishResponse["words"]>[number], moved: boolean): string {
  const place = moved ? `${labelFor(entry.beforeStatus)} → ${labelFor(entry.status)}` : labelFor(entry.status);
  if (!entry.note) return entry.checked ? place : `${labelFor(entry.status)} · Not checked`;
  // A skipped or unchecked task moved nothing, so only the note is shown.
  return entry.checked ? `${entry.note} · ${place}` : entry.note;
}

function labelFor(status: string): string {
  if (status === "ready") return "Ready to use";
  if (status === "active") return "Active";
  if (status === "hidden") return "Hidden";
  return "Learning";
}

// A word that kept its schedule says so in plain words instead of repeating
// the system text.
export const SAME_SCHEDULE_TEXT = "same as before";
function returnText(text: string): string {
  if (text === "No schedule change") return SAME_SCHEDULE_TEXT;
  // "tomorrow", "in 3 days" and "later today" read as a return date.
  if (/^(tomorrow|later today|in \d+ days)$/.test(text)) return `back ${text}`;
  return text;
}
