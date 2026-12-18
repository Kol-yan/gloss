import type { Sentence } from "@/lib/text";
import { buildProofreadMessages } from "./prompt";
import { resolveProofread, type ProofreadMode } from "./edits";
import { parseProofreadOutput, type ProofreadOutput } from "./schema";
import { newId } from "../ids";
import { canApply } from "../../shared/writing/text";

// Model positions are request-relative. Stored answers belong to one sentence
// and get new positions and suggestion IDs when used in another document.
export function readProofreadMisses(content: string, count: number): ProofreadOutput[] | null {
  const output = parseProofreadOutput(content);
  if (!output) return null;
  const answers: ProofreadOutput[] = Array.from({ length: count }, () => ({ corrections: [], improvements: [] }));
  for (const correction of output.corrections) {
    answers[correction.sentence_index]?.corrections.push({ ...correction, sentence_index: 0 });
  }
  for (const improvement of output.improvements) {
    answers[improvement.sentence_index]?.improvements.push({ ...improvement, sentence_index: 0 });
  }
  return answers;
}

export function missMessages(misses: readonly string[], mode: ProofreadMode) {
  return buildProofreadMessages(misses.map((text, index) => ({ index, text, start: 0, end: text.length })), mode);
}

export function resolveSentenceAnswers(sentences: Sentence[], answers: readonly ProofreadOutput[], mode: ProofreadMode) {
  const resolved = resolveProofread(sentences, {
    corrections: answers.flatMap(({ corrections }, sentence_index) => corrections.map((correction) => ({ ...correction, sentence_index }))),
    improvements: answers.flatMap(({ improvements }, sentence_index) => improvements.map((improvement) => ({ ...improvement, sentence_index }))),
  }, mode);
  const rebased = answers.flatMap((answer, index) => {
    const sentence = sentences[index];
    return (answer.rebased ?? []).filter((fix) => canApply(sentence.text, fix)).map((fix) => ({
      ...fix, id: newId(), start: sentence.start + fix.start, end: sentence.start + fix.end,
    }));
  });
  return [...resolved, ...rebased].sort((a, b) => a.start - b.start);
}
