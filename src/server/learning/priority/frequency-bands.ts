// Runtime lookup for the compact frequency table generated from the Google
// Books Ngram English 1-gram exports. The data file is large and generated;
// this module parses it once per process and answers band lookups.
//
// The table stores single words only, counted as raw untagged all-lower-case
// ASCII spellings. A phrase takes the rarest base-form component band;
// if any component is missing, the caller falls back to the provisional
// estimate in intake.ts.

import type { FrequencyBand } from "../../../shared/contracts";
import { FREQUENCY_TABLE_DATA } from "./frequency-bands-data";

const BANDS: readonly FrequencyBand[] = ["core", "common", "uncommon", "rare"];
const RANK: Record<FrequencyBand, number> = { core: 0, common: 1, uncommon: 2, rare: 3 };
// Irregular forms and table spellings that need an explicit base-form override.
const BASE_FORM_OVERRIDES: Readonly<Record<string, string>> = {
  am: "be", are: "be", been: "be", is: "be", was: "be", were: "be",
  did: "do", does: "do", done: "do",
  had: "have", has: "have",
  went: "go", gone: "go", got: "get", gotten: "get",
  made: "make", came: "come", saw: "see", seen: "see", said: "say",
  thought: "think", took: "take", taken: "take", gave: "give", given: "give",
  knew: "know", known: "know", found: "find", told: "tell", felt: "feel",
  left: "leave", brought: "bring", began: "begin", begun: "begin",
  kept: "keep", held: "hold", heard: "hear", met: "meet", ran: "run",
  wrote: "write", written: "write", spoke: "speak", spoken: "speak",
  broke: "break", broken: "break", chose: "choose", chosen: "choose",
  drove: "drive", driven: "drive", ate: "eat", eaten: "eat",
  fell: "fall", fallen: "fall", flew: "fly", flown: "fly",
  forgot: "forget", forgotten: "forget", grew: "grow", grown: "grow",
  lost: "lose", paid: "pay", sent: "send", sat: "sit", slept: "sleep",
  spent: "spend", stood: "stand", swam: "swim", swum: "swim",
  taught: "teach", threw: "throw", thrown: "throw", understood: "understand",
  wore: "wear", worn: "wear", won: "win", bought: "buy", caught: "catch",
  built: "build", fought: "fight", laid: "lay", lain: "lie", rode: "ride",
  ridden: "ride", rose: "rise", risen: "rise", showed: "show", shown: "show",
  shot: "shoot", shook: "shake", shaken: "shake", stole: "steal", stolen: "steal",
  swept: "sweep", swore: "swear", sworn: "swear", tore: "tear", torn: "tear",
  woke: "wake", woken: "wake", opened: "open", opening: "open", children: "child", men: "man", women: "woman",
  people: "person", teeth: "tooth", feet: "foot", mice: "mouse", geese: "goose",
  oxen: "ox", wives: "wife", dying: "die", lying: "lie", tying: "tie", vying: "vie",
  dies: "die", lies: "lie", ties: "tie", vies: "vie", died: "die", lied: "lie", tied: "tie", vied: "vie",
  looked: "look",
  better: "good", best: "good",
};

let parsed: Map<string, FrequencyBand> | undefined;

export function frequencyTable(): Map<string, FrequencyBand> {
  if (parsed) return parsed;
  const table = new Map<string, FrequencyBand>();
  for (const line of FREQUENCY_TABLE_DATA.split("\n")) {
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const band = BANDS[Number(line.slice(0, space))];
    if (!band) throw new Error("frequency table has an unknown band");
    for (const word of line.slice(space + 1).split(" ")) {
      if (word) table.set(word, band);
    }
  }
  parsed = table;
  return table;
}

// `normalizedText` is lower case with single spaces: normalizeWord in intake.ts.
// Returns undefined when the single word is absent or any phrase component is.
export function frequencyBandFromTable(normalizedText: string): FrequencyBand | undefined {
  if (!normalizedText) return undefined;
  const table = frequencyTable();
  if (!normalizedText.includes(" ")) return bandForTableWord(normalizedText, table);
  let rarest: FrequencyBand | undefined;
  for (const part of normalizedText.split(" ")) {
    const band = bandForTableWord(part, table);
    if (!band) return undefined;
    if (!rarest || RANK[band] > RANK[rarest]) rarest = band;
  }
  return rarest;
}

function bandForTableWord(word: string, table: Map<string, FrequencyBand>): FrequencyBand | undefined {
  return table.get(baseFormInTable(word, table));
}

