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
  almost?: boolean;
}

export interface TaskChoiceInput {
  // How many times the learner has met the word in practice.
  repetitions: number;
  // The word's stored rung, 1 to 6. A right answer without help raises it, a
  // miss lowers it (learning/priority/rules).
  rung: number;
  // Stable within a session; varies the kind of task between words of one rung.
  variationIndex?: number;
  familiarity: PracticeFamiliarity | null;
  // The learner knew the word better once, but missed it several times since.
  familiarityFell?: boolean;
  reaction: PracticeReaction | null;
  status: "learning" | "ready" | "active" | "hidden";
  transparent?: boolean;
  polysemous?: boolean;
  // The kind of task the word had last time.
  lastTaskType: PracticeTaskType | null;
  // Newest first.
  recent: RecentPracticeOutcome[];
}

// The rung each kind of task belongs to. Rungs 1 and 2 recognize the word,
// rung 3 chooses it for a gap, from rung 4 on the learner writes. Free answers
// stand above the ladder.
const TASK_RUNG: Record<PracticeTaskType, 1 | 2 | 3 | 4 | 5 | 6> = {
  meaning_recognition: 1, definition_match: 2, cloze: 3, collocation_fill: 4,
  example_completion: 5, context_recall: 5, meaning_to_word: 5, define_in_own_words: 6, use_in_sentence: 6,
};
const TOP_RUNG = 6;
const RECOGNITION_RUNG = 2;
const CHOICE_RUNG = 3;
const RECALL_RUNG = 5;
// Meetings in which a word the learner did not know is only recognized. The one
// after them is a gap with choices, the next one a gap to write in.
export const RECOGNITION_MEETINGS = 3;

// A word the learner has not told us they know and has never practiced. Its
// first task offers choices: nobody can write a word they have not met.
export function isFirstMeeting(input: Pick<TaskChoiceInput, "repetitions" | "recent" | "familiarity" | "status">): boolean {
  return clampRepetitions(input.repetitions) === 0 && input.recent.length === 0 && input.status === "learning" &&
    (input.familiarity === null || input.familiarity === "unknown");
}

const lastMissed = (input: Pick<TaskChoiceInput, "recent">) => input.recent[0]?.correct === false;

function isStuck(input: Pick<TaskChoiceInput, "recent">): boolean {
  const lastThree = input.recent.slice(0, 3);
  return lastThree.length === 3 && lastThree.every((item) => !item.correct || item.hintLevel > 0);
}

// The highest rung the word may be asked on now, whatever its stored rung.
// Every rule here can only make a task easier.
function highestRung(input: TaskChoiceInput): number {
  const meetings = clampRepetitions(input.repetitions);
  const limits = [TOP_RUNG];
  // The learner's own "too easy" or "already know" ends the slow start.
  if (input.familiarity === "unknown" && input.reaction !== "too_easy" && input.reaction !== "already_know") {
    if (meetings < RECOGNITION_MEETINGS) limits.push(RECOGNITION_RUNG);
    else if (meetings < RECOGNITION_MEETINGS + 2) limits.push(meetings);
  }
  // Back to recognizing after a miss, then one rung for each clean answer.
  if (input.familiarityFell) {
    const missAt = input.recent.findIndex((item) => !item.correct || item.hintLevel > 0 || item.almost);
    if (missAt >= 0) limits.push(RECOGNITION_RUNG + missAt);
  }
  // A miss makes the next task easier than the one that was missed.
  if (lastMissed(input) && input.lastTaskType) limits.push(Math.max(1, TASK_RUNG[input.lastTaskType] - 1));
  if (isStuck(input) || input.reaction === "too_hard") limits.push(CHOICE_RUNG);
  return Math.min(...limits);
}

// Whether the learner may be asked for an answer in their own words: not while
// anything keeps the word on easier tasks.
export function readyForOwnSentence(input: TaskChoiceInput): boolean {
  return !isFirstMeeting(input) && highestRung(input) === TOP_RUNG;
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

const OTHER_KIND: Record<PracticeTaskType, PracticeTaskType> = {
  meaning_recognition: "definition_match",
  definition_match: "meaning_recognition",
  cloze: "definition_match",
  collocation_fill: "cloze",
  meaning_to_word: "context_recall",
  context_recall: "example_completion",
  example_completion: "meaning_to_word",
  define_in_own_words: "use_in_sentence",
  use_in_sentence: "define_in_own_words",
};

// The same word does not get the same kind of task twice running. The other
// kind asks for the same skill or an easier one: recognizing never turns into a
// gap, and choosing never turns into writing. A transparent expression is
// practiced by using it, so it is recalled from a situation instead of explained.
export function differentFromLast<T extends Pick<TaskChoice, "taskType">>(
  task: T, last: PracticeTaskType | null, transparent: boolean,
): T {
  if (task.taskType !== last) return task;
  return { ...task, taskType: transparent && last === "use_in_sentence" ? "context_recall" : OTHER_KIND[last] };
}

export interface TaskChoice {
  taskType: PracticeTaskType;
  stuck: boolean;
}

const clampRepetitions = (value: number) => Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
const clampRung = (value: number) => Math.min(TOP_RUNG, Math.max(1, Math.round(Number.isFinite(value) ? value : 1)));

export function choosePracticeTask(input: TaskChoiceInput): TaskChoice {
  const stuck = isStuck(input);
  const rung = Math.min(wantedRung(input), highestRung(input));
  const variation = Math.abs(Math.trunc(input.variationIndex ?? 0));
  const choose = (taskType: PracticeTaskType): TaskChoice => ({ taskType, stuck });

  // Words a round shows for the first time do not all start with the same kind.
  if (isFirstMeeting(input)) return choose(variation % 2 === 0 ? "meaning_recognition" : "definition_match");
  const easierStart = clampRepetitions(input.repetitions) === 0 && variation % 2 === 1;
  // Transparent constructions are practised by using them, not by defining
  // them; polysemous ones by explaining one contextual sense.
  if (readyForOwnSentence(input) && !isLight(input)) {
    const startsUsing = input.familiarity === "know_not_using" ? CHOICE_RUNG : RECALL_RUNG;
    if (input.transparent && rung >= startsUsing) return choose("use_in_sentence");
    if (input.polysemous && rung >= RECALL_RUNG) return choose("define_in_own_words");
  }
  if (rung === 1) return choose("meaning_recognition");
  if (rung === 2) return choose("definition_match");
  if (rung === 3) return choose(!easierStart ? "cloze" : isLight(input) ? "meaning_recognition" : "definition_match");
  if (rung === 4) return choose("collocation_fill");
  return choose((["meaning_to_word", "context_recall", "example_completion"] as const)[variation % 3]);
}

// Words already in use only need a light check.
const isLight = (input: TaskChoiceInput) => input.status === "active" || input.familiarity === "actively_using";

// The rung the word has earned, moved by what the learner told us about it.
function wantedRung(input: TaskChoiceInput): number {
  const rung = clampRung(input.rung);
  if (isLight(input)) {
    const meetings = clampRepetitions(input.repetitions);
    return meetings === 0 || meetings % 2 === 1 ? CHOICE_RUNG : 1;
  }
  if (input.reaction === "already_know") return CHOICE_RUNG;
  if (input.reaction === "too_easy") return Math.max(rung, CHOICE_RUNG + 1);
  // A word the learner understands but does not use skips one rung: it needs
  // use, not recognition.
  if (input.familiarity === "know_not_using") return clampRung(rung + 1);
  return rung;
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

