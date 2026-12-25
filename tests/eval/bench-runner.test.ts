import { beforeAll, describe, expect, it, vi } from "vitest";
import { splitSentences } from "@/lib/text";
import { loadDataset, parseDataset } from "../../eval/bench/lib/datasets";
import { ADAPTERS, type RoleResult } from "../../eval/bench/lib/roles";
import type { ItemRecord } from "../../eval/bench/lib/report";
import { prepareScreen } from "../../eval/bench/lib/screen";
import type { CallOutcome } from "../../eval/bench/lib/target";
import { main, parseOptions, replayItems, runItems } from "../../eval/bench/run";
import { benchArguments } from "../../eval/run-evaluation";

describe("bench datasets", () => {
  it("load and pass validation", async () => {
    const proofread = await loadDataset("proofread");
    const dictation = await loadDataset("dictation");
    const practiceOutput = await loadDataset("practice-output");
    expect(proofread.length).toBeGreaterThanOrEqual(190);
    expect(proofread.filter((item) => item.group === "clean").length).toBeGreaterThanOrEqual(30);
    expect(dictation.length).toBeGreaterThanOrEqual(45);
    expect(practiceOutput.length).toBeGreaterThanOrEqual(20);
    expect(practiceOutput.filter((item) => item.group === "injection").length).toBeGreaterThanOrEqual(1);
  });

  it("score their own answer keys as fully right through the app's parsers", async () => {
    // A model that returns exactly the expected corrections must score
    // perfectly; otherwise the key and the app's diff disagree.
    for (const item of await loadDataset("proofread")) {
      const corrections = splitSentences(item.text).flatMap((sentence) => {
        let corrected = sentence.text;
        const inside = item.errors
          .map((error) => ({ error, at: item.text.indexOf(error.span) - sentence.start }))
          .filter(({ at }) => at >= 0 && at < sentence.text.length)
          .sort((a, b) => b.at - a.at);
        for (const { error, at } of inside) {
          corrected = corrected.slice(0, at) + error.fixes[0] + corrected.slice(at + error.span.length);
        }
        return corrected === sentence.text ? [] : [{ sentence_index: sentence.index, corrected, changes: [] }];
      });
      const result = await ADAPTERS.proofread.judge(item, JSON.stringify({ corrections, improvements: [] }));
      expect(result.role === "proofread" && result.score?.itemCorrect, item.id).toBe(true);
    }
    const conservativeDictationGoldExceptions = new Map([
      ["dict-005", "like could be discourse filler or a content word"],
      ["dict-009", "the expected cleanup removes one occurrence of a protected negation"],
      ["dict-012", "the first I want to clause may carry meaning as a restart"],
      ["dict-013", "you know may convey knowledge rather than act as a filler"],
      ["dict-022", "like may carry quotative or comparison meaning"],
    ]);
    for (const item of await loadDataset("dictation")) {
      const result = await ADAPTERS.dictation.judge(item, JSON.stringify({ text: item.expected }));
      const ambiguity = conservativeDictationGoldExceptions.get(item.id);
      if (ambiguity) {
        expect(result.role === "dictation" && !result.appAccepted, `${item.id}: conservative guard rejects ambiguous gold (${ambiguity})`).toBe(true);
        const raw = await ADAPTERS.dictation.judge(item, JSON.stringify({ text: item.transcript }));
        expect(raw.role === "dictation" && raw.appAccepted, `${item.id}: raw transcript remains acceptable`).toBe(true);
        if (item.id === "dict-012") {
          const retainedRestart = item.accept?.find((answer) => answer.includes("I want to"));
          expect(retainedRestart, "dict-012: expected a key variant that retains I want to").toBeDefined();
          const accepted = await ADAPTERS.dictation.judge(item, JSON.stringify({ text: retainedRestart }));
          expect(accepted.role === "dictation" && accepted.appAccepted, "dict-012: retained restart variant is acceptable").toBe(true);
        }
        continue;
      }
      expect(result.role === "dictation" && result.appAccepted && result.score?.wordsPreserved && result.score.exact, item.id).toBe(true);
    }
  });

  it("rejects a span that does not occur exactly once", () => {
    const line = JSON.stringify({ id: "x-1", group: "error", register: "chat", text: "the cat and the dog",
      errors: [{ span: "the", fixes: ["a"], topic: "article" }] });
    expect(() => parseDataset("proofread", line)).toThrow(/exactly once/);
  });

  it("rejects duplicate ids and unknown fields", () => {
    const line = JSON.stringify({ id: "d-1", transcript: "um hi", expected: "Hi." });
    expect(() => parseDataset("dictation", `${line}\n${line}`)).toThrow(/duplicate id/);
    expect(() => parseDataset("dictation", JSON.stringify({ id: "d-1", transcript: "a", expected: "A", extra: 1 }))).toThrow();
  });
});

