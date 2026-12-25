import { useState } from "react";
import type { PracticeRoundAdvice, PracticeSessionFinishResponse, PracticeSessionFinishWord } from "@/shared/contracts";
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

// The words of the finished round: verdict, word and, when the mark does not
// show it, what the learner did. Nothing is said about when a word returns:
// gloss has no lesson schedule, so a date would read as a debt. A row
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
            {entry.note ? <span className="practice-summary-note">{entry.note}</span> : null}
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

// One line under the list about one word, with one action. "Show it less
// often" works in place: the line then says what was done and offers Undo.
export function RoundAdvice({ advice, disabled, onEasier, onLessOften, onUndo }: {
  advice: PracticeRoundAdvice;
  disabled: boolean;
  onEasier: () => void;
  onLessOften: () => Promise<boolean>;
  onUndo: () => Promise<boolean>;
}) {
  const [rested, setRested] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const word = <b>{advice.word}</b>;
  const toggleRest = async () => {
    setSaving(true);
    setFailed(false);
    const saved = await (rested ? onUndo() : onLessOften());
    setSaving(false);
    if (saved) setRested(!rested);
    else setFailed(true);
  };
  const easier = advice.kind === "easier_task";
  return (
    <div className="practice-advice">
      <p role="status">
        {failed ? "That did not work. Please try again."
          : easier ? <>You missed {word} three times in a row.</>
            : rested ? <>You will see {word} less often.</>
              : <>You got {word} right three times in a row.</>}
      </p>
      <button type="button" disabled={disabled || saving} onClick={easier ? onEasier : () => void toggleRest()}>
        {easier ? "Try an easier task" : rested ? "Undo" : "Show it less often"}
      </button>
    </div>
  );
}
