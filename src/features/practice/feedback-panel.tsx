import { CheckIcon, CrossIcon, DashIcon, TildeIcon } from "@/components/ui/icons";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { VERDICT_LABEL, type Feedback, type Verdict } from "./types";

// Verdicts differ by glyph and wording as well as colour. "Couldn't check" is
// neutral: when the model fails, that is never presented as the learner's miss.
const VERDICT_STYLE: Record<Verdict, { className: string; Icon: typeof CheckIcon }> = {
  used_well: { className: "bg-success-soft text-success", Icon: CheckIcon },
  almost: { className: "bg-caution-soft text-caution", Icon: TildeIcon },
  not_yet: { className: "bg-error-soft text-error", Icon: CrossIcon },
  unavailable: { className: "bg-neutral-soft text-neutral", Icon: DashIcon },
};

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { className, Icon } = VERDICT_STYLE[verdict];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-bold ${className}`}>
      <Icon size={16} />
      {VERDICT_LABEL[verdict]}
    </span>
  );
}


// Same Got it / Fix / Polish contract as the main session, derived here from
// the verdict, the learner's real answer and the server correction so the
// curated path answers with the same plain lines.
export function feedbackLinesFor(feedback: Feedback, answer: string): Array<{ label: string; text: string }> {
  if (feedback.verdict === "unavailable") return [];
  const lines: Array<{ label: string; text: string }> = [];
  const quoted = answer.trim() ? ` in "${answer.trim().slice(0, 120)}"` : "";
  if (feedback.verdict === "used_well" || feedback.verdict === "almost") {
    lines.push({ label: "Got it", text: `You got this right${quoted}.` });
  }
  if (feedback.verdict === "almost" && feedback.correction) lines.push({ label: "Fix", text: feedback.correction });
  if (feedback.verdict === "not_yet") {
    lines.push({ label: "Fix", text: feedback.message });
    if (feedback.correction) lines.push({ label: "Polish", text: `Try it like this: ${feedback.correction}` });
  }
  if (feedback.verdict === "used_well" && feedback.correction && feedback.correction.trim().toLowerCase() !== answer.trim().toLowerCase()) {
    lines.push({ label: "Polish", text: `A slightly more natural way: ${feedback.correction}` });
  }
  return lines.slice(0, 3);
}

export function FeedbackPanel({
  feedback,
  answer,
  answerLabel = "Your answer",
  revealTarget = false,
}: {
  feedback: Feedback;
  answer: string;
  answerLabel?: string;
  revealTarget?: boolean;
}) {
  return (
    <section
      aria-label="Feedback"
      aria-live="polite"
      className="flex flex-col gap-2.5 rounded-tile border border-line bg-card p-4 shadow-card"
    >
      <div>
        <VerdictBadge verdict={feedback.verdict} />
      </div>
      {revealTarget && feedback.verdict !== "unavailable" && feedback.target ? (
        <div>
          <p className="eyebrow">Expression to practice</p>
          <p className="mt-0.5 text-lg font-semibold leading-snug [overflow-wrap:anywhere]">{feedback.target}</p>
          <VocabularyPronunciation text={feedback.target} ipa={feedback.ipa} />
        </div>
      ) : null}
      <div>
        <p className="eyebrow">{answerLabel}</p>
        <p className="mt-0.5 border-l-2 border-line-strong pl-3 text-base leading-snug [overflow-wrap:anywhere]">{answer}</p>
      </div>
      <p className="text-base leading-snug">{feedback.message}</p>
      {feedbackLinesFor(feedback, answer).map((line) => (
        <p key={line.label} className="text-sm leading-snug"><strong>{line.label}:</strong> {line.text}</p>
      ))}
      {feedback.otherSenses?.length ? (
        <p className="text-sm text-muted-foreground">Also means: {feedback.otherSenses.join("; ")}</p>
      ) : null}
      {feedback.verdict !== "unavailable" && feedback.correction ? (
        <div className="rounded-chip bg-surface px-3 py-2">
          <p className="eyebrow">Try it like this</p>
          <p className="mt-0.5 text-base font-semibold leading-snug [overflow-wrap:anywhere]">{feedback.correction}</p>
        </div>
      ) : null}
    </section>
  );
}
