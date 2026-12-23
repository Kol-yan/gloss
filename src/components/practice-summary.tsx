import type { PracticeSessionFinishResponse, PracticeSessionFinishWord } from "@/shared/contracts";
import { exampleSegments } from "@/lib/example-segments";
import "./practice-summary.css";

type Mark = "correct" | "almost" | "wrong" | "none";

const MARKS: Record<Mark, { label: string; path: string }> = {
  correct: { label: "Correct", path: "M5 12.5l4.5 4.5L19 7.5" },
  almost: { label: "Almost", path: "M6 12h12" },
  wrong: { label: "Not quite", path: "M6 6l12 12M18 6L6 18" },
  none: { label: "Not counted", path: "M6 12h12" },
};

// Older stored summaries carry no outcome; they are shown without a verdict.
function markFor(entry: PracticeSessionFinishWord): Mark {
  if (!entry.checked) return "none";
  if (entry.outcome === "missed") return "wrong";
  if (entry.outcome === "almost") return "almost";
  return entry.outcome ? "correct" : "none";
}

// A word that kept its schedule says so in plain words instead of repeating
// the system text.
export const SAME_SCHEDULE_TEXT = "same as before";
function dueText(text: string): string {
  if (text === "No schedule change") return SAME_SCHEDULE_TEXT;
  if (text === "Comes back next round") return "next round";
  if (text === "Hidden from practice") return "hidden";
  return text;
}

// The words of the finished round: verdict, word and when it is due. A row
// opens to the meaning and example the learner saw on its answer card.
export function PracticeSummary({ words }: { words: PracticeSessionFinishResponse["words"] }) {
  if (!words || words.length === 0) return null;
  return (
    <ul className="practice-summary" aria-label="Words in this round">
      {words.map((entry, index) => {
        const mark = markFor(entry);
        const row = (
          <>
            <span className="practice-summary-mark" data-mark={mark} role="img" aria-label={MARKS[mark].label}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d={MARKS[mark].path} /></svg>
            </span>
            <span className="practice-summary-word">{entry.word}</span>
            <span className="practice-summary-return">{dueText(entry.comesBackText)}</span>
          </>
        );
        // The position keeps keys unique when one word is asked twice.
        return (
          <li key={`${index}-${entry.word}`} className="practice-summary-item">
            {entry.meaning || entry.example ? (
              <details>
                <summary className="practice-summary-row">{row}</summary>
                <div className="practice-summary-more">
                  {entry.meaning ? <span>{entry.meaning}</span> : null}
                  {entry.example ? <p>{exampleSegments(entry.example, entry.word).map((part, i) => part.target ? <strong key={i}>{part.text}</strong> : <span key={i}>{part.text}</span>)}</p> : null}
                </div>
              </details>
            ) : <div className="practice-summary-row">{row}</div>}
          </li>
        );
      })}
    </ul>
  );
}
