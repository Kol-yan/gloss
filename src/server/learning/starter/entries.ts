// The curated starter set: the first vocabulary a learner meets in practice.
//
// These entries are written for gloss, not taken from a published word list.
// See ARCHITECTURE.md, "Starter set and frequency bands", for the licence
// decision and for how a band is chosen for each entry.
//
// Every entry is either a single word ("text" has no space) or a short common
// expression ("text" has at least one space). The level is the CEFR level at
// which a learner is expected to understand the entry, not to produce it.

export const CEFR_LEVELS = ["A2", "B1", "B2", "C1"] as const;
export type CefrLevel = (typeof CEFR_LEVELS)[number];

export const FREQUENCY_BANDS = ["core", "common", "uncommon", "rare"] as const;
export type FrequencyBand = (typeof FREQUENCY_BANDS)[number];

// Light, stable topics used to order a session and to keep unrelated entries
// apart. They describe where the word is met, not a learner's interests.
export const STARTER_TAGS = [
  "work",
  "time",
  "people",
  "communication",
  "money",
  "travel",
  "study",
  "technology",
  "daily",
  "emotion",
] as const;
export type StarterTag = (typeof STARTER_TAGS)[number];

export interface StarterEntry {
  text: string;
  band: FrequencyBand;
  level: CefrLevel;
  definition: string;
  example: string;
  tags: StarterTag[];
  // Hint data, required for every entry (schema.ts checks it). Written for
  // gloss: the structure note and phrases never spell the entry out.
  // morphology: how the word or phrase is built.
  // collocations: three common phrases that contain the entry in base form.
  // pronunciation: American IPA between slashes, stress marks included.
  morphology: string;
  collocations: string[];
  pronunciation: string;
  // Only where the history is well established; otherwise absent.
  // Transparent: meaning is the sum of its parts (wait for, talk about).
  transparent?: boolean;
  // Optional contextual senses for polysemous entries; old cards without
  // senses keep working from definition alone.
  senses?: { id: string; gloss: string; example?: string }[];
  origin?: string;
  partOfSpeech?: string;
  // Other entries so close in meaning that they could be a second right answer.
  // A task built without a model never offers them next to this one.
  confusables?: string[];
  translation?: string;
}