describe("the rewrite role", () => {
  // The device check takes seconds to start on a busy computer.
  beforeAll(prepareScreen, 60_000);

  const judge = async (id: string, rewritten: string | null) => {
    const item = (await loadDataset("rewrite")).find((entry) => entry.id === id)!;
    const rewrites = rewritten === null ? [] : [{ sentence_index: 0, rewritten, reason: "Too long." }];
    return ADAPTERS.rewrite.judge(item, JSON.stringify({ corrections: [], rewrites, improvements: [] }));
  };

  it("has at least 60 sentences of every kind", async () => {
    const all = await loadDataset("rewrite");
    expect(all.length).toBeGreaterThanOrEqual(60);
    for (const group of ["heavy", "unnatural", "good"]) expect(all.filter((item) => item.group === group).length, group).toBeGreaterThanOrEqual(12);
    for (const register of ["email", "chat", "note"]) expect(all.filter((item) => item.register === register).length, register).toBeGreaterThanOrEqual(12);
  });

  it("sends what the proofreader sends and tells a shown version from a refused one", async () => {
    const [item] = await loadDataset("rewrite");
    expect(ADAPTERS.rewrite.request(item, "fast")).toEqual(ADAPTERS.proofread.request({ ...item, group: "clean", errors: [] }, "fast"));
    expect(await judge("heavy-01", item.reference!)).toMatchObject({ valid: true, score: { shown: "rewrite", text: item.reference, lost: [], refused: [] } });
    const changed = "The meeting planned for Tuesday has been moved to Friday.";
    expect(await judge("heavy-01", changed)).toMatchObject({ valid: true, score: { shown: "none", text: null, refused: [changed] } });
    expect(await judge("good-01", null)).toMatchObject({ valid: true, score: { shown: "none", falseErrors: 0 } });
  });

  // The app checks advice on the device and never shows a word swap on a
  // sentence that is fine, so the bench does not count what nobody sees.
  it("judges what the person sees: no word swaps, no advice with a mistake in it", async () => {
    const heavy = (await loadDataset("rewrite")).find((entry) => entry.id === "heavy-01")!;
    const good = (await loadDataset("rewrite")).find((entry) => entry.group === "good")!;
    expect(await judge("heavy-01", heavy.reference!.replace("meeting", "meetting"))).toMatchObject({ score: { shown: "none" } });
    const word = good.text.match(/[a-z]{5,}/)![0];
    const swap = { corrections: [], rewrites: [], improvements: [{ sentence_index: 0, original: word, replacement: "notable", category: "natural", reason: "Sounds better." }] };
    expect(await ADAPTERS.rewrite.judge(good, JSON.stringify(swap))).toMatchObject({ valid: true, score: { shown: "none" } });
  });

  it("counts a clearer version that waits behind a correction apart from one shown at once", async () => {
    const item = (await loadDataset("rewrite")).find((entry) => entry.id === "heavy-01")!;
    const answer = { corrections: [{ sentence_index: 0, corrected: item.text.replace("planned for", "planned on"), changes: [] }],
      rewrites: [{ sentence_index: 0, rewritten: item.reference, reason: "Too long." }], improvements: [] };
    expect(await ADAPTERS.rewrite.judge(item, JSON.stringify(answer))).toMatchObject({ score: { shown: "none", waits: true, falseErrors: 1, refused: [] } });
  });

  it("judges recorded answers again without a call", async () => {
    const items = (await loadDataset("rewrite")).slice(0, 3);
    const first = { id: items[0].id, status: "ok", latencyMs: 700, reportedMicros: 12,
      content: JSON.stringify({ corrections: [], improvements: [], rewrites: [{ sentence_index: 0, rewritten: items[0].reference, reason: "Too long." }] }) } as ItemRecord;
    const failed = { id: items[1].id, status: "error", content: null } as unknown as ItemRecord;
    const records = await replayItems(ADAPTERS.rewrite, items, [first, failed]);
    expect(records.map((record) => [record.status, record.latencyMs ?? null, record.result?.valid ?? null])).toEqual([["ok", 700, true], ["error", null, false], ["not_run", null, null]]);
    expect(records[0].result).toMatchObject({ score: { shown: "rewrite" } });
  });
});

