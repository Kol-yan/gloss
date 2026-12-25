// Sample history for the dev-only gallery. Not real learner data.
import type { LearningWord, NextUpList } from "@/shared/contracts";

export const SAMPLE_HISTORY: LearningWord[] = [
  {
    expression: { id: "sample-bottleneck", text: "bottleneck", ipa: "/ˈbɑtəlˌnɛk/", meaning: "A stage that slows down the rest of a process.", familiarity: "new" },
    reason: "You saved this common word; it is new to your practice.",
    nextPracticeLabel: null,
    due: false,
    status: "learning",
    source: "saved",
    expressionId: "sample-bottleneck",
    activeProgress: { acceptedUses: 1, requiredUses: 2 },
    entries: [{ kind: "assisted_use", verdict: null, cue: null, hintUsed: false, transcriptEdited: false, dayLabel: "Today" }],
  },
  {
    expression: { id: "sample-workaround", text: "workaround", ipa: null, meaning: "A temporary way to deal with a problem.", familiarity: "known_unused" },
    reason: "You saved this common word; you marked it as familiar but not yet in use.",
    nextPracticeLabel: null,
    due: false,
    status: "ready",
    source: "saved",
    expressionId: "sample-workaround",
    activeProgress: { acceptedUses: 0, requiredUses: 2 },
    entries: [],
  },
  {
    expression: { id: "push-back", text: "push back", meaning: "To move something to a later time.", familiarity: "new" },
    reason: "You saved this common word; you are still learning it and it is due again.",
    nextPracticeLabel: "Today",
    due: true,
    status: "learning",
    source: "saved",
    expressionId: "push-back",
    activeProgress: { acceptedUses: 1, requiredUses: 2 },
    entries: [
      { kind: "spoken_attempt", verdict: "almost", cue: "hidden", hintUsed: true, transcriptEdited: true, dayLabel: "Today" },
      { kind: "written_attempt", verdict: "used_well", cue: "shown", hintUsed: false, transcriptEdited: false, dayLabel: "Yesterday" },
      { kind: "assisted_use", verdict: null, cue: null, hintUsed: false, transcriptEdited: false, dayLabel: "3 Nov" },
    ],
  },
  {
    expression: { id: "sample-deadline", text: "deadline", meaning: "The time by which something must be finished.", familiarity: "new" },
    reason: "This core word is in your practice set; you have used it yourself, so it is due for a refresher.",
    nextPracticeLabel: "Tomorrow",
    due: false,
    status: "active",
    source: "starter",
    expressionId: null,
    activeProgress: { acceptedUses: 2, requiredUses: 2 },
    entries: [],
  },
  {
    expression: { id: "look-into", text: "look into", meaning: "To check the facts about something.", familiarity: "known_unused" },
    reason: "You saved this common word; you marked it as familiar but not yet in use.",
    nextPracticeLabel: "In 4 days",
    due: false,
    status: "ready",
    source: "saved",
    expressionId: "look-into",
    activeProgress: { acceptedUses: 1, requiredUses: 2 },
    entries: [
      { kind: "written_attempt", verdict: "not_yet", cue: "shown", hintUsed: false, transcriptEdited: false, dayLabel: "2 days ago" },
      { kind: "assisted_use", verdict: null, cue: null, hintUsed: false, transcriptEdited: false, dayLabel: "30 Oct" },
    ],
  },
  {
    expression: { id: "in-the-loop", text: "keep someone in the loop", meaning: "To keep telling someone what is happening.", familiarity: "new" },
    reason: "You saved this common word; it is new to your practice.",
    nextPracticeLabel: null,
    due: false,
    status: "learning",
    source: "saved",
    expressionId: "in-the-loop",
    activeProgress: { acceptedUses: 0, requiredUses: 2 },
    entries: [{ kind: "assisted_use", verdict: null, cue: null, hintUsed: false, transcriptEdited: false, dayLabel: "Today" }],
  },
];

export const SAMPLE_NEXT_UP: NextUpList = {
  newLeft: 3,
  words: [
    { id: "n1", text: "reluctant", ipa: "/rɪˈlʌktənt/", label: "not_used_yet", meaning: "Not willing to do something.", reason: "You understand it. Time to use it.", activeProgress: { acceptedUses: 0, requiredUses: 2 } },
    { id: "n2", text: "meticulous", ipa: "/məˈtɪkjələs/", label: "your_writing", meaning: "Very careful about every detail.", reason: "Close to what you wrote this week.", activeProgress: { acceptedUses: 1, requiredUses: 2 } },
    { id: "n3", text: "bottleneck", ipa: "/ˈbɒtlnek/", label: "common", meaning: "A stage that slows down the rest of a process.", reason: "Very common, so it pays to know it.", activeProgress: { acceptedUses: 0, requiredUses: 2 } },
  ],
};
