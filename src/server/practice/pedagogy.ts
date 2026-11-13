export const PRACTICE_TASK_TYPES = [
  "cloze",
  "meaning_recognition",
  "definition_match",
  "collocation_fill",
  "meaning_to_word",
  "define_in_own_words",
  "use_in_sentence",
] as const;

export type PracticeTaskType = (typeof PRACTICE_TASK_TYPES)[number];
export type PracticeFamiliarity = "unknown" | "seen_in_context" | "know_not_using" | "actively_using";
export type PracticeReaction = "already_know" | "too_easy" | "not_relevant" | "too_hard";

export interface RecentPracticeOutcome {
  correct: boolean;
  hintLevel: number;
}

export interface TaskChoiceInput {
  repetitions: number;
  familiarity: PracticeFamiliarity | null;
  reaction: PracticeReaction | null;
  status: "learning" | "ready" | "active" | "hidden";
  hasCollocations: boolean;
  recent: RecentPracticeOutcome[];
}

export interface TaskChoice {
  taskType: PracticeTaskType;
  rung: 1 | 2 | 3 | 4;
  stuck: boolean;
}

const clampRepetitions = (value: number) => Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));

export function choosePracticeTask(input: TaskChoiceInput): TaskChoice {
  const repetitions = clampRepetitions(input.repetitions);
  const lastThree = input.recent.slice(0, 3);
  const stuck = lastThree.length === 3 && lastThree.every((item) => !item.correct || item.hintLevel > 0);
  if (stuck || input.reaction === "too_hard") return { taskType: "cloze", rung: 3, stuck };

  // Active words remain on light tasks regardless of other self-reports.
  if (input.status === "active" || input.familiarity === "actively_using") {
    return repetitions % 2 === 0
      ? { taskType: "meaning_recognition", rung: 1, stuck: false }
      : { taskType: "cloze", rung: 3, stuck: false };
  }

  // "Already know" routes away from heavier work for a short maintenance run.
  if (input.reaction === "already_know") return { taskType: "cloze", rung: 3, stuck: false };
  if (input.reaction === "too_easy") {
    return input.hasCollocations
      ? { taskType: "collocation_fill", rung: 3, stuck: false }
      : { taskType: "definition_match", rung: 2, stuck: false };
  }

  // Familiarity is an overlay on top of the ordinary repetition ladder.
  if (input.familiarity === "unknown" && repetitions <= 2) {
    return { taskType: "cloze", rung: 3, stuck: false };
  }
  if (input.familiarity === "know_not_using" && repetitions <= 4) {
    return repetitions === 0
      ? { taskType: "cloze", rung: 3, stuck: false }
      : repetitions === 1
        ? { taskType: "definition_match", rung: 2, stuck: false }
      : input.hasCollocations
        ? { taskType: "collocation_fill", rung: 3, stuck: false }
        : { taskType: "definition_match", rung: 2, stuck: false };
  }

  if (repetitions <= 1) return { taskType: "cloze", rung: 3, stuck: false };
  if (repetitions === 2) return { taskType: "definition_match", rung: 2, stuck: false };
  if (repetitions <= 4) return { taskType: "cloze", rung: 3, stuck: false };

  // Later repetitions use uncued typed recall. Model-scored output is added
  // separately at the session level, with the original 15% cap.
  return { taskType: "meaning_to_word", rung: 4, stuck: false };
}

export function taskInstruction(taskType: PracticeTaskType, target: string): string {
  switch (taskType) {
    case "cloze": return "Choose the expression that completes the sentence.";
    case "meaning_recognition": return "Choose the meaning of the highlighted expression.";
    case "definition_match": return "Choose the expression that matches the meaning.";
    case "collocation_fill": return "Complete the phrase with the expression that fits.";
    case "meaning_to_word": return "Write the expression that matches the meaning.";
    case "define_in_own_words": return `Explain “${target}” in your own words.`;
    case "use_in_sentence": return `Write a sentence using “${target}”.`;
  }
}

export function taskAnswerMode(taskType: PracticeTaskType): "choice" | "typed" | "output" {
  if (taskType === "meaning_to_word" || taskType === "collocation_fill") return "typed";
  if (taskType === "define_in_own_words" || taskType === "use_in_sentence") return "output";
  return "choice";
}