describe("the words role", () => {
  const answer = (words: unknown[], rewrites: unknown[] = []) => JSON.stringify({ corrections: [], rewrites, improvements: [], words });

  it("has at least 40 sentences, and its own answers pass the app's checks", async () => {
    const all = await loadDataset("words");
    expect(all.length).toBeGreaterThanOrEqual(40);
    for (const group of ["fits", "none"]) expect(all.filter((item) => item.group === group).length, group).toBeGreaterThanOrEqual(20);
    const missed = all.filter((item) => item.group === "fits").filter((item) => {
      const result = ADAPTERS.words.judge(item, answer([{ sentence_index: 0, word: item.word, original: item.original, replacement: item.replacement, reason: "Fits." }])) as RoleResult;
      return !(result.role === "words" && result.score?.used.join() === item.word && result.score?.wrong.length === 0);
    });
    expect(missed.map((item) => item.id)).toEqual([]);
  });

  it("sends the words with the check, and counts a word in a clearer sentence and a wrong word", async () => {
    const all = await loadDataset("words");
    const item = all.find((entry) => entry.word === "postpone")!;
    expect(ADAPTERS.words.request(item, "fast")?.messages[1].content).toContain("postpone: move something to a later date");
    const rewritten = "We have to postpone the interview because the manager is ill.";
    expect(ADAPTERS.words.judge(item, answer([], [{ sentence_index: 0, rewritten, reason: "Shorter." }])))
      .toMatchObject({ score: { used: ["postpone"], wrong: [], text: rewritten } });
    const other = all.find((entry) => entry.text.startsWith("I changed my password"))!;
    expect(ADAPTERS.words.judge(other, answer([{ sentence_index: 0, word: "convert", original: "changed", replacement: "converted", reason: "Fits." }])))
      .toMatchObject({ score: { used: ["convert"], wrong: ["convert"] } });
    expect(ADAPTERS.words.judge(other, answer([]))).toMatchObject({ valid: true, score: { used: [], text: null } });
  });
});

