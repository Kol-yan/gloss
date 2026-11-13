// Runtime lookup for the compact frequency table generated from the Google
// Books Ngram English 1-gram exports. The data file is large and generated;
// this module parses it once per process and answers band lookups.
//
// The table stores single words only, counted as raw untagged all-lower-case
// ASCII spellings. A multi-word expression takes the rarest component band;
// if any component is missing, the caller falls back to the provisional
// estimate in intake.ts.

import type { FrequencyBand } from "../../../shared/contracts";
import { FREQUENCY_TABLE_DATA } from "./frequency-bands-data";

const BANDS: readonly FrequencyBand[] = ["core", "common", "uncommon", "rare"];
const RANK: Record<FrequencyBand, number> = { core: 0, common: 1, uncommon: 2, rare: 3 };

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
  if (!normalizedText.includes(" ")) return table.get(normalizedText);
  let rarest: FrequencyBand | undefined;
  for (const part of normalizedText.split(" ")) {
    const band = table.get(part);
    if (!band) return undefined;
    if (!rarest || RANK[band] > RANK[rarest]) rarest = band;
  }
  return rarest;
}
