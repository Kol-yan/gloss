export const PRACTICE_TASK_TYPES = [
  "cloze",
  "meaning_recognition",
  "definition_match",
  "collocation_fill",
  "meaning_to_word",
  "context_recall",
  "example_completion",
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
  // The initial rung is assigned once when a fresh word enters a session.
  initialRung?: 1 | 2 | 3;
  // Once the learner answers, the first journaled rung anchors this word's ladder.
  firstPracticeRung?: 1 | 2 | 3 | 4 | null;
  // Stable within a session; combined with repetitions to rotate rung-four formats.
  variationIndex?: number;
  familiarity: PracticeFamiliarity | null;
  reaction: PracticeReaction | null;
  status: "learning" | "ready" | "active" | "hidden";
  hasCollocations: boolean;
  transparent?: boolean;
  polysemous?: boolean;
  recent: RecentPracticeOutcome[];
}

// A word the learner has not told us they know and has never practiced. Its
// first task offers choices: nobody can write a word they have not met.
export function isFirstMeeting(input: Pick<TaskChoiceInput, "repetitions" | "firstPracticeRung" | "familiarity" | "status">): boolean {
  return clampRepetitions(input.repetitions) === 0 && input.firstPracticeRung == null && input.status === "learning" &&
    (input.familiarity === null || input.familiarity === "unknown");
}

// From recognizing an expression to using it. A round follows this order.
const DIFFICULTY: Record<PracticeTaskType, number> = {
  meaning_recognition: 1, definition_match: 2, cloze: 3, collocation_fill: 4, example_completion: 5,
  context_recall: 6, meaning_to_word: 7, define_in_own_words: 8, use_in_sentence: 9,
};
const MAX_SAME_IN_A_ROW = 2;

// Easy tasks first, the learner's own sentences last. An easier task steps in
// only where one kind would otherwise come three times in a row. Built from the
// end, so such a task moves back as little as possible.
export function orderByDifficulty<T extends { taskType: PracticeTaskType }>(tasks: readonly T[]): T[] {
  const rest = tasks.map((task, index) => ({ task, index }))
    .sort((a, b) => DIFFICULTY[a.task.taskType] - DIFFICULTY[b.task.taskType] || a.index - b.index).map(({ task }) => task);
  const ordered: T[] = [];
  const run = (type: PracticeTaskType) => {
    let length = 0;
    while (ordered[length]?.taskType === type) length += 1;
    return length;
  };
  // Whether the remaining tasks can still be laid out within the limit once
  // `next` is placed.
  const leavesRoom = (next: T) => {
    const others = rest.filter((task) => task !== next);
    return [...new Set(others.map((task) => task.taskType))].every((type) => {
      const same = others.filter((task) => task.taskType === type).length;
      const beside = type === next.taskType ? run(type) + 1 : 0;
      return same <= MAX_SAME_IN_A_ROW * (others.length - same + 1) - beside;
    });
  };
  while (rest.length) {
    const allowed = rest.filter((task) => run(task.taskType) < MAX_SAME_IN_A_ROW);
    const next = [...allowed].reverse().find(leavesRoom) ?? allowed.at(-1) ?? rest.at(-1)!;
    rest.splice(rest.indexOf(next), 1);
    ordered.unshift(next);
  }
  return ordered;
}

const OTHER_KIND: Record<PracticeTaskType, { taskType: PracticeTaskType; rung: 1 | 2 | 3 | 4 }> = {
  meaning_recognition: { taskType: "definition_match", rung: 2 },
  definition_match: { taskType: "cloze", rung: 3 },
  cloze: { taskType: "definition_match", rung: 2 },
  collocation_fill: { taskType: "cloze", rung: 3 },
  meaning_to_word: { taskType: "context_recall", rung: 4 },
  context_recall: { taskType: "example_completion", rung: 4 },
  example_completion: { taskType: "meaning_to_word", rung: 4 },
  define_in_own_words: { taskType: "use_in_sentence", rung: 4 },
  use_in_sentence: { taskType: "define_in_own_words", rung: 4 },
};

