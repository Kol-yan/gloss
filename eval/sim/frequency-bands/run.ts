import assert from "node:assert/strict";
import { frequencyBandFromTable, frequencyTable } from "@/server/learning/priority/frequency-bands";

const table = frequencyTable();
const required = ["this", "his", "need", "morning", "bring", "during", "nothing"];
const protectedRoots = new Set([
  ...required,
  "thing",
  "series",
  "spring",
  "gas",
  "news",
  "business",
  "species",
]);
const common = [...table]
  .filter(([word, ownBand]) => {
    // Keep the 300-row sample focused on base-like lexical entries. The
    // acceptance rows below separately cover inflections and false stems.
    if (!/^[a-z]{3,}$/.test(word)) return false;
    if (!protectedRoots.has(word) && /(?:s|ed|ing)$/.test(word)) return false;
    return ownBand === "core" || ownBand === "common";
  })
  .map(([word]) => word)
  .sort();
const before = {
  this: "uncommon",
  his: "uncommon",
  need: "uncommon",
  bring: "rare",
  during: "rare",
  nothing: "rare",
  morning: "uncommon",
  thing: "uncommon",
  series: "rare",
  spring: "rare",
  gas: "uncommon",
} as const;
const printedWords = [...new Set([...common.slice(0, 300), ...protectedRoots])].sort();

assert(printedWords.length >= 300, "frequency report must contain at least 300 common words");
for (const word of printedWords) {
  assert.equal(
    frequencyBandFromTable(word),
    table.get(word),
    `${word} must retain its own table label`,
  );
  assert(["core", "common"].includes(table.get(word) ?? ""), `${word} is not common in the source table`);
}
for (const word of required) {
  assert.equal(table.get(word), "core", `${word} must retain its own core row`);
  assert.equal(frequencyBandFromTable(word), "core", `${word} must use its own core row`);
}
assert.equal(frequencyBandFromTable("bring in"), "core");

console.log("Wave 23 real-guest acceptance labels before and current production lookup after");
console.log("| Word | Before | After |");
console.log("|---|---|---|");
for (const [word, priorBand] of Object.entries(before)) {
  console.log(`| ${word} | ${priorBand} | ${frequencyBandFromTable(word)} |`);
}
console.log(`| bring in | rare | ${frequencyBandFromTable("bring in")} |`);
console.log(`Frequency lookup output: ${printedWords.length} common words plus the phrase probe`);
console.log("| Word | Label |");
console.log("|---|---|");
for (const word of printedWords) {
  console.log(`| ${word} | ${frequencyBandFromTable(word)} |`);
}
console.log(`| bring in | phrase | ${frequencyBandFromTable("bring in")} |`);
console.log("Required own-row probes and bring in: PASS");
