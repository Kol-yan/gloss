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
              <span className="practice-summary-state">
                {!entry.checked
                  ? `${labelFor(entry.status)} · Not checked`
                  : moved ? `${labelFor(entry.beforeStatus)} → ${labelFor(entry.status)}` : labelFor(entry.status)}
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
  return text === "No schedule change" ? SAME_SCHEDULE_TEXT : text;
}