function baseFormInTable(word: string, table: Map<string, FrequencyBand>): string {
  const override = BASE_FORM_OVERRIDES[word];
  if (override && table.has(override)) return override;

  for (const candidate of regularBaseFormCandidates(word)) {
    if (candidate !== word && table.has(candidate)) return candidate;
  }
  return word;
}

function regularBaseFormCandidates(word: string): string[] {
  const candidates: string[] = [];
  const add = (candidate: string) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };

  if (word.endsWith("ies")) {
    add(`${word.slice(0, -3)}y`);
    add(word.slice(0, -1));
  }
  if (word.endsWith("ied")) {
    add(word.slice(0, -1));
    add(`${word.slice(0, -3)}y`);
  }

  if (word.endsWith("ing")) {
    const stem = word.slice(0, -3);
    const doubledStem = /([b-df-hj-np-tv-z])\1$/.test(stem) && isConsonantVowelConsonant(stem.slice(0, -1));
    // Ordering: suffix-caused doubling ("running") tries the de-doubled
    // form first so a stray table token like "runn" never wins; a CVC stem
    // ("mak" in "making") tries silent-e first ("make"); otherwise the
    // full stem ("fill", "read") goes first.
    if (doubledStem && !/[lsz]$/.test(stem)) {
      add(stem.slice(0, -1));
      add(stem);
      add(`${stem}e`);
    } else if (!doubledStem && isConsonantVowelConsonant(stem)) {
      // Stems ending in a vowel + glide ("play", "show") or in "x"
      // ("fix", "mix") never take silent-e: the plain stem wins over a
      // stray table token ("playe", "fixe"). Otherwise silent-e
      // ("making" -> "make") keeps priority.
      if (/([aeiou][yw]|x)$/.test(stem)) {
        add(stem);
        add(`${stem}e`);
      } else {
        add(`${stem}e`);
        add(stem);
      }
    } else {
      add(stem);
      add(`${stem}e`);
    }
    if (/ck$/.test(stem)) add(stem.slice(0, -1));
  }

  if (word.endsWith("ed")) {
    const stem = word.slice(0, -2);
    // Strip a silent-e stem: "filled" -> "fille" -> "fill",
    // "looked" -> "looke" -> "look".
    const base = stem.endsWith("e") ? stem.slice(0, -1) : stem;
    // Porter Step 1b: a doubled tail from inflection ("stopp" in "stopped")
    // de-doubles to "stop", but doubled "ll"/"ss"/"zz" belong to the base
    // form itself ("fill", "call", "pass") and are kept.
    const doubled = /([b-df-hj-np-tv-z])\1$/.test(base) && isConsonantVowelConsonant(base.slice(0, -1));
    if (doubled) {
      // Suffix doubling resolves first: full stem for ll/ss/zz ("fill"),
      // de-doubled otherwise ("stop"); word-minus-d ("fille") comes later.
      if (/[lsz]$/.test(base)) add(base);
      else add(base.slice(0, -1));
      add(word.slice(0, -1));
    } else {
      // Regular "-ed": word-minus-d first ("compared" -> "compare",
      // "change" stays ahead of stray "chang"), except for endings that
      // never occur in real silent-e verbs: a vowel + glide ("played" ->
      // "play", not stray "playe") or a consonant cluster + "e" as in
      // "walke", "worke", "aske", "rocke", "mixe".
      if (/(?:[aeiou][yw]|lk|rk|nk|sk|ck|x)e$/.test(word.slice(0, -1))) {
        add(base);
        add(word.slice(0, -1));
      } else {
        add(word.slice(0, -1));
        add(base);
      }
    }
    if (/ck$/.test(base)) add(base.slice(0, -1));
    if (!doubled && stem.length >= 3) add(stem);
  }

  // "-s"/"-es": word-minus-s first ("cases" -> "case"), except after "ss"
  // where it can only be a stray token ("passes" -> "pass", not "passe").
  if (word.endsWith("es") && !word.endsWith("sses")) add(word.slice(0, -1));
  if (word.endsWith("es")) add(word.slice(0, -2));
  // A trailing "ss" is part of the base form ("pass", "class"): stripping
  // "-s" can only reach a stray token ("pas"), never a real base.
  if (word.endsWith("s") && !word.endsWith("ss")) add(word.slice(0, -1));

  return candidates;
}

function isConsonantVowelConsonant(word: string): boolean {
  return /[^aeiou][aeiou][b-df-hj-np-tv-z]$/.test(word);
}
