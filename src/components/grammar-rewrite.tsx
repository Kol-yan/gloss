"use client";

import { useId, useState, type ReactNode } from "react";
import { WordReason } from "@/components/word-reason";
import type { GrammarRewriteAnswerResponse, GrammarRewriteTask } from "@/shared/contracts";
import "./grammar-rewrite.css";

export const GRAMMAR_EYEBROW = "Grammar · rewrite";
export const GRAMMAR_RESULT_RIGHT = "Rewritten correctly";
export const GRAMMAR_RESULT_WRONG = "Not yet";
export const GRAMMAR_INSTRUCTION = "Rewrite the sentence so it is correct.";
export const GRAMMAR_SOURCE_NOTE = "From your writing";
export const GRAMMAR_SOURCE_HELP = "This is your own sentence. You accepted this kind of fix three times in 14 days.";

// The sentence as the learner wrote it, with the part to fix struck through.
export function MarkedWrong({ sentence, start, end }: { sentence: string; start: number; end: number }): ReactNode {
  if (start >= end || end > sentence.length) return sentence;
  return <>{sentence.slice(0, start)}<del className="grammar-rewrite-del">{sentence.slice(start, end)}</del>{sentence.slice(end)}</>;
}

// The fixed sentence with the corrected part marked.
export function MarkedFixed({ sentence, start, end }: { sentence: string; start: number; end: number }): ReactNode {
  if (start >= end || end > sentence.length) return sentence;
  return <>{sentence.slice(0, start)}<ins className="grammar-rewrite-ins">{sentence.slice(start, end)}</ins>{sentence.slice(end)}</>;
}

// The one grammar task of a practice session. It looks like the other tasks:
// a short label, the learner's own sentence, an answer field, Skip and Check.
export function GrammarRewrite({
  task,
  result = null,
  busy = false,
  notice = null,
  onCheck,
  onSkip,
  onContinue,
}: {
  task: GrammarRewriteTask;
  result?: GrammarRewriteAnswerResponse | null;
  busy?: boolean;
  notice?: string | null;
  onCheck: (answer: string) => void;
  onSkip: () => void;
  onContinue: () => void;
}) {
  const [answer, setAnswer] = useState(task.sentence);
  const fieldId = useId();

  if (result) {
    return (
      <div className="practice-session-answer-screen">
        <div className="practice-session-answer-body">
          <p className="practice-session-eyebrow">{GRAMMAR_EYEBROW}</p>
          <p className="practice-session-result-label" role="status">{result.correct ? GRAMMAR_RESULT_RIGHT : GRAMMAR_RESULT_WRONG}</p>
          <p className="practice-session-hero"><MarkedWrong sentence={task.sentence} start={task.wrongStart} end={task.wrongEnd} /></p>
          <p className="grammar-rewrite-fixbox"><MarkedFixed sentence={result.fixed} start={result.fixedStart} end={result.fixedEnd} /></p>
          <p className="grammar-rewrite-rule">{result.ruleLine}</p>
          <p className="grammar-rewrite-source">
            {GRAMMAR_SOURCE_NOTE}
            <WordReason reason={GRAMMAR_SOURCE_HELP} label="Where is this sentence from?" />
          </p>
        </div>
        <footer className="practice-session-footer-answer">
          <span />
          <button className="practice-session-primary-button" type="button" onClick={onContinue}>Continue</button>
        </footer>
      </div>
    );
  }

  const changed = answer.trim() !== "" && answer.trim() !== task.sentence.trim();
  return (
    <form
      className="practice-session-session-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (changed && !busy) onCheck(answer.trim());
      }}
    >
      <div className="practice-session-session-body">
        <p className="practice-session-eyebrow">{GRAMMAR_EYEBROW}</p>
        <p className="practice-session-hero"><MarkedWrong sentence={task.sentence} start={task.wrongStart} end={task.wrongEnd} /></p>
        <p className="practice-session-instruction">{GRAMMAR_INSTRUCTION}</p>
        <div className="practice-session-recall-field">
          <label className="practice-session-sr-only" htmlFor={fieldId}>Your rewrite</label>
          <textarea
            id={fieldId}
            autoFocus
            rows={3}
            autoComplete="off"
            spellCheck={false}
            value={answer}
            maxLength={600}
            onChange={(event) => setAnswer(event.target.value)}
            disabled={busy}
          />
        </div>
        {notice ? <p className="practice-session-notice" role="status">{notice}</p> : null}
      </div>
      <footer className="practice-session-footer">
        <button className="practice-session-secondary-button" type="button" onClick={onSkip} disabled={busy}>Skip</button>
        <button className="practice-session-primary-button" type="submit" disabled={busy || !changed}>
          {busy ? "Checking…" : "Check answer"}
        </button>
      </footer>
    </form>
  );
}
