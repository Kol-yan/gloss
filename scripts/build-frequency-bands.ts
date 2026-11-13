// Builds the compact word-to-frequency-band table from the Google Books Ngram
// Viewer English 1-gram exports (version 20200217, 13,424,928,417 bytes
// compressed, the sum of the export Content-Length headers).
//
// Bounded memory: parts are sorted by ngram, so the spellings of one word are
// adjacent. The reader keeps only the current word total and a capped
// candidate map (400k entries, pruned to 300k plus every curated starter
// component during the stream). It never holds the whole corpus in memory.
// Only raw untagged all-lower-case ASCII spellings are counted: POS-tagged
// forms (such as `the_NOUN`) are excluded because the untagged token already
// carries the word entry, and summing tagged forms on top would double count.
// Capitalised spellings and anything with digits or punctuation are ignored.
//
// The exports stay outside the repository. Each selected part is downloaded,
// hashed, processed and deleted unless --keep-exports is passed, so disk use
// peaks at one part (under 1 GB). Every download carries a deadline and a byte
// cap. The builder aborts on a wall-time limit and writes the generated table
// only after every part succeeds, so a failure leaves no partial repository
// artifact.
//
// Usage:
//   node --import tsx scripts/build-frequency-bands.ts --cache-dir /tmp/ngram-cache
//
// The output is deterministic for the same corpus version: no timestamps and
// every ordering is explicit. It prints the table hash, word count and bytes.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, gunzipSync } from "node:zlib";
import type { FrequencyBand } from "../src/shared/contracts";
import { STARTER_ENTRIES } from "../src/server/learning/starter/entries-data";

export const SOURCE_VERSION = "20200217";
export const SOURCE_PAGE = "https://storage.googleapis.com/books/ngrams/books/datasetsv3.html";
export const SOURCE_BASE = `https://storage.googleapis.com/books/ngrams/books/${SOURCE_VERSION}/eng/`;
export const PART_COUNT = 24;
// Version-specific shard selection: the 20200217 export shards the globally
// ordered ngram list into 24 equal parts, so every untagged all-lower-case
// ASCII spelling lives in parts 15..23. Part 15 is the observed boundary
// shard: it opens with upper-case spellings and then switches to lower case.
// Observed first tokens (Range 0-4095 probes): 14 Shenane_NOUN, 15
// Trichiulus_NOUN, 16 allotted.7_NUM, 17 debole_X, 18 ephedrins, 19
// individuals29, 20 offwomen_NOUN, 21 publishingChemicals, 22
// rewardprocessing_NOUN, 23 www.socialstudies. Parts 0..14 hold digits,
// punctuation and upper-case spellings and contribute no untagged lower-case
// tokens, so they are skipped; the preflight probe below re-asserts the 14/15
// boundary before every run. PART_COUNT stays 24 so file names keep resolving.
export const PART_START = 15;
export const PART_END = 23;
const BOUNDARY_PROBES: ReadonlyArray<readonly [number, string]> = [
  [14, "Shenane_NOUN"],
  [15, "Trichiulus_NOUN"],
  [23, "www.socialstudies"],
];
export const TABLE_VERSION = 1;
export const MAX_CANDIDATES = 400_000;
export const KEEP_CANDIDATES = 300_000;
export const MAX_PART_BYTES = 1_000_000_000;
export const MAX_PREFLIGHT_BYTES = 4_096;
export const MAX_PREFLIGHT_OUTPUT = 262_144;

const BANDS: readonly FrequencyBand[] = ["core", "common", "uncommon", "rare"];
const BAND_INDEX: Record<FrequencyBand, number> = { core: 0, common: 1, uncommon: 2, rare: 3 };

export interface BandCutoffs {
  coreMin: number;
  commonMin: number;
  uncommonMin: number;
}

export interface StarterSample {
  text: string;
  band: FrequencyBand;
  count: number;
}

export interface SourcePart {
  url: string;
  bytes: number;
  sha256: string;
}

export function partFileName(index: number): string {
  return `1-${String(index).padStart(5, "0")}-of-00024.gz`;
}

// NGRAM_EXPORT_BASE overrides the export host for local fixture runs (used
// by the CLI fixture test with a loopback server); production builds always
// use the default public host above.
export function sourceBase(): string {
  const override = process.env.NGRAM_EXPORT_BASE;
  if (!override) return SOURCE_BASE;
  const url = new URL(override);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("NGRAM_EXPORT_BASE is limited to loopback fixtures");
  }
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

export function partUrl(index: number): string {
  return `${sourceBase()}${partFileName(index)}`;
}

