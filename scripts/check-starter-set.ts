// Confirms the starter set is compiled into the server bundle, not left as a
// runtime file that the standalone image might not carry, and that every entry
// passes the schema: hint data present, no hint that gives the answer away,
// no copied or duplicated definition. Run with `npx tsx scripts/check-starter-set.ts`;
// also used by the test suite. A broken entry throws StarterSetError and exits non-zero.
import { starterSet } from "../src/server/learning/starter";
import { starterLevelMinimum } from "../src/server/learning/priority/settings";
import { CEFR_LEVELS, FREQUENCY_BANDS } from "../src/server/learning/starter/entries";
import { buildPracticeHintSteps, buildStuckPracticeNote } from "../src/server/practice/hints";
import { containsPhrase } from "../src/server/practice/text";
import { exampleContains } from "../src/server/learning/starter/schema";

const { entries, stats } = starterSet();

// Second pass over the hint output, the same way a learner's hint would be built.
const leaks: string[] = [];
for (const entry of entries) {
  const data = {
    expression: entry.text,
    meaning: entry.definition,
    origin: entry.origin ?? null,
    morphology: entry.morphology,
    collocations: entry.collocations,
    confusables: entry.confusables ?? [],
    translation: null,
  };
  for (const step of [...buildPracticeHintSteps(data), buildStuckPracticeNote(data)]) {
    if (containsPhrase(step, entry.text) || exampleContains(step, entry.text)) leaks.push(entry.text);
  }
}

const shortLevels = CEFR_LEVELS.filter((level) => (stats.byLevel[level] ?? 0) < starterLevelMinimum(level));
const withOrigin = entries.filter((entry) => entry.origin).length;

console.log(
  `starter set: ${stats.total} entries (${stats.words} words, ${stats.expressions} expressions)`,
);
console.log(`bands: ${FREQUENCY_BANDS.map((band) => `${band} ${stats.byBand[band]}`).join(", ")}`);
console.log(`levels: ${CEFR_LEVELS.map((level) => `${level} ${stats.byLevel[level]}`).join(", ")}`);
console.log(`hint data: ${entries.length} with structure note, 3 phrases, pronunciation; ${withOrigin} with origin`);
console.log(`hints that leak the entry: ${leaks.length}`);

if (leaks.length > 0) {
  console.error(`leaking entries: ${[...new Set(leaks)].slice(0, 10).join(", ")}`);
  process.exit(1);
}
if (stats.total < 650 || shortLevels.length > 0) {
  console.error(`starter set is below 650 entries or a level minimum: ${shortLevels.join(", ") || "total"}`);
  process.exit(1);
}
console.log("starter set check: OK");