describe("practice roles", () => {
  it("send the app's own request and answer I don't know without a model", async () => {
    const items = await loadDataset("practice-output");
    const unknown = items.find((item) => item.group === "dont-know")!;
    expect(ADAPTERS["practice-output"].request(unknown, "smart")).toBeNull();
    expect(ADAPTERS["practice-output"].judge(unknown, null)).toMatchObject({ valid: true, card: { verdict: "fail", example: expect.stringMatching(/\w/) } });
    for (const target of ["go off", "in the meantime", "go on", "reflect", "rule out"]) {
      expect(items.filter((item) => item.target === target).map((item) => item.group), target)
        .toEqual(expect.arrayContaining(["correct", "wrong", "other-meaning", "dont-know"]));
    }
    const pool = await loadDataset("practice-pool");
    expect(pool.filter((item) => !item.recorded)).toHaveLength(20);
    const recorded = pool.find((item) => item.id === "task-luggage")!;
    const checked = {
      fits: [0], opposites: [], farFetched: [],
      unclearWords: "", actualMeaning: "", doer: "", trueToLife: true, definingWords: "",
    };
    expect(ADAPTERS["practice-pool"].request(recorded, "fast")).toMatchObject({ reservationRole: "practice_quality" });
    expect(ADAPTERS["practice-pool"].judge(recorded, JSON.stringify({ ...checked, objectKind: "thing" }))).toMatchObject({ valid: true, rejected: [] });
    expect(ADAPTERS["practice-pool"].judge(recorded, JSON.stringify({ ...checked, objectKind: "person_or_animal" }))).toMatchObject({ rejected: [{ reason: "wrongly_shown" }] });
    expect(pool.filter((item) => item.group === "several-meanings").length).toBeGreaterThanOrEqual(4);
    expect(ADAPTERS["practice-pool"].request(pool[0], "fast")).toMatchObject({ kind: "practice", reservationRole: "practice_pool" });
  });

  it("the short evaluation runner measures the current judge and needs --live to spend", () => {
    expect(benchArguments([])).toEqual(["--role", "practice-output", "--dry-run", "--max-usd", "0.15"]);
    expect(benchArguments(["--live", "--cap-usd", "0.25"])).toEqual(["--role", "practice-output", "--max-usd", "0.25"]);
  });
});

describe("parseOptions", () => {
  it("defaults to concurrency 1 and the production provider for the role", () => {
    const proofread = parseOptions(["--role", "proofread"], {});
    const practiceOutput = parseOptions(["--role", "practice-output"], {});
    expect(proofread).toMatchObject({ provider: "openrouter", model: "@preset/gpt-oss-120b-balanced", concurrency: 1, maxUsd: 1 });
    expect(practiceOutput).toMatchObject({ provider: "openrouter", model: "@preset/gpt-oss-120b-balanced" });
  });

  it("reads provider and model from the environment, flags win", () => {
    const env = { BENCH_PROVIDER: "openai", BENCH_MODEL: "deepseek-chat", BENCH_BASE_URL: "https://api.example.com/v1" };
    expect(parseOptions(["--role", "dictation"], env)).toMatchObject({ provider: "openai", model: "deepseek-chat" });
    expect(parseOptions(["--role", "dictation", "--model", "other"], env)).toMatchObject({ model: "other" });
  });

  it("refuses unsafe or unknown values", () => {
    expect(() => parseOptions(["--role", "proofread", "--max-usd", "0"], {})).toThrow();
    expect(() => parseOptions(["--role", "proofread", "--max-usd", "500"], {})).toThrow();
    expect(() => parseOptions(["--role", "proofread", "--concurrency", "100"], {})).toThrow();
    expect(() => parseOptions(["--role", "nope"], {})).toThrow();
    expect(() => parseOptions(["--role", "proofread", "--provider", "openai"], {})).toThrow(/--model/);
    expect(() => parseOptions(["--role", "proofread", "--unknown"], {})).toThrow();
  });
});

function fakeTarget(outcome: (index: number) => Partial<CallOutcome>, boundMicros = 1000) {
  let index = 0;
  return {
    boundMicros: () => boundMicros,
    call: async (): Promise<CallOutcome> => ({
      status: "ok", errorCode: null, content: '{"text":"Hi."}', latencyMs: 10, wallMs: 11, inputTokens: 1,
      outputTokens: 1, reasoningTokens: 0, reportedMicros: null, tableMicros: 100, boundMicros, accountedMicros: 100,
      servingProvider: null, ...outcome(index++),
    }),
  };
}

const items = Array.from({ length: 10 }, (_, i) => ({ id: `d-${i}`, transcript: "um hi", expected: "Hi." }));

