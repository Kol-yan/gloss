// Replay saved local answers through the same diff and filters as the app.
// Request export never starts a server or sends a request.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { normalizeText, splitSentences } from "../../src/lib/text";
import { buildChatRequest } from "../../src/server/models/chat-request";
import { DEFAULT_LOCAL_PROOFREAD_MODEL, localProofreadPayload } from "../../src/server/models/local-proofread-request";
import { localCorrection } from "../../src/server/proofread/local-correction";
import { resolveCorrections } from "../../src/server/proofread/edits";
import { buildProofreadMessages } from "../../src/server/proofread/prompt";
import { parseProofreadOutput, PROOFREAD_JSON_SCHEMA } from "../../src/server/proofread/schema";
import { PROOFREAD_ROLE } from "../../src/server/models/roles";
import { loadDataset, type ProofreadItem } from "./lib/datasets";
import { percentile, scoreProofread, totalProofread, type ProofreadScore } from "./lib/scorers";

type Row = {
  type: string;
  mode: "short" | "json";
  item_id: string;
  sentence_index: number | null;
  repeat: number;
  input: string;
  output: string;
  status: string;
  truncated_at_limit?: boolean;
  timing?: { client_wall_ms?: number };
};

async function readCalls(path: string): Promise<Row[]> {
  const content = await readFile(path, "utf8");
  return content.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Row)
    .filter((row) => row.type === "call" && row.repeat === 0);
}

function scoreItem(item: ProofreadItem, calls: Row[], filtered: boolean) {
  const input = normalizeText(item.text);
  const sentences = splitSentences(input);
  if (calls[0]?.mode === "json") {
    if (calls.length !== 1) return null;
    if (calls[0].truncated_at_limit || calls[0].status === "truncated") return scoreProofread(input, item.errors, []);
    if (calls[0].status !== "ok") return null;
    const parsed = parseProofreadOutput(calls[0].output);
    return parsed ? scoreProofread(input, item.errors, resolveCorrections(sentences, parsed.corrections)) : null;
  }
  if (calls.length !== sentences.length) return null;
  const corrections = [];
  for (const sentence of sentences) {
    const matches = calls.filter((row) => row.sentence_index === sentence.index);
    const row = matches[0];
    if (!row || matches.length !== 1 || row.input !== sentence.text || typeof row.output !== "string") return null;
    if (row.truncated_at_limit || row.status === "truncated") continue;
    if (row.status !== "ok") return null;
    const correction = filtered ? localCorrection(sentence.text, row.output)
      : { corrected: row.output, changes: [], sentence_index: sentence.index };
    if (correction) corrections.push({ ...correction, sentence_index: sentence.index });
  }
  return scoreProofread(input, item.errors, resolveCorrections(sentences, corrections));
}

async function main() {
  const { values } = parseArgs({ options: {
    replay: { type: "string" },
    reference: { type: "string" },
    requests: { type: "string" },
    model: { type: "string", default: DEFAULT_LOCAL_PROOFREAD_MODEL },
    count: { type: "string", default: "200" },
  } });
  const count = Number(values.count);
  if (![140, 200].includes(count) || Boolean(values.replay) === Boolean(values.requests)) {
    throw new Error("Use --count 140|200 and exactly one of --replay FILE or --requests short|json.");
  }
  if (count === 140 && !values.reference && !values.replay) {
    throw new Error("Supply --reference with the 140-text holdout answers when exporting holdout requests.");
  }
  const dataset = await loadDataset("proofread");
  const calls = values.replay ? await readCalls(values.replay) : [];
  const reference = values.reference ? await readCalls(values.reference) : calls;
  const ids = new Set(reference.map((row) => row.item_id));
  const selected = count === 140 ? dataset.filter((item) => ids.has(item.id)) : dataset;
  if (selected.length !== count) throw new Error(`Expected ${count} corpus items, matched ${selected.length}.`);

  if (values.requests) {
    if (values.requests !== "short" && values.requests !== "json") throw new Error("Unknown request mode.");
    for (const item of selected) {
      const sentences = splitSentences(normalizeText(item.text));
      if (values.requests === "short") {
        for (const sentence of sentences) console.log(JSON.stringify({
          type: "call", repeat: 0, mode: "short", item_id: item.id, sentence_index: sentence.index, input: sentence.text,
          payload: localProofreadPayload(values.model, sentence.text),
        }));
      } else {
        console.log(JSON.stringify({
          type: "call", repeat: 0, mode: "json", item_id: item.id, sentence_index: null, input: normalizeText(item.text),
          payload: buildChatRequest("local", {
            model: values.model, messages: buildProofreadMessages(sentences, "check"), jsonSchema: PROOFREAD_JSON_SCHEMA,
            maxTokens: PROOFREAD_ROLE.maxTokens, temperature: PROOFREAD_ROLE.temperature, reasoningEffort: PROOFREAD_ROLE.reasoningEffort,
          }),
        }));
      }
    }
    return;
  }

  const before: ProofreadScore[] = [];
  const filtered: ProofreadScore[] = [];
  const missing: string[] = [];
  const fewerFixes: string[] = [];
  const wallMs: number[] = [];
  for (const item of selected) {
    const itemCalls = calls.filter((row) => row.item_id === item.id);
    const original = scoreItem(item, itemCalls, false);
    const result = scoreItem(item, itemCalls, true);
    if (!result || !original) {
      missing.push(item.id);
      continue;
    }
    before.push(original);
    filtered.push(result);
    if (result.fixedNear < original.fixedNear) fewerFixes.push(item.id);
    for (const call of itemCalls) {
      const ms = call.timing?.client_wall_ms;
      if (typeof ms === "number" && ms >= 0) wallMs.push(ms);
    }
  }
  console.log(JSON.stringify({
    selected: count, scored: filtered.length, missing, fewerFixes,
    unfiltered: totalProofread(before), filtered: totalProofread(filtered),
    recordedLatencyMs: { calls: wallMs.length, median: percentile(wallMs, 0.5), p95: percentile(wallMs, 0.95) },
  }, null, 2));
  if (missing.length) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