// Only raw untagged all-lower-case ASCII spellings are counted. POS-tagged
// forms (such as `the_NOUN`) are excluded: the untagged token already carries
// the word entry, and summing tagged forms on top would risk double counting.
// Capitalised spellings and anything with digits or punctuation are ignored.
export function normalizedToken(raw: string): string | null {
  return /^[a-z]+$/.test(raw) ? raw : null;
}

export function sumMatchCounts(fields: readonly string[]): number {
  let total = 0;
  for (const field of fields) {
    const first = field.indexOf(",");
    if (first < 0) continue;
    const second = field.indexOf(",", first + 1);
    if (second < 0) continue;
    const count = Number(field.slice(first + 1, second));
    if (Number.isFinite(count)) total += count;
  }
  return total;
}

export function parseLine(line: string): { word: string; count: number } | null {
  const tab = line.indexOf("\t");
  if (tab <= 0) return null;
  const word = normalizedToken(line.slice(0, tab));
  if (!word) return null;
  return { word, count: sumMatchCounts(line.slice(tab + 1).split("\t")) };
}

export function bandForCount(count: number, cutoffs: BandCutoffs): FrequencyBand {
  if (count >= cutoffs.coreMin) return "core";
  if (count >= cutoffs.commonMin) return "common";
  if (count >= cutoffs.uncommonMin) return "uncommon";
  return "rare";
}

export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// A starter expression takes the frequency of its rarest component word. When
// a component is missing from the corpus table the expression is left to the
// provisional estimate instead.
export function starterSample(
  text: string,
  band: FrequencyBand,
  counts: ReadonlyMap<string, number>,
): StarterSample | null {
  const parts = normalizeText(text).split(" ").filter(Boolean);
  if (!parts.length) return null;
  let count = Number.POSITIVE_INFINITY;
  for (const part of parts) {
    const value = counts.get(part);
    if (value === undefined) return null;
    count = Math.min(count, value);
  }
  return { text: normalizeText(text), band, count: Number.isFinite(count) ? count : 0 };
}

// Picks the three frequency boundaries that agree best with the curated
// starter bands. Labels are ordinal (core down to rare), so an optimal
// partition of counts sorted high to low is a small dynamic program. Cuts are
// only allowed where the count actually changes, which keeps assignment by a
// single threshold consistent.
export function chooseCutoffs(samples: readonly StarterSample[]): BandCutoffs {
  if (!samples.length) {
    return {
      coreMin: Number.POSITIVE_INFINITY,
      commonMin: Number.POSITIVE_INFINITY,
      uncommonMin: Number.POSITIVE_INFINITY,
    };
  }
  const sorted = [...samples].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
  const n = sorted.length;
  if (n < BANDS.length) {
    throw new Error(`need at least ${BANDS.length} starter samples to place ${BANDS.length} bands`);
  }
  const prefix = BANDS.map(() => new Array<number>(n + 1).fill(0));
  for (let band = 0; band < BANDS.length; band += 1) {
    for (let i = 0; i < n; i += 1) {
      prefix[band][i + 1] = prefix[band][i] + (BAND_INDEX[sorted[i].band] === band ? 1 : 0);
    }
  }
  const NEGATIVE = Number.NEGATIVE_INFINITY;
  let previous = new Array<number>(n + 1).fill(NEGATIVE);
  previous[0] = 0;
  const choices: number[][] = [];
  for (let band = 0; band < BANDS.length; band += 1) {
    const next = new Array<number>(n + 1).fill(NEGATIVE);
    const choice = new Array<number>(n + 1).fill(-1);
    for (let end = 1; end <= n; end += 1) {
      for (let start = 0; start < end; start += 1) {
        if (previous[start] === NEGATIVE) continue;
        if (start > 0 && sorted[start - 1].count === sorted[start].count) continue;
        const score = previous[start] + prefix[band][end] - prefix[band][start];
        if (score > next[end]) {
          next[end] = score;
          choice[end] = start;
        }
      }
    }
    choices.push(choice);
    previous = next;
  }
  const starts = new Array<number>(BANDS.length).fill(0);
  let end = n;
  for (let band = BANDS.length - 1; band >= 0; band -= 1) {
    starts[band] = choices[band][end];
    end = starts[band];
  }
  return {
    coreMin: sorted[starts[1] - 1].count,
    commonMin: sorted[starts[2] - 1].count,
    uncommonMin: sorted[starts[3] - 1].count,
  };
}

export interface SerializedTable {
  data: string;
  wordCount: number;
  bytes: number;
  byBand: Record<FrequencyBand, number>;
  sha256: string;
}