// The same word does not get the same kind of task twice running. The other
// kind is of about the same difficulty. A transparent expression is practiced
// by using it, so it is recalled from a situation instead of explained.
export function differentFromLast<T extends Pick<TaskChoice, "taskType" | "rung">>(
  task: T, last: PracticeTaskType | null, transparent: boolean,
): T {
  if (task.taskType !== last) return task;
  const other = transparent && last === "use_in_sentence"
    ? { taskType: "context_recall" as const, rung: 4 as const } : OTHER_KIND[last];
  return { ...task, ...other };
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

  // Transparent constructions are practised by using them, not by defining
  // them; polysemous ones by explaining one contextual sense.
  if (input.transparent && !isFirstMeeting(input)) return { taskType: "use_in_sentence", rung: 4, stuck: false };
  if (input.polysemous && repetitions >= 3) return { taskType: "define_in_own_words", rung: 4, stuck: false };

  // Actively used words stay on light tasks. A fresh round can vary the light
  // choice between recognition and cloze without moving an active word up its
  // vocabulary ladder.
  if (input.status === "active" || input.familiarity === "actively_using") {
    if (input.initialRung === 1) return { taskType: "meaning_recognition", rung: 1, stuck: false };
    if (input.initialRung !== undefined) return { taskType: "cloze", rung: 3, stuck: false };
    return repetitions === 0 || repetitions % 2 === 1
      ? { taskType: "cloze", rung: 3, stuck: false }
      : { taskType: "meaning_recognition", rung: 1, stuck: false };
  }

  if (input.repetitions === 0 && input.initialRung !== undefined) {
    return taskAtRung(input.initialRung, input.hasCollocations && !isFirstMeeting(input));
  }

  // "Already know" routes away from heavier work for a short maintenance run.
  if (input.reaction === "already_know") return { taskType: "cloze", rung: 3, stuck: false };
  if (input.reaction === "too_easy") {
    return input.hasCollocations
      ? { taskType: "collocation_fill", rung: 3, stuck: false }
      : { taskType: "definition_match", rung: 2, stuck: false };
  }

  // Familiarity is an overlay on top of the ordinary repetition ladder.
  if (input.familiarity === "unknown" && repetitions <= 2 && input.firstPracticeRung == null) {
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

  // Fresh words are distributed across the first three rungs. Once those
  // learner-specific overlays have had a chance to route the task, the first
  // journaled rung anchors this word's own ladder as repetitions grow.
  if (input.firstPracticeRung !== null && input.firstPracticeRung !== undefined) {
    return taskAtRung(
      Math.min(4, input.firstPracticeRung + repetitions),
      input.hasCollocations,
      input.variationIndex ?? 0,
    );
  }

  if (repetitions <= 1) return { taskType: "cloze", rung: 3, stuck: false };
  if (repetitions === 2) return { taskType: "definition_match", rung: 2, stuck: false };
  if (repetitions <= 4) return { taskType: "cloze", rung: 3, stuck: false };

  // Later repetitions use uncued typed recall. Model-scored output is added
  // separately at the session level, with the original 15% cap.
  return rungFourTask(input.variationIndex ?? 0);
}

function rungFourTask(variationIndex: number): TaskChoice {
  const rungFourTypes = ["meaning_to_word", "context_recall", "example_completion"] as const;
  return {
    taskType: rungFourTypes[((variationIndex % rungFourTypes.length) + rungFourTypes.length) % rungFourTypes.length],
    rung: 4,
    stuck: false,
  };
}

function taskAtRung(rung: number, hasCollocations: boolean, variationIndex = 0): TaskChoice {
  if (rung <= 1) return { taskType: "meaning_recognition", rung: 1, stuck: false };
  if (rung === 2) return { taskType: "definition_match", rung: 2, stuck: false };
  if (rung === 3) return { taskType: hasCollocations ? "collocation_fill" : "cloze", rung: 3, stuck: false };
  return rungFourTask(variationIndex);
}

export function taskInstruction(taskType: PracticeTaskType, target: string): string {
  switch (taskType) {
    case "cloze": return "Choose the missing expression.";
    case "meaning_recognition": return "Choose the meaning of the highlighted expression.";
    case "definition_match": return "Choose the expression it describes.";
    case "collocation_fill": return "Write the missing expression.";
    case "meaning_to_word": return "Write the expression with this meaning.";
    case "context_recall": return "Write the expression for this situation.";
    case "example_completion": return "Write the missing expression.";
    case "define_in_own_words": return `Explain “${target}” in your own words.`;
    case "use_in_sentence": return `Write a sentence using “${target}”.`;
  }
}

export function taskAnswerMode(taskType: PracticeTaskType): "choice" | "typed" | "output" {
  if (taskType === "meaning_to_word" || taskType === "context_recall" || taskType === "example_completion" || taskType === "collocation_fill") return "typed";
  if (taskType === "define_in_own_words" || taskType === "use_in_sentence") return "output";
  return "choice";
}