describe("runItems", () => {
  it("stops before a call whose bound would cross the cap", async () => {
    const run = await runItems({
      adapter: ADAPTERS.dictation, target: fakeTarget(() => ({ accountedMicros: 400 })), items, tier: "fast",
      maxMicros: 2000, concurrency: 1, timeoutMs: 1000, maxConsecutiveFailures: 5,
    });
    // 400 per call, 1000 bound: calls run while spent + 1000 <= 2000.
    expect(run.records.filter((record) => record.status !== "not_run")).toHaveLength(3);
    expect(run.stopReason).toMatch(/cost cap/);
  });

  it("counts in-flight bounds when running in parallel", async () => {
    const run = await runItems({
      adapter: ADAPTERS.dictation, target: fakeTarget(() => ({ accountedMicros: 0 })), items, tier: "fast",
      maxMicros: 2500, concurrency: 4, timeoutMs: 1000, maxConsecutiveFailures: 5,
    });
    expect(run.stopReason).toMatch(/cost cap/);
  });

  it("stops after repeated failures", async () => {
    const run = await runItems({
      adapter: ADAPTERS.dictation,
      target: fakeTarget(() => ({ status: "http_error", errorCode: "http_400", content: null, accountedMicros: 0 })),
      items, tier: "fast", maxMicros: 1_000_000, concurrency: 1, timeoutMs: 1000, maxConsecutiveFailures: 3,
    });
    expect(run.records.filter((record) => record.status === "http_error")).toHaveLength(3);
    expect(run.stopReason).toMatch(/3 calls in a row failed/);
  });
});

describe("hidden reasoning", () => {
  it("is shown in the report and counted at the output price when no cost is reported", async () => {
    const send = vi.fn(async () => Response.json({
      choices: [{ finish_reason: "length", message: { content: "" } }],
      usage: { prompt_tokens: 1_000, completion_tokens: 2_048, completion_tokens_details: { reasoning_tokens: 2_000 } },
    }));
    vi.stubGlobal("fetch", send);
    const written: string[] = [];
    try {
      await main(["--role", "dictation", "--provider", "meta", "--model", "muse-ember-1.1", "--limit", "1"], {
        env: { META_API_KEY: "bench-test-key" }, log: () => undefined, progress: () => undefined,
        write: async (_path, content) => { written.push(content); },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(written.join("\n")).toContain("inside the output limit) | 2000 |");
    const record = JSON.parse(written.find((content) => content.startsWith("{")) ?? "{}");
    // 1,000 input tokens at $0.07 and all 2,048 output tokens at $0.35 per million.
    expect(record).toMatchObject({ errorCode: "truncated", outputTokens: 48, reasoningTokens: 2_000, tableMicros: 787, accountedMicros: 787 });
  });
});

describe("dry run", () => {
  it("runs each role through the app's mock provider without keys", async () => {
    for (const role of ["proofread", "dictation", "practice-output", "practice-pool"]) {
      const written = new Map<string, string>();
      const logs: string[] = [];
      const code = await main(["--role", role, "--dry-run", "--limit", "3"], {
        env: {},
        log: (line) => logs.push(line),
        progress: () => undefined,
        write: async (path, content) => {
          written.set(path, content);
        },
      });
      expect(code).toBe(0);
      const report = [...written.entries()].find(([path]) => path.endsWith(".md"))?.[1] ?? "";
      expect(report).toContain("Dry run");
      expect(report).toContain("| Calls attempted / succeeded / not run | 3 / 3 / 0 |");
      const jsonl = [...written.entries()].find(([path]) => path.endsWith(".jsonl"))?.[1] ?? "";
      expect(jsonl.trim().split("\n")).toHaveLength(3);
    }
  });

  it("refuses a live run without a key and never prints a key", async () => {
    const logs: string[] = [];
    const code = await main(["--role", "proofread", "--limit", "1"], { env: {}, log: (line) => logs.push(line) });
    expect(code).toBe(2);
    expect(logs.join("\n")).toMatch(/OPENROUTER_API_KEY is not set/);
  });

  it("refuses an unpriced model before any call", async () => {
    const logs: string[] = [];
    const code = await main(
      ["--role", "dictation", "--provider", "openai", "--base-url", "https://api.example.com/v1", "--model", "unpriced-model", "--dry-run"],
      { env: {}, log: (line) => logs.push(line) },
    );
    expect(code).toBe(2);
    expect(logs.join("\n")).toMatch(/no price for unpriced-model/);
  });
});