export function serializeTable(
  words: ReadonlyMap<string, number>,
  cutoffs: BandCutoffs,
): SerializedTable {
  const groups: Record<FrequencyBand, string[]> = { core: [], common: [], uncommon: [], rare: [] };
  for (const [word, count] of words) groups[bandForCount(count, cutoffs)].push(word);
  for (const band of BANDS) groups[band].sort();
  const data = BANDS.map((band, index) => `${index} ${groups[band].join(" ")}`).join("\n") + "\n";
  const bytes = Buffer.byteLength(data, "utf8");
  return {
    data,
    wordCount: groups.core.length + groups.common.length + groups.uncommon.length + groups.rare.length,
    bytes,
    byBand: {
      core: groups.core.length,
      common: groups.common.length,
      uncommon: groups.uncommon.length,
      rare: groups.rare.length,
    },
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

// Selects the most frequent words that fit the size budget, then makes room
// for every component of the curated starter set so agreement can be measured
// against the whole set.
export function selectWords(
  counts: ReadonlyMap<string, number>,
  required: ReadonlySet<string>,
  maxBytes: number,
  cutoffs: BandCutoffs,
): Map<string, number> {
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const requiredCost = [...required].reduce((total, word) => total + word.length + 1, 0);
  const budget = Math.max(0, maxBytes - requiredCost);
  const selected = new Map<string, number>();
  let used = 0;
  for (const [word, count] of sorted) {
    if (required.has(word)) continue;
    const cost = word.length + 1;
    if (used + cost > budget) break;
    selected.set(word, count);
    used += cost;
  }
  for (const word of required) {
    const count = counts.get(word);
    if (count !== undefined) selected.set(word, count);
  }
  let table = serializeTable(selected, cutoffs);
  let index = 0;
  while (table.bytes > maxBytes && index < sorted.length) {
    const word = sorted[sorted.length - 1 - index][0];
    if (!required.has(word) && selected.delete(word)) table = serializeTable(selected, cutoffs);
    index += 1;
  }
  return selected;
}

export function requiredStarterWords(): Set<string> {
  const words = new Set<string>();
  for (const entry of STARTER_ENTRIES) {
    for (const part of normalizeText(entry.text).split(" ")) {
      if (/^[a-z]+$/.test(part)) words.add(part);
    }
  }
  return words;
}

export interface AgreementRow {
  text: string;
  curated: FrequencyBand;
  table: FrequencyBand;
  count: number;
}

export function agreement(
  samples: readonly StarterSample[],
  cutoffs: BandCutoffs,
): { matched: number; total: number; mismatches: AgreementRow[] } {
  const rows = samples.map((sample) => ({
    text: sample.text,
    curated: sample.band,
    table: bandForCount(sample.count, cutoffs),
    count: sample.count,
  }));
  const mismatches = rows.filter((row) => row.table !== row.curated);
  return { matched: rows.length - mismatches.length, total: rows.length, mismatches };
}

// Keeps only counts that can still reach the final table. Candidate counts are
// absolute corpus totals and each lower-case word is final once its part is
// read, so a dropped word can never overtake the kept top set later.
export function pruneCandidates(
  counts: Map<string, number>,
  required: ReadonlySet<string>,
): void {
  if (counts.size <= MAX_CANDIDATES) return;
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = new Map<string, number>();
  for (const [word, count] of sorted) {
    if (kept.size >= KEEP_CANDIDATES && !required.has(word)) continue;
    kept.set(word, count);
  }
  counts.clear();
  for (const [word, count] of kept) counts.set(word, count);
}

export function checkPreflightStatus(index: number, status: number): void {
  if (status !== 206) {
    throw new Error(`part ${index} preflight probe failed: HTTP ${status} (range required)`);
  }
}

// Parses the first export line from a bounded Range prefix. A deliberate
// Range cut always truncates the gzip stream before its trailer, so this uses
// a sync flush and then requires one complete record: a prefix that ends
// mid-record is rejected instead of parsed. A 200 response to a Range request
// means the range was ignored, so the caller requires 206 and never gunzips
// an unbounded body here.
export function firstLineFromPrefix(prefix: Buffer): string {
  if (prefix.length > MAX_PREFLIGHT_BYTES) throw new Error("preflight prefix exceeds the cap");
  const out = gunzipSync(prefix, {
    finishFlush: constants.Z_SYNC_FLUSH,
    maxOutputLength: MAX_PREFLIGHT_OUTPUT,
  });
  const text = out.toString("utf8");
  const end = text.indexOf("\n");
  if (end < 0) throw new Error("preflight prefix holds no complete record");
  return text.slice(0, end);
}

async function firstExportLine(index: number, deadline: number): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("wall-time limit reached before the preflight probe");
  const response = await fetch(partUrl(index), {
    headers: { Range: `bytes=0-${MAX_PREFLIGHT_BYTES - 1}` },
    signal: AbortSignal.timeout(remaining),
  });
  try {
    checkPreflightStatus(index, response.status);
    if (!response.body) throw new Error(`part ${index} preflight probe failed: empty body`);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > MAX_PREFLIGHT_BYTES) throw new Error("preflight prefix exceeds the cap");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    return firstLineFromPrefix(Buffer.concat(chunks));
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

// Re-asserts the version-specific shard selection with three cheap Range
// probes before any byte is downloaded in full.
async function preflightProbe(deadline: number): Promise<void> {
  for (const [index, expected] of BOUNDARY_PROBES) {
    const first = await firstExportLine(index, deadline);
    if (!first.startsWith(expected)) {
      throw new Error(`shard order changed: part ${index} starts with ${JSON.stringify(first.slice(0, 40))}`);
    }
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  const reader = createReadStream(path);
  for await (const chunk of reader) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function downloadPart(index: number, path: string, deadline: number): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("wall-time limit reached before download");
  const response = await fetch(partUrl(index), { signal: AbortSignal.timeout(remaining) });
  if (!response.ok || !response.body) throw new Error(`part ${index} failed: HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_PART_BYTES) throw new Error(`part ${index} exceeds the download cap`);
  let received = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_PART_BYTES) {
        callback(new Error(`part ${index} exceeds the download cap`));
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream),
    limit,
    createWriteStream(path),
    { signal: AbortSignal.timeout(remaining) },
  );
}

interface StreamContext {
  counts: Map<string, number>;
  required: ReadonlySet<string>;
  deadline: number;
  current: string | null;
  currentCount: number;
  lines: number;
}

function flush(context: StreamContext): void {
  if (context.current === null) return;
  context.counts.set(context.current, (context.counts.get(context.current) ?? 0) + context.currentCount);
  context.current = null;
  context.currentCount = 0;
  if (context.counts.size > MAX_CANDIDATES) pruneCandidates(context.counts, context.required);
}

async function consumePart(path: string, context: StreamContext): Promise<void> {
  const gunzip = createGunzip();
  const input = createReadStream(path).pipe(gunzip);
  const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  let rawLines = 0;
  try {
    for await (const line of reader) {
      rawLines += 1;
      if ((rawLines & 0xfffff) === 0 && Date.now() > context.deadline) {
        throw new Error("wall-time limit reached");
      }
      const parsed = parseLine(line);
      if (!parsed) continue;
      if (parsed.word !== context.current) {
        flush(context);
        context.current = parsed.word;
      }
      context.currentCount += parsed.count;
      context.lines += 1;
    }
    flush(context);
  } finally {
    reader.close();
    input.destroy();
    gunzip.destroy();
  }
}

export interface BuildResult {
  table: SerializedTable;
  cutoffs: BandCutoffs;
  agreement: ReturnType<typeof agreement>;
  samples: StarterSample[];
  wordTotals: number;
}

export function buildResult(counts: ReadonlyMap<string, number>, maxBytes: number): BuildResult {
  const samples: StarterSample[] = [];
  for (const entry of STARTER_ENTRIES) {
    const sample = starterSample(entry.text, entry.band, counts);
    if (sample) samples.push(sample);
  }
  if (!samples.length) throw new Error("no starter entries matched the corpus");
  const cutoffs = chooseCutoffs(samples);
  const selected = selectWords(counts, requiredStarterWords(), maxBytes, cutoffs);
  const table = serializeTable(selected, cutoffs);
  return { table, cutoffs, agreement: agreement(samples, cutoffs), samples, wordTotals: counts.size };
}

function renderModule(result: BuildResult, parts: readonly SourcePart[]): string {
  const { table, cutoffs } = result;
  return `// Generated by scripts/build-frequency-bands.ts. Do not edit by hand.
//
// Source: Google Books Ngram Viewer English 1-grams, version ${SOURCE_VERSION}.
// ${SOURCE_PAGE}
// Licence: Creative Commons Attribution 3.0 Unported (CC BY 3.0).
// https://creativecommons.org/licenses/by/3.0/
//
// Method: every all-lower-case untagged ASCII spelling is summed across all
// years in the export; tagged, capitalised and non-letter forms are ignored.
// Multi-word entries use the rarest component band; words missing
// from the table fall back to the provisional estimate in intake.ts. Band
// order: 0 core, 1 common, 2 uncommon, 3 rare.
//
// Processes export parts 15..23 of 24, including the lower-case boundary; the table
// metadata lists exactly those parts. Reproduce with the exports kept outside
// the repository:
//   node --import tsx scripts/build-frequency-bands.ts --cache-dir /tmp/ngram-cache
// Table bytes: ${table.bytes}; words: ${table.wordCount}; thresholds (minimum count): ${cutoffs.coreMin}/${cutoffs.commonMin}/${cutoffs.uncommonMin}.

export const FREQUENCY_TABLE_VERSION = "${SOURCE_VERSION}";
export const FREQUENCY_TABLE_FORMAT = ${TABLE_VERSION};
export const FREQUENCY_TABLE_SOURCE = ${JSON.stringify(SOURCE_PAGE)};
export const FREQUENCY_TABLE_LICENSE = "CC BY 3.0 Unported";
export const FREQUENCY_TABLE_WORD_COUNT = ${table.wordCount};
export const FREQUENCY_TABLE_BYTES = ${table.bytes};
export const FREQUENCY_TABLE_SHA256 = ${JSON.stringify(table.sha256)};
export const FREQUENCY_TABLE_BAND_COUNTS = ${JSON.stringify(table.byBand)};
export const FREQUENCY_TABLE_SOURCE_PARTS = ${JSON.stringify(parts)} as const;
export const FREQUENCY_TABLE_DATA = \`${table.data}\`;
`;
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const started = Date.now();
  const args = process.argv.slice(2);
  const cacheDir = option(args, "--cache-dir") ?? "/tmp/ngram-cache";
  const out = option(args, "--out") ?? "src/server/learning/priority/frequency-bands-data.ts";
  const maxBytes = Number(option(args, "--max-bytes") ?? 1_500_000);
  const maxMinutes = Number(option(args, "--max-minutes") ?? 30);
  const keepExports = args.includes("--keep-exports");
  if (!Number.isFinite(maxBytes) || maxBytes < 1000) throw new Error("--max-bytes must be a positive number");
  if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) throw new Error("--max-minutes must be positive");
  await mkdir(cacheDir, { recursive: true });
  const required = requiredStarterWords();
  const context: StreamContext = {
    counts: new Map(),
    required,
    deadline: started + maxMinutes * 60_000,
    current: null,
    currentCount: 0,
    lines: 0,
  };
  if (!args.includes("--skip-preflight")) await preflightProbe(context.deadline);
  const parts: SourcePart[] = [];
  for (let index = PART_START; index <= PART_END; index += 1) {
    if (Date.now() > context.deadline) throw new Error("wall-time limit reached before a part");
    const path = join(cacheDir, partFileName(index));
    const before = Date.now();
    const downloaded = !existsSync(path);
    let completed = false;
    try {
      if (downloaded) await downloadPart(index, path, context.deadline);
      const stats = await stat(path);
      parts.push({ url: partUrl(index), bytes: stats.size, sha256: await sha256File(path) });
      await consumePart(path, context);
      pruneCandidates(context.counts, required);
      completed = true;
    } finally {
      if (!completed || !keepExports) await unlink(path).catch(() => undefined);
    }
    process.stderr.write(
      `part ${index + 1}/${PART_COUNT} (selected ${PART_START + 1}-${PART_END + 1}): ${context.lines} counted lines, ${context.counts.size} candidates, ${((Date.now() - before) / 1000).toFixed(1)}s\n`,
    );
  }
  const result = buildResult(context.counts, maxBytes);
  await writeFile(out, renderModule(result, parts), "utf8");
  const { table, agreement: report, samples, cutoffs } = result;
  process.stdout.write(
    [
      `table: ${table.wordCount} words, ${table.bytes} bytes, sha256 ${table.sha256}`,
      `bands: ${JSON.stringify(table.byBand)}`,
      `thresholds: core>=${cutoffs.coreMin} common>=${cutoffs.commonMin} uncommon>=${cutoffs.uncommonMin}`,
      `starter agreement: ${report.matched}/${report.total}; mismatches: ${report.mismatches.length}`,
      `starter entries covered by the table: ${samples.length}/${STARTER_ENTRIES.length}`,
      `candidate words kept: ${context.counts.size}`,
      `elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`,
      `wrote ${out}`,
    ].join("\n") + "\n",
  );
}

const invoked = Boolean(process.argv[1]?.endsWith("build-frequency-bands.ts"));
if (invoked) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
