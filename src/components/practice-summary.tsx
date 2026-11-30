import Link from "next/link";
import type { PracticeSessionFinishResponse } from "@/shared/contracts";
import "./practice-summary.css";

// Words practised in the finished round, in session order. Rendered inside the
// practice end screen below the existing title and summary; it never repeats
// them, it only lists what happened to each answered word.
export function PracticeSummary({ words }: { words: PracticeSessionFinishResponse["words"] }) {
  if (!words || words.length === 0) return null;
  return (
    <section className="practice-summary" aria-label="Words in this round">
      <ul className="practice-summary-list">
        {words.map((entry) => {
          // An unchecked answer never moved anything, so it is shown with its
          // plain state and a "Not checked" mark instead of any transition.
          if (!entry.checked) {
            return (
              <li key={entry.word} className="practice-summary-item">
                <span className="practice-summary-word">{entry.word}</span>
                <span className="practice-summary-state">{labelFor(entry.status)}</span>
                <span className="practice-summary-unchecked">Not checked</span>
                <span className="practice-summary-return">{entry.comesBackText}</span>
              </li>
            );
          }
          const moved = entry.beforeStatus !== entry.status;
          return (
            <li key={entry.word} className="practice-summary-item">
              <span className="practice-summary-word">{entry.word}</span>
              <span className="practice-summary-state">
                {moved ? `${labelFor(entry.beforeStatus)} → ${labelFor(entry.status)}` : labelFor(entry.status)}
              </span>
              <span className="practice-summary-return">{entry.comesBackText}</span>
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
