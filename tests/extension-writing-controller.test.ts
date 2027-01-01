import { describe, expect, it } from "vitest";
import {
  LOCAL_CHECK_EVENT,
  LOCAL_CHECK_LIMIT_MS,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";
import type { Suggestion } from "../src/shared/contracts";
import { CHECK_PAUSE_MS, UNFINISHED_PAUSE_MS } from "../src/shared/writing/check-pipeline";
import sample from "./fixtures/sentence-proofread-response.json";
import { Deferred, FakeElement, harness, type Message } from "./helpers/writing-controller-harness";

/* eslint-disable @typescript-eslint/no-explicit-any */

describe("active writing controller", () => {
  it("checks a sentence once this browser's own limit per minute has room again", async () => {
    let busy = true;
    const h = harness({
      handler: (message) => message.type !== "check" || message.cacheOnly ? undefined
        : busy ? { ok: false, error: "busy" } : {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "text-hash", contextToken: "context-token", suggestions: [],
        },
    });
    const field = h.field("");
    await h.flush();
    h.change(field, "She go to school.");
    // The limit frees a place only after up to a minute.
    await h.advance(40_000);
    const paid = () => h.messages.filter((message) => message.type === "check" && !message.cacheOnly).length;
    const refused = paid();
    busy = false;
    await h.advance(3_000);
    expect(paid()).toBe(refused + 1);
    await h.advance(20_000);
    expect(paid()).toBe(refused + 1);
  });

  const pausedFor = (h: () => number, length: number) => ({
    ok: false, error: "rate_limited", retryAt: h() + length, task: "writing", fallbackConfigured: false,
  });

  it("resumes by itself after a long pause, however often it asked meanwhile", async () => {
    const start = 1_800_000_000_000;
    let paused = true;
    const h = harness({ handler: (message) => message.type !== "check" || message.cacheOnly ? undefined
      : paused ? { ...pausedFor(() => start, 600_000) } : {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
        textHash: "text-hash", contextToken: "context-token", suggestions: [],
      } });
    const paid = () => h.messages.filter((message) => message.type === "check" && !message.cacheOnly).length;
    const field = h.field("");
    await h.flush();
    h.change(field, "She go to school.");
    await h.advance(300_000);
    const during = paid();
    expect(during).toBeGreaterThan(3);
    paused = false;
    await h.advance(65_000);
    expect(paid()).toBe(during + 1);
  });

  it("stops after three pauses in a row and says that the check did not finish", async () => {
    const h = harness({ handler: (message) => message.type !== "check" || message.cacheOnly ? undefined
      : pausedFor(() => clock, 5_000) });
    let clock = 1_800_000_000_000;
    const paid = () => h.messages.filter((message) => message.type === "check" && !message.cacheOnly).length;
    const field = h.field("");
    await h.flush();
    h.change(field, "She go to school.");
    for (let second = 0; second < 60; second += 1) {
      clock += 1_000;
      await h.advance(1_000);
    }
    expect(paid()).toBe(3);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.problem).toBe(true);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Try again");
    h.panel.handlers.onStatusAction();
    await h.advance(1_000);
    expect(paid()).toBe(4);
  });

  it("records typed forms for saved, starter and Word check entries with the panel closed", async () => {
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      todayWords: [{ id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: false }],
      ownWords: [
        { id: "saved-id", text: "bottleneck" },
        { id: "starter-id", text: "take off" },
        { id: "word-check-id", text: "leave" },
      ],
    });
    const input = h.field("");
    await h.flush();
    const text = "Bottlenecks took off; leaves soon.";
    h.change(input, text);
    await h.flush();
    const report = h.messages.find((message) => message.type === "own-use");
    expect(h.panel.open).toBe(false);
    expect(report).toMatchObject({ wordIds: ["saved-id", "starter-id", "word-check-id"] });
    expect(report).not.toHaveProperty("text");
    expect(JSON.stringify(report)).not.toContain(text);
    // No floating once-per-day pill may appear: today's words live in the
    // panel's My words section only, while own-use reporting stays intact.
    expect(h.reminders).toHaveLength(0);

    await h.advance(16);
    expect(h.ownUseMarks.at(-1)).toEqual(expect.arrayContaining([expect.objectContaining({ today: true })]));
    expect(input.value).toBe(text);
    expect(input.selectionStart).toBe(text.length);
    await h.advance(2000);
    await h.advance(16);
    expect(h.ownUseMarks.at(-1)).toEqual([]);
    expect(input.value).toBe(text);
    expect(input.selectionStart).toBe(text.length);
  });

  it("keeps today's words and their used-today status in the panel model while showing no overlay", async () => {
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      todayWords: [
        { id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: false },
        { id: "starter-id", text: "take off", reason: "A starter word.", usedToday: false },
      ],
      ownWords: [
        { id: "saved-id", text: "bottleneck" },
        { id: "starter-id", text: "take off" },
      ],
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Bottlenecks everywhere.");
    await h.flush();
    const report = h.messages.find((message) => message.type === "own-use");
    expect(report).toMatchObject({ wordIds: ["saved-id"] });
    expect(h.reminders).toHaveLength(0);
    expect(h.todayTips).toHaveLength(0);
    // Let the own-use answer land and the panel model re-render with it.
    await h.advance(16);
    await h.flush();
    // The My words data the panel renders is intact, with the fresh status.
    expect(h.panel.model?.todayStatus).toBe("ready");
    expect(h.panel.model?.todayWords).toEqual([
      { id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: true },
      { id: "starter-id", text: "take off", reason: "A starter word.", usedToday: false },
    ]);
  });

  it("never tracks a single-line input shorter than the 38px minimum", async () => {
    const h = harness();
    const input = h.field("A short single-line field.", 28);
    await h.flush();
    h.change(input, "A short single-line field changed.");
    await h.advance(2000);

    expect(h.panel.field).toBeNull();
    expect(h.panel.model).toBeNull();
    expect(h.messages).toEqual([]);
    expect(h.resizeObservers.every((observer) => observer.targets.size === 0)).toBe(true);
  });

  it("checks a multi-line field that is one line high now, but not a sliver of one", async () => {
    for (const fieldKind of ["textarea", "editable"] as const) {
      const h = harness({ fieldKind });
      const input = h.field("", 32);
      await h.flush();
      expect(h.panel.field).toBe(input);
      h.change(input, "She go to school yesterday.");
      await h.advance(300);
      expect(h.messages.some((message) => message.type === "local-check")).toBe(true);

      // Editors keep an invisible one for the keyboard.
      const hidden = harness({ fieldKind });
      hidden.field("She go to school yesterday.", 13);
      await hidden.advance(2000);
      expect(hidden.panel.field).toBeNull();
      expect(hidden.messages).toEqual([]);
    }
  });

  it("checks a field at once when typing made it tall enough", async () => {
    for (const fieldKind of ["input", "textarea"] as const) {
      const h = harness({ fieldKind });
      const input = h.field("", 12);
      await h.advance(500);
      expect(h.panel.field).toBeNull();
      input.height = 60;
      h.change(input, "She go to school yesterday.");
      await h.advance(300);
      expect(h.panel.field).toBe(input);
      expect(h.messages.filter((message) => message.type === "local-check").map((message) => message.text))
        .toEqual(["She go to school yesterday."]);
      expect(h.messages.some((message) => message.type === "status")).toBe(true);
    }
  });

  it("never shows a floating first-typing reminder, also in long-form fields", async () => {
    const h = harness({
      fieldKind: "textarea",
      todayWords: [{ id: "saved-id", text: "bottleneck", reason: "A saved word.", usedToday: false }],
      ownWords: [{ id: "saved-id", text: "bottleneck" }],
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "bottleneck ");
    await h.flush();
    expect(h.reminders).toHaveLength(0);
  });

  it("batches own-use IDs without sending the field text", async () => {
    const suffix = (number: number) => {
      let value = number;
      let result = "";
      do {
        result = String.fromCharCode(97 + value % 26) + result;
        value = Math.floor(value / 26) - 1;
      } while (value >= 0);
      return result;
    };
    const ownWords = Array.from({ length: 51 }, (_, index) => ({
      id: `word-${index}`,
      text: `entry${suffix(index)}`,
    }));
    const h = harness({ ownWords });
    const input = h.field("");
    await h.flush();
    const text = `${ownWords.map((word) => word.text).join(" ")} `;
    h.change(input, text);
    await h.flush();

    const reports = h.messages.filter((message) => message.type === "own-use");
    expect(reports.map((report) => report.wordIds?.length)).toEqual([50, 1]);
    expect(reports.flatMap((report) => report.wordIds).sort()).toEqual(ownWords.map((word) => word.id).sort());
    expect(reports.every((report) => !Object.hasOwn(report, "text") && !JSON.stringify(report).includes(text))).toBe(true);
  });

  it("does not count pasted words or a word supplied by a gloss suggestion", async () => {
    const ownWord = { id: "saved-id", text: "bottleneck" };
    const pasted = harness({ ownWords: [ownWord] });
    const pastedInput = pasted.field("");
    await pasted.flush();
    pasted.change(pastedInput, "bottleneck", "insertFromPaste");
    pasted.change(pastedInput, "bottlenecks", "insertText");
    await pasted.flush();
    expect(pasted.messages.some((message) => message.type === "own-use")).toBe(false);

    const suggested = harness({
      ownWords: [ownWord],
      localSuggestions: (text) => text === "bottlneck" ? [{
        id: "suggested-word", category: "error", start: 0, end: 9,
        original: "bottlneck", replacement: "bottleneck", reason: "Use the saved word.", meaningChange: false,
      }] : [],
    });
    const suggestedInput = suggested.field("");
    await suggested.flush();
    suggested.change(suggestedInput, "bottlneck");
    await suggested.advance(2520);
    suggested.panel.openRail();
    await suggested.advance(16);
    suggested.panel.handlers.onApply("suggested-word");
    await suggested.flush();
    expect(suggestedInput.value).toBe("bottleneck");
    expect(suggested.messages.some((message) => message.type === "own-use")).toBe(false);
  });

  it("checks finished sentences at once while the next is written, and holds the unfinished one for its pause", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "First sentence here. Second sentence here. Third sentence here");
    await h.advance(0);
    const batches = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly).map((message) => message.sentences);
    expect(batches()).toEqual([["First sentence here.", "Second sentence here."]]);
    await h.advance(UNFINISHED_PAUSE_MS - 1);
    expect(batches()).toHaveLength(1);
    await h.advance(1);
    expect(batches()).toEqual([["First sentence here.", "Second sentence here."], ["Third sentence here"]]);

    h.change(input, "First sentence here. Second sentence changed now. Third sentence here");
    await h.advance(1500);
    expect(batches()).toEqual([["First sentence here.", "Second sentence here."], ["Third sentence here"], ["Second sentence changed now."]]);
    expect(h.messages.some((message) => message.type === "analyze")).toBe(false);
  });

  it("keeps two checks out at once, and the third sentence waits for an answer", async () => {
    const answers: Deferred<Message>[] = [];
    const h = harness({ handler: (message) => {
      if (message.type !== "check" || message.memoryOnly) return undefined;
      answers.push(new Deferred<Message>());
      return answers.at(-1)!.promise;
    } });
    const input = h.field("");
    await h.flush();
    const sent = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly).map((message) => message.sentences);
    const parts = ["I has a cat.", "She go to school.", "We was very happy."];
    for (const text of [`${parts[0]} S`, `${parts[0]} ${parts[1]} W`, `${parts.join(" ")} T`]) {
      h.change(input, text);
      await h.advance(100);
    }
    expect(sent()).toEqual([[parts[0]], [parts[1]]]);
    // The later one answers first.
    answers[1]!.resolve({ ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, suggestions: [] });
    await h.flush();
    await h.advance(16);
    expect(sent()).toEqual([[parts[0]], [parts[1]], [parts[2]]]);
  });

  it("does not check a sentence corrected while its check is out, also when a place is free", async () => {
    const answer = new Deferred<Message>();
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked: string) => {
        const start = checked.indexOf("goed");
        return start < 0 ? [] : [{
          id: "local-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "went", reason: "", meaningChange: false,
        }];
      },
      handler: (message) => message.type === "check" && !message.memoryOnly ? answer.promise : undefined,
    });
    const input = h.field("");
    await h.flush();
    const sent = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly).flatMap((message) => message.sentences);
    h.change(input, "She goed to school. We");
    await h.advance(400);
    await h.flush();
    expect(sent()).toEqual(["She goed to school."]);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onApply("local-goed");
    await h.flush();
    expect(input.value).toBe("She went to school. We");
    h.change(input, "She went to school. We ar");
    await h.advance(4000);
    expect(sent()).toEqual(["She goed to school."]);
    answer.resolve({ ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, suggestions: [], textHash: "h" });
    await h.flush();
    await h.advance(4000);
    expect(sent()).not.toContain("She went to school.");
  });

  it("holds an unseen large field after a conflict, including panel refresh and a new controller", async () => {
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const sentences = Array.from({ length: 501 }, (_, index) => `W${index.toString().padStart(3, "0")} saw it.`);
    const hidden = sentences.join(" ");
    expect(hidden.length).toBeLessThan(6600);
    let epoch = 0;
    const handler = (message: Message) => {
      if (message.type === "status") return { ok: true, identity, textEpoch: epoch };
      if (message.type === "check" && message.intent?.epoch !== epoch) {
        return { ok: false, error: "texts_forgotten", identity, textEpoch: epoch };
      }
    };
    const first = harness({ handler });
    const visible = first.field("");
    await first.flush();
    first.change(visible, "The visible sentence.");
    epoch = 1;
    await first.advance(2500);
    const cloud = (h: ReturnType<typeof harness>) => h.messages.filter(({ type }) =>
      ["check", "learning", "writing-evidence", "analyze"].includes(type));
    expect(cloud(first).filter(({ type }) => type === "check")).toHaveLength(1);
    const firstCount = cloud(first).length;
    first.field(hidden);
    first.panel.openRail();
    first.panel.tab("learning");
    await first.advance(30_000);
    expect(cloud(first)).toHaveLength(firstCount);

    const restarted = harness({ handler });
    const input = restarted.field(hidden);
    await restarted.advance(30_000);
    // At the adopted epoch an unseen field sends neither paid nor memory-only checks.
    expect(cloud(restarted)).toEqual([]);
    input.selectionStart = hidden.length;
    input.selectionEnd = hidden.length;
    restarted.fire("keydown", input, { key: "Enter", altKey: true, isTrusted: true });
    await restarted.advance(2500);
    expect(cloud(restarted).filter(({ type }) => type === "check" && !type.memoryOnly)).toMatchObject([
      { text: sentences[500], sentences: [sentences[500]], intent: { kind: "explicit", epoch: 1 } },
    ]);
  });

  it("gets a separate decision context for the same sentence in another field", async () => {
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({ handler: (message) => {
      if (message.type !== "check") return undefined;
      return {
        ok: true, identity, textHash: "fixture-hash", contextToken: "fixture-context",
        suggestions: [{ id: "model-tense", category: "error", start: 4, end: 6, original: "go", replacement: "went" }],
      };
    } });
    for (let index = 0; index < 2; index += 1) {
      const input = h.field("");
      await h.flush();
      h.change(input, "She go to work yesterday.");
      await h.advance(2500);
    }
    await h.flush();
    await h.advance(16);
    const requests = h.messages.filter((message) => message.type === "check");
    expect(requests).toHaveLength(2);
    expect(requests[0].fieldId).not.toBe(requests[1].fieldId);
    expect(h.panel.model?.compactItems?.map((row: Message) => row.suggestion.replacement)).toContain("went");
  });

  it("shows the same rows in the extension and Mac check on the owner sample", async () => {
    const text = sample.text + "    ";
    const findings = (origin: "local" | "model"): Suggestion[] => sample.sentences.flatMap((entry, i) =>
      entry[origin].map((hunk, j) => ({
        ...hunk, id: `${origin}-${i}-${j}`, source: origin === "local" ? "local" : "ai",
        category: "error", meaning: null,
      })));
    const locals: Suggestion[] = [...findings("local"), {
      id: "extra-spaces", source: "local", category: "error",
      start: sample.text.length, end: text.length, original: "    ", replacement: "",
      reason: "Remove the extra spaces.", meaningChange: false, meaning: null,
    }];
    const model = findings("model");
    const h = harness({
      fieldKind: "textarea",
      localSuggestions: (current) => current === text ? locals : [],
      handler: (message) => {
        if (message.type !== "check") return undefined;
        expect(message.text).toBe(sample.text);
        expect(message.sentences).toEqual(sample.sentences.map((entry) => entry.sentence));
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "fixture-hash", contextToken: "fixture-context", suggestions: model,
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    const macPublishes: Message[] = [];
    const macRequests: Message[] = [];
    let onMacField: ((payload: unknown) => void) | undefined;
    const worker: CheckWorker = {
      onmessage: null,
      onerror: null,
      postMessage(message) {
        const suggestions = message.text === text ? locals : locals.filter((item) =>
          message.text.slice(item.start, item.end) === item.original);
        queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, suggestions } }));
      },
      terminate() {},
    };
    const mac = startAutomaticCheck({
      listen: (async (event: string, listener: (payload: unknown) => void) => {
        if (event === LOCAL_CHECK_EVENT) onMacField = listener;
        return () => undefined;
      }) as AutomaticCheckDeps["listen"],
      invoke: (async (command: string, args: Message) => {
        if (command === "complete_auto_check") macPublishes.push(args);
        if (command === "proofread_auto_check") {
          macRequests.push(args);
          return args.memoryOnly
            ? { status: "ready", textHash: "fixture-hash", suggestions: model, unknown: [] }
            : { status: "ready", textHash: "fixture-hash", suggestions: model };
        }
      }) as AutomaticCheckDeps["invoke"],
      createWorker: () => worker,
      // Every pause passes at once, except the limit for a worker that is stuck.
      timers: {
        setTimer: (run, ms) => (ms < LOCAL_CHECK_LIMIT_MS ? queueMicrotask(run) : undefined),
        clearTimer: () => undefined,
      },
    });
    try {
      expect(onMacField).toBeTypeOf("function");
      onMacField?.({ token: 5, generation: 1, text, elapsedMs: 800 });
      await h.flush();
      await h.flush();
    } finally {
      mac.dispose();
    }
    expect(macRequests).toEqual([expect.objectContaining({
      batchText: sample.text,
      sentences: sample.sentences.map((entry) => entry.sentence),
    })]);
    const extension = h.panel.model?.compactItems ?? [];
    const macResult = macPublishes.at(-1);
    expect(macResult?.pending).toBe(false);
    const shown = (rows: Message[]) => rows.map(({ tab, group, suggestion }) =>
      [tab, group, suggestion.original, suggestion.replacement]);
    expect(shown(extension)).toEqual(shown(macResult?.rows ?? []));
    expect(extension).toHaveLength(6);
    expect(h.panel.model?.fixAllIds).toEqual(macResult?.fixableIds);
    expect(shown(extension)).toContainEqual(["checks", false, "go", "went"]);
    expect(shown(extension)).not.toContainEqual(["checks", false, "go", "goes"]);
    expect(shown(extension)).toContainEqual(["checks", false, "    ", ""]);
    expect(shown(extension).filter((row) => row[1])).toEqual([
      ["checks", true, "I want to explain you the situation.", "I want to explain the situation to you."],
    ]);
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)).toHaveLength(1);
  });

  it("bounds local checks to 6,000 characters and reports local failure without cloud fallback", async () => {
    const h = harness({ handler: (message) => message.type === "local-check"
      ? { ok: false, error: "unavailable" }
      : undefined });
    const input = h.field(`${"First sentence. ".repeat(600)}caret here.`);
    input.selectionStart = 7000;
    await h.advance(280);
    const local = h.messages.find((message) => message.type === "local-check");
    expect(local?.text).toHaveLength(6000);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Device checks off");
    expect(h.messages.some((message) => ["analyze", "learning"].includes(message.type))).toBe(false);
  });

  it("shows no mistakes made up by cutting a long text in the middle of a word", async () => {
    // Everything the checker does not know as a word is a finding.
    const known = new Set(["yesterday", "everybody", "discussed", "recommendations", "somthing"]);
    const h = harness({ localSuggestions: (checked) => [...checked.matchAll(/[a-z]+/gu)]
      .filter(([word]) => !known.has(word) || word === "somthing")
      .map((match) => ({
        id: `local-${match.index}`, category: "error", start: match.index, end: match.index + match[0].length,
        original: match[0], replacement: "something", reason: "", meaningChange: false,
      })) });
    const line = "yesterday everybody discussed recommendations. ";
    const before = line.repeat(100);
    const input = h.field(`${before}everybody discussed somthing yesterday. ${line.repeat(100)}`);
    input.selectionStart = before.length + 25;
    await h.advance(280);
    await h.flush();
    const local = h.messages.find((message) => message.type === "local-check");
    expect(local?.text).toHaveLength(6000);
    expect(local?.text.startsWith("yesterday")).toBe(false);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    const shown = h.panel.model?.compactItems as Message[];
    expect(shown.map(({ suggestion }) => input.value.slice(suggestion.start, suggestion.end))).toEqual(["somthing"]);
  });

  it("sends decomposed field text to the active local checker in NFC", async () => {
    const h = harness();
    const input = h.field("Cafe\u0301 is fine.");
    await h.advance(280);
    const local = h.messages.find((message) => message.type === "local-check");
    expect(local?.text).toBe("Café is fine.");
    expect(input.isConnected).toBe(true);
    expect(h.panel.field).toBe(input);
  });

  it("untracks a field that becomes a password and drops its delayed local reply", async () => {
    const reply = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "local-check" ? reply.promise : undefined });
    const input = h.field("A normal typed sentence.");
    await h.advance(280);
    expect(h.messages.some((message) => message.type === "local-check")).toBe(true);
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    expect(h.panel.field).toBeNull();
    reply.resolve({ ok: true, fieldId: "old-field", text: input.value, suggestions: [] });
    await h.flush();
    h.change(input, "New password value.");
    await h.advance(2000);
    expect(h.messages.filter((message) => message.type === "local-check")).toHaveLength(1);
    expect(h.messages.some((message) => ["analyze", "learning", "writing-evidence"].includes(message.type))).toBe(false);
  });

  it("asks the device checker again when no answer comes, three times at most", async () => {
    const h = harness({ handler: (message) => message.type === "local-check" ? new Deferred<Message>().promise : undefined });
    h.field("A sentence with somthing in it.");
    const asked = () => h.messages.filter((message) => message.type === "local-check").length;
    await h.advance(280);
    expect(asked()).toBe(1);
    await h.advance(8_000);
    expect(asked()).toBe(2);
    await h.advance(60_000);
    expect(asked()).toBe(3);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Device checks off");
  });

  it("checks the last of many fields visited in a second once the full queue of the device checker has room", async () => {
    // The checker holds twenty questions and refuses the rest at once.
    const waiting: Array<{ reply: Deferred<Message>; message: Message }> = [];
    let open = 0;
    const h = harness({ handler: (message) => {
      if (message.type !== "local-check") return undefined;
      if (open >= 20) return { ok: false, fieldId: message.fieldId, error: "busy" };
      open += 1;
      const reply = new Deferred<Message>();
      waiting.push({ reply, message });
      return reply.promise;
    } });
    for (let index = 0; index < 28; index += 1) h.field(`Field ${index} has somthing.`);
    await h.advance(280);
    expect(waiting).toHaveLength(20);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    // The window says that it is still checking, not that all is good.
    expect(h.panel.model?.scanning).toBe(true);
    for (let round = 0; round < 3; round += 1) {
      for (const { reply, message } of waiting.splice(0)) {
        const start = String(message.text).indexOf("somthing");
        reply.resolve({
          ok: true, fieldId: message.fieldId, text: message.text,
          suggestions: [{ id: "last", source: "local", category: "error", start, end: start + 8, original: "somthing", replacement: "something", candidates: ["something"] }],
        });
        open -= 1;
      }
      await h.advance(1_100);
    }
    expect(h.panel.model?.suggestions?.map((item: { original: string }) => item.original)).toEqual(["somthing"]);
    expect(h.panel.model?.scanning).toBe(false);
  });

  it("stops asking a device checker that stays full and says that device checks are off", async () => {
    const h = harness({ handler: (message) => message.type === "local-check"
      ? { ok: false, fieldId: message.fieldId, error: "busy" } : undefined });
    const input = h.field("A sentence with somthing in it.");
    const asked = () => h.messages.filter((message) => message.type === "local-check").length;
    const minute = async () => { for (let second = 0; second < 60; second += 1) await h.advance(1_000); };
    await minute();
    await minute();
    const during = asked();
    // The first question and one a second for a minute.
    expect(during).toBe(61);
    await minute();
    expect(asked()).toBe(during);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Device checks off");
    // New text asks again.
    h.change(input, "Another sentence with somthing in it.");
    await h.advance(280);
    expect(asked()).toBe(during + 1);
  });

  const slowFinding = (message: Message) => ({
    ok: true, fieldId: message.fieldId, text: message.text,
    suggestions: [{ id: "slow", source: "local", category: "error", start: 16, end: 24, original: "somthing", replacement: "something", candidates: ["something"] }],
  });

  it.each([["while it asks again", 8_500, 1], ["after the last question", 40_000, 3]])(
    "keeps the answer of a device checker that starts slowly: %s", async (_when, startsAfter, questions) => {
      const waiting: Array<{ reply: Deferred<Message>; message: Message }> = [];
      const h = harness({ handler: (message) => {
        if (message.type !== "local-check") return undefined;
        const reply = new Deferred<Message>();
        waiting.push({ reply, message });
        return reply.promise;
      } });
      h.field("A sentence with somthing in it.");
      await h.advance(280);
      await h.advance(startsAfter);
      expect(waiting.length).toBeGreaterThanOrEqual(questions);
      waiting[0].reply.resolve(slowFinding(waiting[0].message));
      await h.flush();
      await h.advance(16);
      h.panel.openRail();
      await h.flush();
      expect(h.panel.model?.suggestions?.map((item: { original: string }) => item.original)).toEqual(["somthing"]);
    });

  it("lets the newest device check win when an older answer for the same text comes later", async () => {
    const waiting: Array<{ reply: Deferred<Message>; message: Message }> = [];
    const h = harness({ handler: (message) => {
      if (message.type !== "local-check") return undefined;
      const reply = new Deferred<Message>();
      waiting.push({ reply, message });
      return reply.promise;
    } });
    h.field("A sentence with somthing in it.");
    await h.advance(280);
    h.controller.refreshLocalChecks();
    await h.advance(280);
    expect(waiting).toHaveLength(2);
    waiting[1].reply.resolve(slowFinding(waiting[1].message));
    await h.flush();
    waiting[0].reply.resolve({ ...slowFinding(waiting[0].message), suggestions: [] });
    await h.flush();
    await h.advance(16);
    h.panel.openRail();
    await h.flush();
    expect(h.panel.model?.suggestions).toHaveLength(1);
  });

  it("honors a site opt-out before its local debounce fires", async () => {
    const h = harness();
    const input = h.field("A normal sentence on an opted out site.");
    input.setAttribute("data-gloss", "off");
    h.mutate([{ type: "attributes", target: input, attributeName: "data-gloss" }]);
    await h.advance(2000);
    expect(h.messages.some((message) => ["local-check", "analyze", "learning", "writing-evidence"].includes(message.type))).toBe(false);
    expect(h.panel.field).toBeNull();
  });

  it("drops a late batch reply when a field becomes a password or site checks stop", async () => {
    const answer = new Deferred<Message>();
    const h = harness({ handler: (message) => message.type === "check" ? answer.promise : undefined });
    const input = h.field("A sentence to change.");
    await h.flush();
    h.change(input, "A sentence to change safely.");
    await h.advance(2500);
    expect(h.messages.some((message) => message.type === "check")).toBe(true);
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    answer.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{ id: "ai-late", category: "error", start: 0, end: 1, original: "A", replacement: "W", meaningChange: false }],
    });
    await h.flush();
    expect(h.messages.some((message) => message.type === "decide")).toBe(false);
    expect(h.panel.model?.suggestions ?? []).toEqual([]);

    const pending = new Deferred<Message>();
    const stopped = harness({ handler: (message) => message.type === "check" ? pending.promise : undefined });
    const second = stopped.field("A different sentence.");
    await stopped.flush();
    stopped.change(second, "A different sentence changed.");
    await stopped.advance(2500);
    stopped.controller.setEnabled(false, stopped.send);
    pending.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{ id: "ai-late", category: "error", start: 0, end: 1, original: "A", replacement: "W", meaningChange: false }],
    });
    await stopped.flush();
    expect(stopped.controller.isEnabled()).toBe(false);
    expect(stopped.messages.some((message) => message.type === "decide")).toBe(false);
    expect(stopped.panel.model?.suggestions ?? []).toEqual([]);
  });

  it("keeps zero-width local suggestions and checks trusted deletions in one batch", async () => {
    const h = harness({ localSuggestions: (text) => [{
      id: "insert-comma", category: "error", start: text.length, end: text.length,
      original: "", replacement: ",", reason: "Add punctuation.", meaningChange: false,
    }] });
    h.field("A short sentence.");
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions.some((item: Message) => item.id === "insert-comma")).toBe(true);

    const deletion = harness();
    const second = deletion.field("Sentence with a deletion here.");
    await deletion.flush();
    deletion.change(second, "Sentence with a deletion.", "deleteContentBackward");
    await deletion.advance(2500);
    const checked = deletion.messages.find((message) => message.type === "check" && !message.memoryOnly);
    expect(checked?.sentences).toEqual(["Sentence with a deletion."]);
  });

  it("keeps an applied-and-undone phrase excluded from Learning evidence", async () => {
    const phrase = "sampleword";
    const initial = `I used ${phrase} here.`;
    const firstStart = initial.indexOf(phrase);
    const h = harness({
      randomUUID: false,
      expressions: [{ id: "saved-word", text: phrase, meaning: "A saved word", ipa: null }],
      localSuggestions: (text) => {
        const start = text.indexOf(phrase);
        return start < 0 ? [] : [{
          id: "replace-saved-word", category: "error", start, end: start + phrase.length,
          original: phrase, replacement: "otherword", reason: "Test replacement.", meaningChange: false,
        }];
      },
    });
    const input = h.field(initial);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.[0]?.id).toBe("replace-saved-word");
    h.panel.handlers.onApply("replace-saved-word");
    await h.flush();
    expect(input.value).toBe("I used otherword here.");

    h.change(input, initial, "historyUndo");
    h.change(input, `${initial} ${phrase}`, "insertText");
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);

    const newPhraseStart = input.value.lastIndexOf(phrase);
    expect(newPhraseStart).toBeGreaterThan(firstStart);
    // The undone phrase stands in a sentence the person did not write, so that
    // sentence is not sent at all.
    const evidence = h.messages.filter((message) => message.type === "writing-evidence");
    expect(evidence.map(({ text, assistedRanges }) => ({ text, assistedRanges }))).toEqual([{ text: phrase, assistedRanges: [] }]);
    expect(evidence[0].documentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("keeps help assisted when native Undo and later typing arrive before Apply confirmation", async () => {
    const initial = "The opening sentence.";
    const pasted = `${initial} Pasted sentence.`;
    const beforeApply = `${pasted} I goed.`;
    const finalText = `${beforeApply} I also used goed and trulytyped.`;
    const h = harness({
      expressions: [
        { id: "saved-goed", text: "goed", meaning: "A saved word", ipa: null },
        { id: "saved-trulytyped", text: "trulytyped", meaning: "A typed token", ipa: null },
      ],
      localSuggestions: (text) => {
        const start = text.indexOf("goed");
        return start < 0 ? [] : [{
          id: "fix-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "good", reason: "Test correction.", meaningChange: false,
        }];
      },
    });
    const input = h.field(initial);
    h.change(input, pasted, "insertFromPaste");
    await h.advance(2520);
    await h.flush();
    h.change(input, beforeApply, "insertText");
    await h.advance(2520);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.id === "fix-goed")).toBe(true);

    h.panel.handlers.onApply("fix-goed");
    expect(input.value).toBe(beforeApply.replace("goed", "good"));
    h.change(input, beforeApply, "historyUndo");
    h.change(input, finalText, "insertText");
    await h.flush();
    expect(input.value).toBe(finalText);
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);

    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    const evidence = h.messages.filter((message) => message.type === "writing-evidence");
    const later = evidence.find((message) => message.text === "I also used goed and trulytyped.");
    expect(later?.assistedRanges).toEqual([]);
    // The restored word was written by gloss: no evidence calls it the person's.
    for (const message of evidence.filter((item) => item !== later)) {
      expect(message.text).toBe("I goed.");
      expect(message.assistedRanges.some((range: Message) => range.start <= 2 && range.end >= 6)).toBe(true);
    }
  });

  it("sends one batch while checking and none after the panel closes", async () => {
    const firstBatch = new Deferred<Message>();
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({ handler: (message) => {
      if (message.type !== "check") return undefined;
      if (message.memoryOnly) return {
        ok: true, identity, textHash: "memory-hash", contextToken: "memory-token",
        suggestions: [], unknown: message.sentences.map((_: unknown, index: number) => index),
      };
      return firstBatch.promise;
    } });
    const input = h.field("A sentence here.");
    await h.flush();
    h.change(input, "A sentence changed here.");
    await h.advance(2500);
    const paidChecks = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    // The automatic path is one shared batch; nothing extra is sent with the panel closed.
    expect(h.panel.open).toBe(false);
    expect(paidChecks()).toHaveLength(1);
    h.panel.openRail();
    await h.flush();
    h.panel.close();
    firstBatch.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token", suggestions: [],
    });
    await h.flush();
    await h.advance(2000);
    expect(paidChecks()).toHaveLength(1);
  });

  it("checks identity again before applying cached AI help and never accepts a rejected apply", async () => {
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token",
      suggestions: [{ id: "ai-first", category: "error", start: 0, end: 1,
        original: String(message.text).slice(0, 1), replacement: "W", meaningChange: false }],
    } : undefined });
    const input = h.field("Bad sentence.");
    await h.flush();
    h.change(input, "Bad sentence typed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const suggestion = h.panel.model?.suggestions?.[0];
    expect(suggestion?.source).toBe("ai");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    h.panel.handlers.onApply(suggestion.id);
    await h.flush();
    expect(input.value).toBe("Bad sentence typed.");
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);

    // Recreate an A-bound suggestion, then let the native adapter reject it.
    h.setIdentity({ learnerId: "learner-a", origin: "https://gloss.test" });
    h.focus(input);
    await h.flush();
    h.change(input, "Bad sentence typed again.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const again = h.panel.model?.suggestions?.[0];
    expect(again?.source).toBe("ai");
    h.fieldApi.apply = async () => ({ ok: false, reason: "rejected" });
    h.panel.handlers.onApply(again.id);
    await h.flush();
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);
  });

  it("rejects writing replies that put identity only at the top level", async () => {
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: true, learnerId: "learner-a", origin: "https://gloss.test",
      textHash: "hash", contextToken: "token", suggestions: [],
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions ?? []).toEqual([]);
    expect(h.panel.model?.statusLine?.text).toBe("Check didn't finish");
    expect(h.panel.model?.statusLine?.action?.label).toBe("Try again");
  });

  it("shows the provider pause and offers the existing Providers page when no fallback is set", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");
    expect(h.panel.model?.statusLine?.reason).toMatch(/no fallback is set/i);
    expect(h.panel.model?.statusLine?.action?.label).toBe("Set a fallback");
    expect(h.panel.model?.problem).toBe(true);
    h.panel.handlers.onStatusAction();
    expect(h.messages.some((message) => message.type === "open" && message.target === "fallback")).toBe(true);
    expect(h.messages.some((message) => message.type === "open" && message.target === "settings")).toBe(false);
  });

  it("tells the toolbar icon about a lasting problem and takes the dot off when it is gone", async () => {
    const retryAt = 1_800_000_060_000;
    let paused = true;
    const h = harness({ handler: (message) => message.type === "check" && paused ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const dots = () => h.messages.filter((message) => message.type === "problem-dot").map((message) => message.on);
    expect(dots()).toEqual([true]);
    expect(h.panel.model?.problem).toBe(true);
    paused = false;
    h.panel.tab("checks");
    await h.flush();
    await h.advance(16);
    // The pause itself outlives the tab: the line and the dot stay until it ends.
    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");
    expect(dots().at(-1)).toBe(true);
    // Once the pause window passes the next batch clears both.
    await h.advance(61_000);
    await h.flush();
    expect(h.panel.model?.statusLine ?? null).toBeNull();
    expect(dots().at(-1)).toBe(false);
  });

  it("does not show a fallback link when one is already configured", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");
    expect(h.panel.model?.statusLine?.reason).not.toMatch(/no fallback is set/i);
    expect(h.panel.model?.statusLine?.action).toBeNull();
  });

  it("asks again within a minute when a pause says no fallback is set, so a new fallback is used", async () => {
    const retryAt = 1_800_000_000_000 + 3_600_000;
    let fallbackSet = false;
    const h = harness({ handler: (message) => message.type === "check" ? (fallbackSet ? {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token", suggestions: [],
    } : { ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false }) : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const checks = () => h.messages.filter((message) => message.type === "check").length;
    const before = checks();
    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");

    fallbackSet = true;
    await h.advance(65_000);
    await h.flush();
    expect(checks()).toBeGreaterThan(before);
    expect(h.panel.model?.statusLine ?? null).toBeNull();
  });

  it("asks again within three minutes when a fallback is set and failed too, then recovers by itself", async () => {
    const retryAt = 1_800_000_000_000 + 5 * 3_600_000;
    let refusing = true;
    const h = harness({ handler: (message) => message.type === "check" ? (refusing ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } : {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token", suggestions: [],
    }) : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const checks = () => h.messages.filter((message) => message.type === "check").length;
    const before = checks();
    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");
    expect(h.panel.model?.statusLine?.reason).toMatch(/both asked to wait/i);

    // The pause is held for a short while, never for the server's whole five hours.
    await h.advance(65_000);
    await h.flush();
    expect(checks()).toBe(before);

    refusing = false;
    await h.advance(3 * 60_000);
    await h.flush();
    expect(checks()).toBeGreaterThan(before);
    expect(h.panel.model?.statusLine ?? null).toBeNull();
    expect(h.panel.model?.problem).toBe(false);
  });

  it("keeps asking every few minutes while both models keep refusing, without a flood", async () => {
    const retryAt = 1_800_000_000_000 + 5 * 3_600_000;
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    await h.flush();
    const checks = () => h.messages.filter((message) => message.type === "check").length;
    const before = checks();
    await h.advance(10 * 60_000);
    await h.flush();
    // About one ask every three minutes over ten minutes.
    expect(checks() - before).toBeGreaterThanOrEqual(2);
    expect(checks() - before).toBeLessThanOrEqual(5);
  });

  it("does not show a pause notice when a fallback returns an AI check", async () => {
    const text = "A typed sentence changed.";
    const start = text.indexOf("changed");
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token",
      suggestions: [{ id: "fallback-result", category: "error", start, end: start + "changed".length,
        original: "changed", replacement: "updated", reason: "A clearer word.", meaningChange: false }],
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, text);
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.panel.model?.statusLine ?? null).toBeNull();
    expect(h.panel.model?.problem).toBe(false);
    expect(h.panel.model?.suggestions?.some((suggestion: Message) => suggestion.replacement === "updated")).toBe(true);
  });

  it("shows the pause when the automatic batch hits the provider limit", async () => {
    const retryAt = 1_800_000_060_000;
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } : undefined });
    const input = h.field("A sentence.");
    await h.flush();
    h.change(input, "A sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    expect(h.messages.some((message) => message.type === "check")).toBe(true);
    expect(h.panel.model?.statusLine?.text).toBe("AI asked to wait");
    expect(h.panel.model?.statusLine?.action?.label).toBe("Set a fallback");
  });

  it("shows the same actionable setup sentence in the AI tab and drops provider text", async () => {
    const cases = [
      ["provider_key_missing", "AI is off"],
      ["model_not_selected", "No model chosen"],
      ["provider_key_rejected", "Key not working"],
    ];
    for (const [error, message] of cases) {
      const h = harness({ handler: (request) => request.type === "check"
        ? { ok: false, error, providerMessage: "raw provider error with key sk-secret" }
        : undefined });
      const input = h.field("A typed sentence.");
      await h.flush();
      h.change(input, "A typed sentence changed.");
      await h.advance(2500);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);

      expect(h.panel.model?.statusLine?.text).toBe(message);
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("raw provider error");
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("sk-secret");
    }
  });

  it("says why the model on this Mac does not answer, and opens its place in Settings", async () => {
    const h = harness({ handler: (request) => request.type === "check"
      ? { ok: false, error: "builtin_model_unavailable", reason: "Studio SSD is not connected." } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.statusLine).toMatchObject({ text: "Model not available",
      reason: "Studio SSD is not connected. Spelling and basic grammar checks still work.", action: { label: "Open Models" } });
  });

  it("keeps setup causes from the batch in the AI tab without displaying provider text", async () => {
    for (const [error, message] of [
      ["provider_key_missing", "AI is off"],
      ["model_not_selected", "No model chosen"],
      ["provider_key_rejected", "Key not working"],
    ]) {
      const h = harness({ handler: (request) => request.type === "check"
        ? { ok: false, error, providerMessage: "provider raw error sk-secret" }
        : undefined });
      const input = h.field("A typed sentence.");
      await h.flush();
      h.change(input, "A typed sentence changed.");
      await h.advance(2500);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);

      expect(h.panel.model?.statusLine?.text).toBe(message);
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("provider raw error");
      expect(JSON.stringify(h.panel.model?.statusLine)).not.toContain("sk-secret");
    }
  });

  it("does not accept an AI suggestion after the field changes to password", async () => {
    const h = harness({ handler: (message) => message.type === "check" ? {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token",
      suggestions: [{ id: "ai-first", category: "error", start: 0, end: 1,
        original: String(message.text).slice(0, 1), replacement: "W", meaningChange: false }],
    } : undefined });
    const input = h.field("A typed sentence.");
    await h.flush();
    h.change(input, "A typed sentence changed.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const suggestion = h.panel.model?.suggestions?.[0];
    expect(suggestion?.source).toBe("ai");
    input.setAttribute("type", "password");
    h.mutate([{ type: "attributes", target: input, attributeName: "type" }]);
    h.panel.handlers.onApply(suggestion.id);
    await h.flush();
    expect(h.messages.some((message) => message.type === "decide" && message.decision === "accepted")).toBe(false);
  });

  it("gives one next step for signed-out, unreachable, and failed AI states", async () => {
    const signedOut = harness({ identity: null });
    signedOut.field("A sentence.");
    await signedOut.flush();
    signedOut.panel.openRail();
    signedOut.panel.tab("ai");
    await signedOut.flush();
    await signedOut.advance(16);
    expect(signedOut.panel.model?.statusLine?.text).toBe("Not connected");
    expect(signedOut.panel.model?.statusLine?.action?.label).toBe("Open gloss");
    expect(signedOut.panel.model?.empty).toBe("");
    signedOut.panel.handlers.onStatusAction();
    expect(signedOut.messages.some((message) => message.type === "open" && message.target === "sign-in")).toBe(true);

    const unreachable = harness({ handler: (message) => message.type === "status"
      ? { ok: false, error: "unreachable" }
      : undefined });
    unreachable.field("A sentence.");
    await unreachable.flush();
    unreachable.panel.openRail();
    unreachable.panel.tab("ai");
    await unreachable.flush();
    await unreachable.advance(16);
    expect(unreachable.panel.model?.statusLine?.text).toBe("Not connected");
    expect(unreachable.panel.model?.statusLine?.action?.label).toBe("Try again");
    expect(unreachable.panel.model?.statusLine?.reason).toMatch(/Check that it is running/u);
    expect(unreachable.panel.model?.empty).toBe("");
    const statusRequests = unreachable.messages.filter((message) => message.type === "status").length;
    unreachable.panel.handlers.onStatusAction();
    await unreachable.flush();
    expect(unreachable.messages.filter((message) => message.type === "status").length).toBeGreaterThan(statusRequests);

    const refused = harness({ handler: (message) => message.type === "check"
      ? { ok: false, error: "unavailable" }
      : undefined });
    const field = refused.field("");
    await refused.flush();
    refused.change(field, "A typed sentence.");
    await refused.advance(2500);
    refused.panel.openRail();
    refused.panel.tab("ai");
    await refused.flush();
    await refused.advance(16);
    expect(refused.panel.model?.statusLine?.text).toBe("Check didn't finish");
    expect(refused.panel.model?.statusLine?.action?.label).toBe("Try again");
    expect(refused.panel.model?.empty).toBe("");
    // The page asks once more by itself; typing on sends the next batch.
    refused.panel.tab("checks");
    refused.change(field, "A typed sentence changed.");
    await refused.advance(2500);
    expect(refused.messages.filter((message) => message.type === "check").map((message) => message.text))
      .toEqual(["A typed sentence.", "A typed sentence.", "A typed sentence changed."]);
  });

  it("finishes a failed check by itself after the app on this computer restarts", async () => {
    let origin = "http://127.0.0.1:41001";
    let up = true;
    const h = harness({ identity: { learnerId: "learner-a", origin }, handler: (message) => {
      if (message.type === "status") return up
        ? { ok: true, learnerId: "learner-a", origin, identity: { learnerId: "learner-a", origin } }
        : { ok: false, error: "app_closed" };
      if (message.type === "check" && message.memoryOnly !== true) return up && message.expectedIdentity.origin === origin
        ? { ok: true, identity: { learnerId: "learner-a", origin }, suggestions: [], textHash: "hash" }
        : { ok: false, error: "settings" };
      return undefined;
    } });
    const field = h.field("");
    await h.flush();
    h.panel.openRail();
    await h.flush();
    up = false;
    h.change(field, "A typed sentence.");
    await h.advance(2500);
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Check didn't finish");
    await h.advance(3500);
    await h.advance(16);
    expect(h.panel.model?.statusLine?.text).toBe("Not connected");
    expect(h.panel.model?.statusLine?.reason).toMatch(/gloss for Mac is not open/u);

    up = true;
    origin = "http://127.0.0.1:52002";
    for (let second = 0; second < 15; second += 1) await h.advance(1000);
    const checks = h.messages.filter((message) => message.type === "check" && message.memoryOnly !== true);
    expect(checks.at(-1)).toMatchObject({ text: "A typed sentence.", expectedIdentity: { origin } });
    expect(h.panel.model?.statusLine ?? null).toBeNull();
    const settled = checks.length;
    for (let second = 0; second < 60; second += 1) await h.advance(1000);
    expect(h.messages.filter((message) => message.type === "check" && message.memoryOnly !== true)).toHaveLength(settled);
  });

  it("in a long text waits for the pause with the window and still checks the changed sentence once", async () => {
    const long = Array.from({ length: 200 }, (_, index) => `This is sentence number ${index} of a long letter.`).join("\n");
    const h = harness({ handler: (message) => message.type !== "check" || message.cacheOnly ? undefined : {
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash", contextToken: "context-token", suggestions: [],
    } });
    const input = h.field(long);
    await h.flush();
    await h.advance(1_000);
    let text = long;
    const before = h.panel.model;
    for (const letter of " She go to school.") {
      text += letter;
      h.change(input, text);
      await h.advance(100);
    }
    expect(h.panel.model).toBe(before);
    await h.advance(300);
    expect(h.panel.model).not.toBe(before);
    await h.advance(3_000);
    const sent = h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    expect(sent.map((message) => message.sentences)).toEqual([["She go to school."]]);
  });

  it("untracks removed or hidden fields and observes eligibility and layout attributes", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    const observer = h.observers.at(-1)!;
    const attributes = observer.options?.attributeFilter as string[];
    expect(attributes).toEqual(expect.arrayContaining(["contenteditable", "hidden", "class", "style"]));
    const parent = new FakeElement("DIV");
    parent.parentElement = h.document.documentElement;
    input.parentElement = parent;
    parent.style.display = "none";
    h.mutate([{ type: "attributes", target: parent, attributeName: "style" }]);
    expect(h.panel.field).toBeNull();

    const attached = h.field("Another sentence.");
    await h.flush();
    attached.isConnected = false;
    h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [parent] }]);
    expect(h.panel.field).toBeNull();
  });

  it("clears a removed field's timer and resize observation", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    const localTimer = h.timers.find((timer) => !timer.cancelled && timer.at === 1_800_000_000_280);
    const resizeObserver = h.resizeObservers[0];
    expect(localTimer).toBeDefined();
    expect(resizeObserver?.targets.has(input)).toBe(true);

    input.isConnected = false;
    h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
    await h.advance(16);
    expect(localTimer?.cancelled).toBe(true);
    expect(resizeObserver?.targets.has(input)).toBe(false);
    expect(h.panel.field).toBeNull();
  });

  it("suspends field work while hidden and resumes on visibility", async () => {
    const h = harness();
    const input = h.field("A sentence stays local.");
    await h.flush();
    expect(h.listeners.get("input")).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.listeners.get("input")).toHaveLength(0);
    expect(h.listeners.get("focusin")).toHaveLength(0);
    expect(h.listeners.get("visibilitychange")).toHaveLength(1);
    expect(h.windowListeners.get("scroll") ?? []).toHaveLength(0);
    expect(h.observers.every((observer) => !observer.connected)).toBe(true);
    expect(h.resizeObservers.every((observer) => observer.targets.size === 0)).toBe(true);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
    expect(h.panel.field).toBeNull();

    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    expect(h.listeners.get("input")).toHaveLength(1);
    expect(h.panel.field).toBe(input);
  });

  it("keeps a finished batch through a focus loss and a hidden visit", async () => {
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({ handler: (message) => {
      if (message.type !== "check") return undefined;
      if (message.memoryOnly) return {
        ok: true, identity, textHash: "memory-hash", contextToken: "memory-token",
        suggestions: [], unknown: message.sentences.map((_: unknown, index: number) => index),
      };
      const offsets: number[] = [];
      let at = 0;
      for (const sentence of message.sentences as string[]) { offsets.push(at); at += sentence.length + 1; }
      return {
        ok: true, identity,
        textHash: "text-hash", contextToken: "context-token",
        suggestions: (message.sentences as string[]).map((sentence, index) => ({
          id: `ai-${sentence.slice(0, 3)}-${index}`, category: "error",
          start: offsets[index], end: offsets[index] + 1,
          original: sentence.slice(0, 1), replacement: "W", meaningChange: false,
        })),
      };
    } });
    const input = h.field("");
    await h.flush();
    h.change(input, "The first sentence stays the same. A second sentence arrives.");
    await h.advance(2500);
    await h.flush();

    const batches = h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    expect(batches.map((batch) => batch.text)).toEqual([
      "The first sentence stays the same. A second sentence arrives.",
    ]);
    expect(batches[0].sentences).toEqual([
      "The first sentence stays the same.", "A second sentence arrives.",
    ]);

    // Leaving the field and hiding the tab pauses the visit, not the session.
    h.fire("focusout", input);
    h.document.activeElement = null;
    await h.advance(0);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();

    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    h.focus(input);
    await h.flush();
    await h.advance(2500);
    await h.flush();

    // The exact sentences are cached for the page identity: nothing is re-sent.
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)).toHaveLength(batches.length);

    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.counts?.ai).toBe(2);
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai")).toBe(true);
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)).toHaveLength(batches.length);
  });

  it("keeps a pending batch through a hidden visit instead of asking twice", async () => {
    const reply = new Deferred<Message>();
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({ handler: (message) => {
      if (message.type !== "check") return undefined;
      if (message.memoryOnly) return {
        ok: true, identity, textHash: "memory-hash", contextToken: "memory-token",
        suggestions: [], unknown: message.sentences.map((_: unknown, index: number) => index),
      };
      return reply.promise;
    } });
    const input = h.field("A sentence here.");
    await h.flush();
    h.change(input, "A sentence before hiding now.");
    await h.advance(2500);
    await h.flush();
    const paidChecks = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    expect(paidChecks()).toHaveLength(1);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    h.focus(input);
    await h.flush();
    await h.advance(16);
    // The in-flight batch was not forgotten: nothing is re-sent while it runs.
    expect(paidChecks()).toHaveLength(1);

    reply.resolve({
      ok: true,
      identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "text-hash",
      contextToken: "context-after-resume",
      suggestions: [{ id: "ai-after-resume", category: "error", start: 0, end: 1, original: "A", replacement: "W", meaningChange: false }],
    });
    await h.flush();
    await h.advance(16);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.counts?.ai).toBe(1);
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)).toHaveLength(1);
  });

  it("hides learner A's saved AI suggestions and My words meaning after a hidden-tab resume until identity is confirmed", async () => {
    const privateMeaning = "A private meaning for learner A";
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "check" ? {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
        textHash: "text-hash", contextToken: "context-token",
        suggestions: [{ id: "ai-first", category: "error", start: 0, end: 1,
          original: String(message.text).slice(0, 1), replacement: "W", meaningChange: false },
          { id: "ai-word", category: "expression", origin: "learning", start: String(message.text).indexOf("second"), end: String(message.text).indexOf("second") + 6, original: "second", replacement: "alpha", meaning: privateMeaning, word: { text: "alpha", rank: 0 } }],
      } : undefined,
    });
    const statusReply = new Deferred<Message>();
    let deferStatus = false;
    let returnLearnerB = false;
    let deferredStatusRequests = 0;
    h.setHandler((message) => {
      if (message.type === "status" && deferStatus) {
        deferredStatusRequests += 1;
        return statusReply.promise;
      }
      if (message.type === "words" && returnLearnerB) {
        return { ok: true, identity: { learnerId: "learner-b", origin: "https://gloss.test" }, expressions: [] };
      }
      if (message.type === "check") {
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "text-hash", contextToken: "context-token",
          suggestions: [{ id: "ai-first", category: "error", start: 0, end: 1,
            original: String(message.text).slice(0, 1), replacement: "W", meaningChange: false },
          { id: "ai-word", category: "expression", origin: "learning", start: String(message.text).indexOf("second"), end: String(message.text).indexOf("second") + 6, original: "second", replacement: "alpha", meaning: privateMeaning, word: { text: "alpha", rank: 0 } }],
        };
      }
      return undefined;
    });

    const input = h.field("");
    await h.flush();
    h.change(input, "I typed alpha. A second sentence changed.");
    await h.advance(2500);
    await h.flush();

    // Learner A's saved AI suggestion and My words meaning are visible before hiding.
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai")).toBe(true);
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.meaning === privateMeaning)).toBe(true);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.flush();
    // Someone else may have signed in while the tab was away.
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    deferStatus = true;
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // The status identity check is still pending, so no learner A data may show.
    expect(deferredStatusRequests).toBeGreaterThan(0);
    const aiSuggestionVisible = Boolean(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai"));
    h.panel.tab("learning");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.status).toBe("Checking your account…");
    const privateMeaningVisible = Boolean(h.panel.model?.suggestions?.some((item: Message) => item.meaning === privateMeaning));
    expect({ aiSuggestionVisible, privateMeaningVisible }).toEqual({ aiSuggestionVisible: false, privateMeaningVisible: false });
    const cards: Message[] = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message) => { cards.push(suggestion); };
    h.fire("pointermove", input, { clientX: 4, clientY: 50 });
    await h.advance(16);
    expect((h.lines.at(-1) as Message[]).some((line) => line.kind === "ai" || line.kind === "learning")).toBe(false);
    expect(cards.some((suggestion) => suggestion.source === "ai" || suggestion.origin === "learning")).toBe(false);

    returnLearnerB = true;
    statusReply.resolve({ ok: true, identity: { learnerId: "learner-b", origin: "https://gloss.test" } });
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions?.some((item: Message) => item.source === "ai" || item.meaning === privateMeaning)).toBe(false);
  });

  it("applies the complete verb pair in Fix all without leaving a new finding", async () => {
    const text = "I typed somthing. He don't likes pizza.";
    const h = harness({
      // Like the real checker: the contraction and verb form are one correction.
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const typo = checked.indexOf("somthing");
        if (typo >= 0) found.push({ id: "fix-somthing", category: "error", start: typo, end: typo + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false });
        const verb = checked.indexOf("don't");
        if (verb >= 0) found.push({ id: "fix-dont", category: "error", start: verb, end: verb + 5, original: "don't", replacement: "doesn't", reason: "The form of the verb must agree with the pronoun.", meaningChange: false });
        const pair = checked.indexOf("doesn't likes");
        if (pair >= 0) found.push({ id: "pair", category: "error", start: pair, end: pair + 13, original: "doesn't likes", replacement: "doesn't like", reason: "Test grammar.", meaningChange: false });
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-dont"]);
    await h.flush();
    await h.advance(100);
    expect(input.value).toBe("I typed something. He doesn't like pizza.");
    expect(h.messages.filter((message) => message.type === "local-check").some((message) => message.text.includes("doesn't likes"))).toBe(false);
  });

  it("fixes the whole third-person negative pair when Fix all runs", async () => {
    const text = "She go home. He don't likes pizza.";
    const h = harness({
      // Like the real engine: it flags the contraction and misses the verb
      // form after that contraction is changed.
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const go = checked.indexOf("go home");
        if (go >= 0) found.push({ id: "fix-go", category: "error", start: go, end: go + 2, original: "go", replacement: "goes", reason: "Test grammar.", meaningChange: false });
        const verb = checked.indexOf("don't");
        if (verb >= 0) found.push({ id: "fix-dont", category: "error", start: verb, end: verb + 5, original: "don't", replacement: "doesn't", reason: "The form of the verb must agree with the pronoun.", meaningChange: false });
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-go", "fix-dont"]);
    await h.flush();
    await h.advance(100);
    expect(input.value).toBe("She goes home. He doesn't like pizza.");
    expect(h.messages.filter((message) => message.type === "local-check").some((message) => message.text.includes("doesn't likes"))).toBe(false);
  });

  it.each([
    ["He don't always like pizza.", "He doesn't always like pizza."],
    ["She don't sometimes eat meat.", "She doesn't sometimes eat meat."],
    ["He don't perhaps know.", "He doesn't perhaps know."],
    ["She don't nowadays cook.", "She doesn't nowadays cook."],
  ] as const)("does not expand a contraction fix over a non-verb form in %s", async (sourceText, correctedText) => {
    const text = `I typed somthing. ${sourceText}`;
    const expected = `I typed something. ${correctedText}`;
    const h = harness({
      localSuggestions: (checked) => {
        const found: Array<Record<string, unknown>> = [];
        const typo = checked.indexOf("somthing");
        if (typo >= 0) found.push({ id: "fix-somthing", category: "error", start: typo, end: typo + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false });
        const start = checked.indexOf("don't");
        if (start >= 0) found.push({
          id: "fix-dont",
          category: "error",
          start,
          end: start + 5,
          original: "don't",
          replacement: "doesn't",
          reason: "The form of the verb must agree with the pronoun.",
          meaningChange: false,
        });
        const misspelledAdverb = /\b(?:alway|sometime|perhap|nowaday)\b/u.exec(checked);
        if (misspelledAdverb) {
          const adverbStart = checked.indexOf(misspelledAdverb[0]);
          found.push({
            id: "fix-adverb",
            category: "error",
            start: adverbStart,
            end: adverbStart + misspelledAdverb[0].length,
            original: misspelledAdverb[0],
            replacement: sourceText.includes("always") ? "always" : sourceText.includes("sometimes") ? "sometimes" : sourceText.includes("perhaps") ? "perhaps" : "nowadays",
            reason: "Test spelling correction.",
            meaningChange: false,
          });
        }
        return found;
      },
    });
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-dont"]);
    await h.flush();
    await h.advance(100);

    expect(input.value).toBe(expected);
    expect(h.messages.filter((message) => message.type === "local-check").some((message) =>
      /doesn't (?:alway|sometime|perhap|nowaday)\b/u.test(message.text))).toBe(false);
  });

  it.each(["hidden", "removed"] as const)("does not schedule another Undo settle wait when the field is %s", async (stopMode) => {
    const text = "I typed somthing and definately.";
    const firstStart = text.indexOf("somthing");
    const secondStart = text.indexOf("definately");
    const h = harness({
      // Like the real checker, report only what the text it is given still contains.
      localSuggestions: (checked) => [
        { id: "fix-somthing", category: "error", start: firstStart, end: firstStart + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false },
        { id: "fix-definately", category: "error", start: secondStart, end: secondStart + 10, original: "definately", replacement: "definitely", reason: "Test correction.", meaningChange: false },
      ].filter((item) => checked.slice(item.start, item.end) === item.original),
    });
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onFixAll(["fix-somthing", "fix-definately"]);
    await h.flush();
    // Each fix re-verifies its fragment with the device checker, so the
    // second fix lands a little later than the first.
    await h.advance(900);
    await h.flush();
    expect(input.value).toBe("I typed something and definitely.");

    const beforeUndo = h.time();
    h.panel.handlers.onUndoFixAll();
    await h.flush();
    expect(h.timers.filter((timer) => !timer.cancelled && timer.at === beforeUndo + 20)).toHaveLength(1);

    if (stopMode === "hidden") {
      h.document.hidden = true;
      h.fireDocument("visibilitychange");
    } else {
      input.isConnected = false;
      h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
      await h.advance(16);
    }
    const timerCountAtStop = h.timers.length;
    await h.flush();

    expect(h.timers).toHaveLength(timerCountAtStop);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
  });

  it.each(["hidden", "removed"] as const)("does not show a toast or start a timer for a dictionary reply after the field is %s", async (stopMode) => {
    const pending = new Deferred<Message>();
    const h = harness({
      handler: (message) => message.type === "dictionary.add" ? pending.promise : undefined,
      localSuggestions: (text) => {
        const start = text.indexOf("somthing");
        return [{
          id: "fix-somthing", category: "error", start, end: start + 8,
          original: "somthing", replacement: "something", candidates: ["something"],
          reason: "Test correction.", meaningChange: false,
        }];
      },
    });
    const input = h.field("I typed somthing.");
    await h.advance(280);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onAddToDictionary("fix-somthing");
    await h.flush();
    expect(h.messages.some((message) => message.type === "dictionary.add")).toBe(true);

    if (stopMode === "hidden") {
      h.document.hidden = true;
      h.fireDocument("visibilitychange");
    } else {
      input.isConnected = false;
      h.mutate([{ type: "childList", target: h.document.documentElement, addedNodes: [], removedNodes: [input] }]);
      await h.advance(16);
    }
    const timerCountAtStop = h.timers.length;
    pending.resolve({ ok: true });
    await h.flush();

    expect(h.toasts).toHaveLength(0);
    expect(h.timers).toHaveLength(timerCountAtStop);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
  });

  it("groups a sentence rewrite into one Correct the sentence card", async () => {
    const S1 = "I want to explain you the situation.";
    const corrected = "I want to explain the situation to you.";
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "check"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [{
            id: "ai-rewrite", category: "error", start: 0, end: S1.length,
            original: S1, replacement: corrected, reason: "Grammar.", meaningChange: false,
          }],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, S1);
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions).toHaveLength(1);

    const seen: Array<{ suggestion: Message; handlers: Record<string, (...args: never[]) => unknown> }> = [];
    h.context.glossUi.showCard = (anchor: unknown, suggestion: Message, handlers: Message) => {
      seen.push({ suggestion, handlers: handlers as Record<string, (...args: never[]) => unknown> });
    };
    // Hover over "you" (offset 17, rect left 136 with geometryRects).
    h.fire("pointermove", input, { clientX: 17 * 8 + 2, clientY: 50 });
    await h.advance(16);
    expect(seen).toHaveLength(1);
    expect(seen[0].suggestion.sentenceGroup).toBe(true);
    expect(seen[0].suggestion.memberIds).toHaveLength(1);
    expect(seen[0].suggestion.replacement).toBe(corrected);

    await (seen[0].handlers.apply as () => Promise<unknown>)();
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(corrected);
  });

  it("keeps word-scale AI hunks as separate word rows instead of grouping them", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const hunk = (original: string, replacement: string) => {
      const start = S1.indexOf(original);
      return {
        id: `ai-${start}`, category: "error", start, end: start + original.length,
        original, replacement, reason: "Grammar.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "check"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [hunk("go", "went"), hunk("buyed", "bought"), hunk("a apple", "an apple")],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, S1);
    await h.advance(2500);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    const items = h.panel.model?.compactItems as Message[];
    expect(items).toHaveLength(3);
    expect(items.every((item) => item.group === false)).toBe(true);
    expect(items.map((item) => item.suggestion.replacement)).toEqual(["went", "bought", "an apple"]);
  });

  it.each(["card", "panel"] as const)("flashes the accepted sentence correction at its exact range from the %s", async (surface) => {
    const firstSentence = "First.";
    const targetSentence = "I want to explain you the situation.";
    const correctedSentence = "I want to explain the situation to you.";
    const nextSentence = "Thnks!";
    const originalText = `${firstSentence} ${targetSentence} ${nextSentence}`;
    const correctedText = `${firstSentence} ${correctedSentence} ${nextSentence}`;
    const targetStart = originalText.indexOf(targetSentence);
    // Only the reordered tail flashes: the moved "to you" in corrected text
    // (the retained period is not part of the change).
    const changedStart = targetStart + correctedSentence.indexOf("to you");
    const changedEnd = changedStart + "to you".length;
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "check") return undefined;
        // One batch carries whole sentences: answers use batch offsets.
        const text = String(message.text);
        const at = (sentence: string, original: string, replacement: string, id: string) => {
          const sentenceStart = text.indexOf(sentence);
          const start = sentenceStart + sentence.indexOf(original);
          return {
            id, category: "error", start, end: start + original.length,
            original, replacement, reason: "Grammar.", meaningChange: false,
          };
        };
        const suggestions = [
          ...(text.includes(targetSentence)
            ? [at(targetSentence, targetSentence, correctedSentence, "ai-rewrite")]
            : []),
          ...(text.includes(nextSentence) ? [at(nextSentence, "Thnks", "Thanks", "ai-thnks")] : []),
        ];
        return { ok: true, identity, textHash: "hash", contextToken: "token", suggestions };
      },
    });
    const flashes: Message[][] = [];
    const postApplyMeasurements: Array<{ snapshotText: string; start: number; end: number }> = [];
    h.context.glossUi.flashRanges = (rects: Message[]) => { flashes.push(rects); };
    const measure = h.context.glossGeometry.measure;
    const input = h.field("");
    h.context.glossGeometry.measure = (field: unknown, snapshot: Message, range: Message) => {
      if (input.value === correctedText) {
        postApplyMeasurements.push({
          snapshotText: String(snapshot.text), start: Number(range.start), end: Number(range.end),
        });
      }
      return measure(field, snapshot, range);
    };
    await h.flush();
    h.change(input, originalText);
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    const compactItems = h.panel.model?.compactItems as Message[];
    const grouped = compactItems.find((item) => item.group === true && item.suggestion.original === targetSentence);
    expect(grouped).toBeDefined();
    expect(grouped?.suggestion.sentenceStart).toBe(targetStart);

    if (surface === "panel") {
      h.panel.handlers.onApply(String(grouped?.id));
    } else {
      h.panel.close();
      const cards: Array<{ suggestion: Message; handlers: Message }> = [];
      h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
        cards.push({ suggestion, handlers });
      };
      h.fire("pointermove", input, { clientX: targetStart * 8 + 4, clientY: 50 });
      await h.advance(16);
      const card = cards.find((item) => item.suggestion.sentenceGroup === true);
      expect(card).toBeDefined();
      await (card?.handlers.apply as () => Promise<unknown>)();
    }

    await h.flush();
    expect(input.value).toBe(correctedText);
    expect(flashes).toEqual([[{
      left: changedStart * 8,
      top: 42,
      right: changedEnd * 8,
      bottom: 58,
      width: (changedEnd - changedStart) * 8,
      height: 16,
    }]]);
    expect(postApplyMeasurements).toContainEqual({
      snapshotText: correctedText, start: changedStart, end: changedEnd,
    });
  });

  describe.each(["card", "panel"] as const)("accepting from the %s", (surface) => {
    it.each([
      {
        original: "Look,owl is watching the gardn.",
        corrected: "Look, an owl is watching the garden.",
        highlighted: ["an", "garden"],
      },
      {
        original: "We goed  buyed food near the libary.",
        corrected: "We went  bought food near the library.",
        highlighted: ["went  bought", "library"],
      },
      {
        original: "This is vary interesting",
        corrected: "This is very interesting.",
        highlighted: ["very", "."],
      },
    ])("flashes only the separate changed phrases in $corrected", async ({ original, corrected, highlighted }) => {
      const prefix = "First. ";
      const h = harness({
        geometryRects: true,
        handler: (message) => {
          if (message.type !== "check") return undefined;
          // One batch carries whole sentences: answers use batch offsets.
          const text = String(message.text);
          const base = text.indexOf(original);
          const suggestions = base < 0 ? [] : [{
            id: "fix-sentence", category: "error", start: base, end: base + original.length,
            original, replacement: corrected, reason: "Grammar.", meaningChange: false,
          }];
          return {
            ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
            textHash: "hash", contextToken: "token", suggestions,
          };
        },
      });
      const flashes: Message[][] = [];
      h.context.glossUi.flashRanges = (rects: Message[]) => { flashes.push(rects); };
      const input = h.field("");
      await h.flush();
      h.change(input, prefix + original);
      await h.advance(4000);
      h.panel.openRail();
      h.panel.tab("ai");
      await h.flush();
      await h.advance(16);
      const group = (h.panel.model?.compactItems as Message[]).find((item) => item.group);
      expect(group?.suggestion.replacement).toBe(corrected);

      if (surface === "panel") {
        h.panel.handlers.onApply(group?.id);
      } else {
        h.panel.close();
        let apply: (() => void) | undefined;
        h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
          if (suggestion.sentenceGroup) apply = handlers.apply;
        };
        h.fire("pointermove", input, { clientX: (prefix.length + 2) * 8 + 4, clientY: 50 });
        await h.advance(16);
        expect(apply).toBeTypeOf("function");
        apply?.();
      }
      await h.flush();
      expect(input.value).toBe(prefix + corrected);
      expect(flashes.map((rects) => rects.map((r) => input.value.slice(r.left / 8, r.right / 8)))).toEqual([highlighted]);
    });

    it.each([
      { original: "Hello  world.", corrected: "Hello world.", before: "Hello", after: "world." },
      { original: "We are done.  ", corrected: "We are done. ", before: "We are done.", after: "" },
    ])("shows and applies a single extra space in $original", async ({ original, corrected, before, after }) => {
      const start = original.indexOf("  ");
      const h = harness({
        identity: null,
        geometryRects: true,
        localSuggestions: (value) => value === original ? [{
          id: "extra-space", category: "error", start, end: start + 2,
          original: "  ", replacement: " ", reason: "Remove the extra space.", meaningChange: false,
        }] : [],
      });
      const input = h.field(original);
      await h.advance(300);
      if (surface === "panel") {
        h.panel.openRail();
        await h.advance(16);
        const item = (h.panel.model?.compactItems as Message[]).find((row) => row.id === "extra-space");
        expect.soft(item?.suggestion).toMatchObject({ contextBefore: before, contextAfter: after });
        h.panel.handlers.onApply("extra-space");
      } else {
        let card: Message | undefined;
        let apply: (() => void) | undefined;
        h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message, handlers: Message) => {
          card = suggestion;
          apply = handlers.apply;
        };
        h.fire("pointermove", input, { clientX: start * 8 + 4, clientY: 50 });
        await h.advance(16);
        expect.soft(card).toMatchObject({ contextBefore: before, contextAfter: after });
        expect(apply).toBeTypeOf("function");
        apply?.();
      }
      await h.flush();
      expect(input.value).toBe(corrected);
    });
  });

  it("keeps a clearer sentence as its own AI item next to a sentence fix", async () => {
    const S1 = "I want to explain you the situation.";
    const C1 = "I want to explain the situation to you.";
    const S2 = "It is a fact that it was delayed.";
    const C2 = "We are late.";
    const text = `${S1} ${S2}`;
    // One batch carries whole sentences: answers use batch offsets. Only the
    // reordered rewrite groups; the clearer version stays its own AI row.
    const at = (batch: string, sentence: string, original: string, replacement: string, category: string) => {
      const sentenceStart = batch.indexOf(sentence);
      const start = sentenceStart + sentence.indexOf(original);
      return {
        id: `ai-${category}-${start}`, category, start, end: start + original.length,
        original, replacement, reason: "Reason.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "check") return undefined;
        const batch = String(message.text);
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [
            ...(batch.includes(S1) ? [at(batch, S1, S1, C1, "error")] : []),
            ...(batch.includes(S2) ? [at(batch, S2, S2, C2, "style")] : []),
          ],
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, text);
    await h.advance(2500);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    const items = h.panel.model?.compactItems as Message[];
    expect(items).toHaveLength(2);
    // The sentence rewrite of the first sentence is one correction...
    expect(items[0].group).toBe(true);
    expect(h.context.GlossWriting.itemKind(items[0])).toBe("correction");
    // ...and the clearer version of the other sentence is an AI item.
    expect(items[1].group).toBe(false);
    expect(h.context.GlossWriting.itemKind(items[1])).toBe("ai");
    expect(h.context.GlossWriting.kindCounters(items)).toEqual([
      { kind: "correction", count: 1 }, { kind: "ai", count: 1 },
    ]);
  });

  it("tints the sentence after its card opens, so opening the card does not clear the tint", async () => {
    const S1 = "I want to explain you the situation.";
    const C1 = "I want to explain the situation to you.";
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "check"
        ? {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [{
            id: "ai-rewrite", category: "error", start: 0, end: S1.length,
            original: S1, replacement: C1, reason: "Grammar.", meaningChange: false,
          }],
        }
        : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, S1);
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    h.panel.close();
    const calls: string[] = [];
    let tint: unknown = null;
    // Like the real card, opening one first clears the previous card's tint.
    h.context.glossUi.showCard = () => {
      calls.push("card");
      tint = null;
    };
    h.context.glossUi.showSentenceHighlight = (rects: unknown) => {
      calls.push("tint");
      tint = rects;
    };
    h.fire("pointermove", input, { clientX: 34, clientY: 50 });
    await h.advance(16);
    expect(calls).toEqual(["card", "tint"]);
    expect(Array.isArray(tint) && tint.length > 0).toBe(true);
  });

  it("withdraws overlapped local guesses on AI sentence hunks; compact accept-all reproduces the corrected text", async () => {
    const S1 = "She go to work yesterday and buyed a apple.";
    const S2 = "I want to explain you the situation.";
    const S3 = "Their is many reasons why we should of left earlier.";
    const FULL = `${S1} ${S2} ${S3}`;
    const C1 = "She went to work yesterday and bought an apple.";
    const C2 = "I want to explain the situation to you.";
    const C3 = "There are many reasons why we should have left earlier.";
    // The instant local checker: five word guesses, two of them wrong in
    // context (go->goes leaves tense broken, Their->There leaves "is many").
    const localPairs: Array<[string, string]> = [
      ["go", "goes"],
      ["buyed", "bought"],
      ["a apple", "an apple"],
      ["Their", "There"],
      ["should of", "should've"],
    ];
    // The model answers whatever of its known fixes the current batch text
    // still contains, so a partially fixed field keeps its remaining rows.
    const modelPairs: Array<[string, string]> = [
      ["go", "went"],
      ["buyed a", "bought an"],
      ["explain you the situation", "explain the situation to you"],
      ["Their is", "There are"],
      ["should of", "should have"],
    ];
    const h = harness({
      geometryRects: true,
      localSuggestions: (text) => localPairs.flatMap(([original, replacement], index) => {
        const start = text.indexOf(original);
        return start < 0 ? [] : [{
          id: `local-${index}`, category: "error", start, end: start + original.length,
          original, replacement, reason: "Local guess.", meaningChange: false,
        }];
      }),
      handler: (message) => {
        if (message.type !== "check") return undefined;
        const batch = String(message.text);
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: modelPairs.flatMap(([original, replacement]) => {
            const start = batch.indexOf(original);
            return start < 0 ? [] : [{
              id: `ai-${start}`, category: "error", start, end: start + original.length,
              original, replacement, reason: "Grammar.", meaningChange: false,
            }];
          }),
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, FULL);
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    await h.advance(16);

    const compact = () => h.panel.model?.compactItems as Message[];
    // Word-scale model fixes stay word rows; only the reordered rewrite groups.
    expect(compact()).toHaveLength(5);
    expect(compact().filter((item: Message) => item.group === true)).toHaveLength(1);
    expect(compact().map((item: Message) => item.suggestion.replacement)).toEqual(
      ["went", "bought an", C2, "There are", "should have"]);

    h.panel.tab("checks");
    await h.flush();
    await h.advance(16);
    // Every local guess overlapped an AI hunk, so none survive on this text.
    expect(h.panel.model?.suggestions).toEqual([]);
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // A later local re-run must not re-add overlapped guesses while AI hunks stay open.
    h.change(input, `${FULL} `);
    await h.advance(280);
    await h.flush();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(compact()).toHaveLength(5);
    expect(JSON.stringify(h.panel.model)).not.toContain("goes");
    h.change(input, FULL);
    await h.advance(280);
    await h.flush();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);

    // Accept-all from the last row keeps earlier offsets valid: every batch
    // re-answers the sentences it still finds, so rows survive one by one.
    for (let guard = 0; guard < 8 && compact().length > 0; guard += 1) {
      const next = [...compact()]
        .sort((left: Message, right: Message) => right.suggestion.start - left.suggestion.start)[0];
      h.panel.handlers.onApply(next.id);
      await h.flush();
      await h.advance(2520);
      await h.flush();
    }
    expect(input.value).toBe(`${C1} ${C2} ${C3}`);
    expect(compact()).toHaveLength(0);
  });

  it("previews the compact item sentence and clears the highlight on close", async () => {
    const highlights: Array<unknown> = [];
    let cleared = 0;
    const h = harness({
      geometryRects: true,
      handler: (message) => message.type === "check" ? {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
        textHash: "text-hash", contextToken: "context-token",
        suggestions: [{ id: "ai-preview", category: "error", start: 0, end: 1,
          original: String(message.text).slice(0, 1), replacement: "W", meaningChange: false }],
      } : undefined,
    });
    h.context.glossUi.showSentenceHighlight = (rect: unknown) => { highlights.push(rect); };
    h.context.glossUi.hideSentenceHighlight = () => { cleared += 1; };
    const input = h.field("");
    await h.flush();
    h.change(input, "A typed sentence.");
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const item = (h.panel.model?.compactItems as Message[])?.[0];
    expect(item).toBeDefined();
    h.panel.handlers.onCompactPreview(item.id);
    expect(highlights).toHaveLength(1);
    expect(highlights[0]).toMatchObject([{ top: 42, bottom: 58 }]);
    h.panel.handlers.onCompactPreview(null);
    expect(cleared).toBe(1);
    h.panel.handlers.onCompactPreview(item.id);
    h.panel.close();
    // Closing clears the highlight without recording any learner decision.
    expect(cleared).toBe(2);
    expect(h.messages.some((message) => message.type === "decide")).toBe(false);
  });
});

describe("window decisions and Undo", () => {
  const text = "I typed somthing here.";
  const start = text.indexOf("somthing");
  const fixed = "I typed something here.";
  function withFinding() {
    return harness({
      geometryRects: true,
      localSuggestions: (checked) => [
        { id: "fix-somthing", category: "error", start, end: start + 8, original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false },
      ].filter((item) => checked.slice(item.start, item.end) === item.original),
    });
  }
  const ids = (h: ReturnType<typeof harness>) => (h.panel.model?.compactItems ?? []).map((item: Message) => item.id);

  it("shows a whole rewrite beside a correction and undoes it without asking the model again", async () => {
    const original = "Due to the fact that the parts was late, we did not start.";
    const replacement = "The parts were late, so we did not start.";
    const mistake = original.indexOf("was");
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked) => checked === original ? [
        { id: "fix-was", category: "error", start: mistake, end: mistake + 3, original: "was", replacement: "were", reason: "Use a plural verb.", meaningChange: false },
      ] : [],
      handler: (message) => message.type === "check" && !message.cacheOnly ? {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
        textHash: "fixture-hash", contextToken: "fixture-context",
        suggestions: [{ id: "rewrite", source: "ai", category: "style", start: 0, end: original.length,
          original, replacement, reason: "Use a shorter reason clause.", meaningChange: false, meaning: null }],
      } : undefined,
    });
    const input = h.field("");
    h.change(input, original);
    await h.advance(3_000);
    h.panel.openRail();
    await h.advance(16);
    const rows = h.panel.model?.compactItems ?? [];
    expect(rows.map((row: Message) => row.suggestion.category)).toEqual(["error", "style"]);
    const rewrite = rows[1];
    expect(rewrite.suggestion).toMatchObject({ clarityRewrite: true, replacement });
    const checks = () => h.messages.filter((message) => message.type === "check" && !message.cacheOnly).length;
    const sent = checks();
    h.panel.handlers.onApply(rewrite.id);
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(replacement);
    expect(h.panel.model?.compactItems).toEqual([]);
    expect(h.panel.model?.lastAction).toEqual({ kind: "fixed", count: 1 });
    h.panel.handlers.onUndo();
    await h.advance(400);
    expect(input.value).toBe(original);
    expect(h.panel.model?.compactItems.map((row: Message) => row.suggestion.category)).toEqual(["error", "style"]);
    expect(checks()).toBe(sent);
  });

  it("offers one Undo after an Accept and writes the original words back", async () => {
    const h = withFinding();
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    expect(h.panel.model?.lastAction).toBeNull();

    h.panel.handlers.onApply("fix-somthing");
    await h.flush();
    expect(input.value).toBe(fixed);
    await h.advance(16);
    expect(h.panel.model?.lastAction).toEqual({ kind: "fixed", count: 1 });

    h.panel.handlers.onUndo();
    await h.advance(400);
    expect(input.value).toBe(text);
    expect(h.panel.model?.lastAction).toBeNull();
  });

  it("offers one Undo after a Dismiss and brings the suggestion back", async () => {
    const h = withFinding();
    h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    expect(ids(h)).toContain("fix-somthing");

    h.panel.handlers.onDismiss("fix-somthing");
    await h.advance(16);
    expect(ids(h)).not.toContain("fix-somthing");
    expect(h.panel.model?.lastAction).toEqual({ kind: "dismissed", count: 1 });
    expect(h.panel.model?.dismissedAll.map((item: Message) => item.id)).toEqual(["fix-somthing"]);

    h.panel.handlers.onUndo();
    await h.advance(16);
    expect(ids(h)).toContain("fix-somthing");
    expect(h.panel.model?.lastAction).toBeNull();
  });

  it("drops the Undo line once the learner types or after a while", async () => {
    const h = withFinding();
    const input = h.field(text);
    await h.advance(2520);
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onDismiss("fix-somthing");
    await h.advance(16);
    expect(h.panel.model?.lastAction?.kind).toBe("dismissed");
    h.change(input, `${text} More`);
    await h.advance(16);
    expect(h.panel.model?.lastAction).toBeNull();

    const later = withFinding();
    later.field(text);
    await later.advance(2520);
    later.panel.openRail();
    await later.advance(16);
    later.panel.handlers.onApply("fix-somthing");
    await later.flush();
    await later.advance(16);
    expect(later.panel.model?.lastAction?.kind).toBe("fixed");
    await later.advance(10_100);
    expect(later.panel.model?.lastAction).toBeNull();
  });

  it("shows a sentence being checked as scanning with nothing to accept yet", async () => {
    const pending = new Deferred<Message>();
    const sentence = "Their is many reasons.";
    const h = harness({
      geometryRects: true,
      handler: (message) => (message.type === "check" ? pending.promise : undefined),
    });
    const cards: Array<{ suggestion: Message; handlers: Record<string, unknown> }> = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, unknown>) => {
      cards.push({ suggestion, handlers });
    };
    const input = h.field("");
    await h.flush();
    h.change(input, sentence);
    await h.advance(3000);
    await h.advance(16);
    expect(h.messages.some((message) => message.type === "check")).toBe(true);
    // The one shared batch is in flight: the badge scans, but no rows exist yet.
    expect(h.panel.model?.scanning).toBe(true);
    expect(h.panel.model?.compactItems ?? []).toEqual([]);

    h.fire("pointermove", input, { clientX: 40, clientY: 50 });
    await h.advance(16);
    // While the batch is in flight the card names the checking sentence and
    // offers no actions.
    const card = cards.at(-1);
    expect(card?.suggestion.checking).toBe(true);
    expect(card?.handlers.apply).toBeUndefined();
    expect(card?.handlers.dismiss).toBeUndefined();

    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{ id: "ai-their", category: "error", start: 0, end: 8,
        original: "Their is", replacement: "There are", reason: "Grammar.", meaningChange: false }],
    });
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.scanning).toBe(false);
    expect((h.panel.model?.compactItems as Message[])?.map((item) => String(item.id))).toEqual(
      expect.arrayContaining([expect.stringContaining("ai-their")]));
    expect((h.panel.model?.compactItems as Message[]) ?? []).toHaveLength(1);
  });

  describe("the open card when the AI answer lands", () => {
    const text = "We went out and buyed a apple.";
    const start = text.indexOf("buyed");
    const fix = (id: string, original: string, replacement: string) => {
      const at = text.indexOf(original);
      return { id, category: "error", start: at, end: at + original.length, original, replacement, reason: "Grammar.", meaningChange: false };
    };

    async function openDeviceCard(pointerStays = true) {
      const answer = new Deferred<Message>();
      const h = harness({
        geometryRects: true,
        localSuggestions: (checked) => (checked === text ? [fix("local-buyed", "buyed", "bought")] : []),
        handler: (message) => (message.type === "check" && !message.memoryOnly ? answer.promise : undefined),
      });
      let card: { suggestion: Message; handlers: Record<string, (...args: unknown[]) => unknown> } | null = null;
      h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, () => unknown>) => {
        card = { suggestion, handlers };
      };
      h.context.glossUi.hideCard = () => { card = null; };
      const shown = () => card as { suggestion: Message; handlers: Record<string, (...args: unknown[]) => unknown> } | null;
      const input = h.field("");
      await h.flush();
      h.change(input, text);
      await h.advance(3000);
      await h.advance(16);
      h.fire("pointermove", input, { clientX: start * 8 + 4, clientY: 50 });
      await h.advance(16);
      expect(shown()?.suggestion.replacement).toBe("bought");
      if (!pointerStays) h.fire("pointermove", input, { clientX: 900, clientY: 500 });
      await h.advance(16);
      const land = async (suggestions: Message[]) => {
        answer.resolve({
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token", suggestions,
        });
        await h.flush();
        await h.advance(16);
      };
      return { h, input, shown, land };
    }

    it("goes on with the wider AI correction under a still pointer", async () => {
      const { h, shown, land } = await openDeviceCard();
      await land([fix("ai-buyed", "buyed a", "bought an")]);
      expect(shown()?.suggestion.replacement).toBe("bought an");

      // Dismiss is the end of the card.
      shown()?.handlers.dismiss();
      await h.advance(16);
      await h.advance(16);
      expect(shown()).toBeNull();
    });

    it("closes when the pointer has left the word", async () => {
      const { shown, land } = await openDeviceCard(false);
      await land([fix("ai-buyed", "buyed a", "bought an")]);
      expect(shown()).toBeNull();
    });

    it("closes when the person changed the text under it", async () => {
      const { h, input, shown } = await openDeviceCard();
      h.change(input, "We went out and bought an apple.");
      await h.advance(3000);
      await h.advance(16);
      expect(shown()).toBeNull();
    });
  });

  it("keeps an AI fix from being accepted while its sentence is checked again", async () => {
    const pending = new Deferred<Message>();
    let batches = 0;
    const goFix = (text: string) => {
      const start = text.indexOf("go");
      return {
        id: "ai-go", category: "error", start, end: start + 2,
        original: "go", replacement: "went", reason: "Grammar.", meaningChange: false,
      };
    };
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "check") return undefined;
        batches += 1;
        if (batches > 1) return pending.promise;
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [goFix(String(message.text))],
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work.");
    await h.advance(3000);
    await h.advance(16);
    const first = h.panel.model?.compactItems as Message[];
    expect(first).toHaveLength(1);
    expect(first[0].suggestion.checking).not.toBe(true);
    const firstId = String(first[0].id);

    // The sentence changes elsewhere: its AI check runs again.
    h.change(input, "She go to work today.");
    await h.advance(3000);
    await h.advance(16);
    expect(batches).toBe(2);
    // The old sentence no longer matches the field: no stale fix is shown,
    // and the old row id cannot write.
    expect(h.panel.model?.compactItems ?? []).toEqual([]);
    (h.panel.handlers?.onApply as (id: string) => void)(firstId);
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She go to work today.");

    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [goFix("She go to work today.")],
    });
    await h.flush();
    await h.advance(16);
    const items = h.panel.model?.compactItems as Message[];
    expect(items).toHaveLength(1);
    (h.panel.handlers?.onApply as (id: string) => void)(String(items[0].id));
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She went to work today.");
  });

  // One whole-sentence rewrite per batch: the second check of that sentence
  // answers later, so the grouped fix appears only once its batch arrives.
  function groupedRecheck() {
    const pending = new Deferred<Message>();
    const batches: string[] = [];
    const correctedFor = (text: string) => text.replace("go", "went").replace("buy", "bought");
    const answer = (text: string) => ({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-rewrite", category: "error", start: 0, end: text.length,
        original: text, replacement: correctedFor(text), reason: "Grammar.", meaningChange: false,
      }],
    });
    const h = harness({
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "check") return undefined;
        batches.push(String(message.text));
        return batches.length > 1 ? pending.promise : answer(String(message.text));
      },
    });
    return { h, pending, batches, answer };
  }

  it("keeps a grouped AI sentence fix from being accepted while its sentence is checked again", async () => {
    const { h, pending, batches, answer } = groupedRecheck();
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work and buy an apple.");
    await h.advance(3000);
    await h.advance(16);
    const before = (h.panel.model?.compactItems as Message[]).find((item) => item.group === true);
    expect(before?.suggestion.memberIds).toHaveLength(1);
    expect(before?.suggestion.checking).not.toBe(true);
    const beforeId = String(before?.id);

    // The sentence changes elsewhere: its AI check runs again.
    h.change(input, "She go to work and buy an apple today.");
    await h.advance(3000);
    await h.advance(16);
    expect(batches).toHaveLength(2);
    // The old sentence no longer matches the field: nothing is shown and the
    // old row id cannot write, including a click that began before the check.
    expect(h.panel.model?.compactItems ?? []).toEqual([]);
    h.panel.handlers.onApply(beforeId);
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She go to work and buy an apple today.");
    expect(h.panel.model?.lastAction).toBeNull();

    // Once the answer arrives the same fix can be accepted.
    pending.resolve(answer(batches[1]) as Message);
    await h.flush();
    await h.advance(16);
    const confirmed = (h.panel.model?.compactItems as Message[]).find((item) => item.group === true);
    expect(confirmed?.suggestion.checking).not.toBe(true);
    h.panel.handlers.onApply(String(confirmed?.id));
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("She went to work and bought an apple today.");
  });

  it("keeps a card opened during the new check from writing a grouped AI fix", async () => {
    const { h, batches } = groupedRecheck();
    const cards: Array<{ suggestion: Message; handlers: Record<string, unknown> }> = [];
    h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Record<string, unknown>) => {
      cards.push({ suggestion, handlers });
    };
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to work and buy an apple.");
    await h.advance(3000);
    await h.advance(16);
    h.change(input, "She go to work and buy an apple today.");
    await h.advance(3000);
    await h.advance(16);
    expect(batches).toHaveLength(2);

    // Hover over "go" (offset 4, rect left 32 with geometryRects): while the
    // new batch is in flight the card names the checking sentence and offers
    // no actions, so even a saved handler cannot write.
    h.fire("pointermove", input, { clientX: 34, clientY: 50 });
    await h.advance(16);
    const card = cards.at(-1);
    expect(card?.suggestion.checking).toBe(true);
    expect(card?.handlers.apply).toBeUndefined();
    expect(input.value).toBe("She go to work and buy an apple today.");
  });

});

describe("daily words have no floating overlays", () => {
  it("badge hover never shows a floating words tooltip, including across an identity change", async () => {
    const h = harness({ todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    h.field("");
    await h.flush();
    // The panel no longer wires any widget hover hookup: nothing can pop up.
    expect(h.panel.handlers.onWidgetHover).toBeUndefined();
    expect(h.todayTips).toEqual([]);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();

    expect(h.panel.handlers.onWidgetHover).toBeUndefined();
    expect(h.todayTips).toEqual([]);
  });

  it("typing never shows a floating daily reminder, including across an identity change", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    expect(h.reminders).toEqual([]);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.setIdentity({ learnerId: "learner-b", origin: "https://gloss.test" });
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();

    expect(h.reminders).toEqual([]);
  });

  it("suspending the page leaves no floating daily overlay behind", async () => {
    const h = harness({ todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    h.field("");
    await h.flush();
    // No widget hover hookup exists, so nothing can pop up in the first place.
    expect(h.panel.handlers.onWidgetHover).toBeUndefined();
    expect(h.todayTips).toEqual([]);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.todayTips).toEqual([]);
  });

  it("typing in a long-form field reports own use without any floating reminder", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toHaveLength(0);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    expect(h.reminders).toEqual([]);
  });

  it("disabling extension checks leaves no floating daily overlay behind", async () => {
    const h = harness({ fieldKind: "textarea", todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }] });
    const input = h.field("");
    await h.flush();
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toHaveLength(0);

    h.controller.setEnabled(false, h.send);
    expect(h.reminders).toEqual([]);
  });

  it("a delayed words fetch after suspension still shows no floating reminder", async () => {
    const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
    const h = harness({
      fieldKind: "textarea",
      todayWords: [{ id: "private-a", text: "privateword", reason: "Learner A saved this word", usedToday: false }],
    });
    const input = h.field("");
    await h.flush();
    const storageRead = new Deferred<Message>();
    h.context.GlossExtensionApi = {
      api: { storage: { local: { get: () => storageRead.promise, set: async () => undefined } } },
    };
    h.change(input, "A new paragraph starts here.");
    await h.flush();
    expect(h.reminders).toEqual([]);

    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    const status = new Deferred<Message>();
    h.setHandler((message) => message.type === "status" ? status.promise : undefined);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.flush();
    storageRead.resolve({});
    await h.flush();
    expect(h.reminders).toEqual([]);

    status.resolve({ ok: true, identity });
    await h.flush();
    expect(h.reminders).toEqual([]);
  });

});

describe("stale sentence replies", () => {
  it("drops the reply when typing extends the flagged prefix (Very interest -> interesting.ing)", async () => {
    const pending = new Deferred<Message>();
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => (message.type === "check" ? pending.promise : undefined),
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Very interest here");
    await h.advance(4000);
    await h.flush();
    await h.advance(16);
    const checked = h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    expect(checked).toHaveLength(1);
    expect(checked[0].text).toBe("Very interest here");
    expect(checked[0].sentences).toEqual(["Very interest here"]);
    // Trusted typing continues while the reply is in flight: the old batch
    // sentence "Very interest here" no longer matches the current first sentence.
    h.change(input, "Very interesting here. Thnks a lot!");
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-interest", category: "error", start: 5, end: 13,
        original: "interest", replacement: "interesting.", reason: "Spelling.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe("Very interesting here. Thnks a lot!");
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions ?? []).toEqual([]);
  });

  it.each([
    { name: "suffix punctuation", before: "Very interest here", after: "Very interest here!" },
    { name: "last-word extension", before: "I like appl now", after: "I like apple now" },
    { name: "repeated suffix", before: "Very very very", after: "Very very very very" },
  ])("drops a stale reply for $name", async ({ before, after }) => {
    const pending = new Deferred<Message>();
    let checkedText: unknown;
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => {
        if (message.type !== "check") return undefined;
        checkedText = message.text;
        return pending.promise;
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, before);
    await h.advance(4000);
    await h.flush();
    await h.advance(16);
    // Every case must really execute: the batch sentence is checked once.
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)).toHaveLength(1);
    expect(checkedText).toBe(before);
    const batchText = String(checkedText);
    h.change(input, after);
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-stale", category: "error", start: 0, end: batchText.length,
        original: batchText, replacement: `${batchText}!`, reason: "Stale.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    expect(input.value).toBe(after);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(h.panel.model?.suggestions ?? []).toEqual([]);
  });

  it("keeps the earlier sentence fix and accepts a fresh check once the next sentence is complete", async () => {
    const pending = new Deferred<Message>();
    const seen: unknown[] = [];
    const h = harness({
      fieldKind: "textarea",
      handler: (message) => {
        if (message.type !== "check") return undefined;
        seen.push(String(message.text));
        // The whole batch stays in flight while the user keeps typing.
        return pending.promise;
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go home. I read book");
    await h.advance(2500);
    await h.flush();
    await h.advance(16);
    expect(seen.some((text) => String(text).includes("She go home."))).toBe(true);
    // The user finishes the second sentence while the first batch is pending;
    // the reply answers the old batch and only its still-valid hunk survives.
    h.change(input, "She go home. I read books");
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-go", category: "error", start: 4, end: 6,
        original: "go", replacement: "went", reason: "Grammar.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    // The stale sentence has no answer, but the earlier sentence fix survives.
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    const replacements = (h.panel.model?.suggestions as Message[] | undefined ?? []).map((item) => item.replacement);
    expect(replacements).toContain("went");
    // Typing a new next sentence lets the completed sentence be checked again.
    h.change(input, "She go home. I read books. Thnks!");
    await h.advance(2500);
    await h.flush();
    await h.advance(16);
    expect(seen.some((text) => String(text).includes("I read books."))).toBe(true);
  });

  it("accepts a valid reply for a complete sentence when a new next sentence is appended", async () => {
    const pending = new Deferred<Message>();
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      handler: (message) => (message.type === "check" ? pending.promise : undefined),
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Their is many reasons.");
    await h.advance(2500);
    await h.flush();
    await h.advance(16);
    const checked = h.messages.filter((message) => message.type === "check");
    expect(checked).toHaveLength(1);
    expect(checked[0].text).toBe("Their is many reasons.");
    // Appending a NEW next sentence leaves the checked sentence complete
    // with the same start, end and text: the reply must still be accepted.
    h.change(input, "Their is many reasons. And more.");
    pending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-their", category: "error", start: 0, end: 5,
        original: "Their", replacement: "There", reason: "Grammar.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(16);
    // Compact items are tab-independent; the AI fix must be there.
    const items = (h.panel.model?.compactItems as Message[] | undefined ?? []);
    const fix = items.find((item) => item.suggestion?.replacement === "There")?.suggestion as Message;
    expect(fix?.replacement).toBe("There");
    // Accept writes exactly the preview.
    const preview = input.value.slice(0, fix.start) + fix.replacement + input.value.slice(fix.end);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    (h.panel.handlers?.onApply as (id: string) => void)(String(fix.id));
    await h.flush();
    expect(input.value).toBe(preview);
    expect(input.value).toBe("There is many reasons. And more.");
  });

  it("owner sentence: stale first-sentence hunk dropped, fresh Thanks kept and applied exactly", async () => {
    const stalePending = new Deferred<Message>();
    const seen: unknown[] = [];
    const h = harness({
      fieldKind: "textarea",
      geometryRects: true,
      handler: (message) => {
        if (message.type !== "check") return undefined;
        const batch = String(message.text);
        seen.push(batch);
        if (batch === "Very interest here") return stalePending.promise;
        if (!batch.includes("Thnks a lot!")) {
          return {
            ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
            textHash: "clean-hash", contextToken: "clean-token", suggestions: [],
          };
        }
        // One batch carries whole sentences: answers use batch offsets.
        const start = batch.indexOf("Thnks");
        return {
          ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
          textHash: "hash", contextToken: "token",
          suggestions: [{
            id: "ai-thnks", category: "error", start, end: start + 5,
            original: "Thnks", replacement: "Thanks", reason: "Spelling.", meaningChange: false,
          }],
        };
      },
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "Very interest here");
    await h.advance(4000);
    await h.flush();
    await h.advance(16);
    expect(seen.some((text) => String(text).includes("Very interest here"))).toBe(true);
    // The suffix is typed while the first reply is still in flight: resolving
    // it now makes it stale, and the next batch answers the fresh text.
    h.change(input, "Very interesting here. Thnks a lot!");
    stalePending.resolve({
      ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" },
      textHash: "hash", contextToken: "token",
      suggestions: [{
        id: "ai-interest", category: "error", start: 5, end: 13,
        original: "interest", replacement: "interesting.", reason: "Spelling.", meaningChange: false,
      }],
    });
    await h.flush();
    await h.advance(2500);
    h.panel.openRail();
    h.panel.tab("ai");
    await h.flush();
    await h.advance(16);
    expect(seen.some((text) => String(text).includes("Thnks a lot!"))).toBe(true);
    // No card may open over the first sentence once the stale hunk is gone.
    // On the buggy build the hover opens the grouped correction card whose
    // replacement is the duplicated "Very interesting.ing.".
    const cards: Array<{ suggestion: Message }> = [];
    h.context.glossUi.showCard = (_anchor: unknown, suggestion: Message) => {
      cards.push({ suggestion });
    };
    h.fire("pointermove", input, { clientX: 66, clientY: 50 });
    await h.advance(16);
    expect(cards).toHaveLength(0);
    const suggestions = (h.panel.model?.suggestions as Message[] | undefined ?? []);
    const replacements = suggestions.map((item) => item.replacement);
    expect(replacements).toContain("Thanks");
    expect(replacements).not.toContain("interesting.");
    // Accepting Thanks writes exactly the preview.
    const thanks = suggestions.find((item) => item.replacement === "Thanks") as Message;
    const preview = input.value.slice(0, thanks.start) + thanks.replacement + input.value.slice(thanks.end);
    (h.panel.handlers?.onApply as (id: string) => void)(String(thanks.id));
    await h.flush();
    expect(input.value).toBe(preview);
    expect(input.value).toBe("Very interesting here. Thanks a lot!");
  });
});

describe("memory lookup and pauses", () => {
  const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
  const modelChecks = (h: ReturnType<typeof harness>) => h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
  // Lookups that reach the server; a cache-only question stays in the browser.
  const memoryChecks = (h: ReturnType<typeof harness>) => h.messages.filter((message) => message.type === "check" && message.memoryOnly && !message.cacheOnly);
  const unknownAll = (message: Message) => ({
    ok: true, identity, textHash: "memory-hash", contextToken: `memory-${message.fieldId}`,
    suggestions: [], unknown: message.sentences.map((_: unknown, index: number) => index),
  });

  it("never sends a check or a memory lookup when focus moves between fields without an edit", async () => {
    let memoryRequests = 0;
    const h = harness({ handler: (message) => {
      if (message.type !== "check" || !message.memoryOnly) return undefined;
      memoryRequests += 1;
      return unknownAll(message);
    } });
    const first = h.field("First sentence here.");
    await h.flush();
    const second = h.field("Second sentence here.");
    await h.flush();
    h.focus(first);
    await h.flush();
    h.focus(second);
    await h.flush();
    h.focus(first);
    await h.flush();
    await h.advance(10_000);
    expect(modelChecks(h)).toHaveLength(0);
    expect(memoryRequests).toBe(0);
  });

  it("never sends a short sentence to the model", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "Too short.");
    await h.advance(5000);
    expect(modelChecks(h)).toHaveLength(0);
  });

  it("sends the changed sentence of a long prefilled field, and the rest in back-to-back batches only on request", async () => {
    const h = harness({ handler: (message) => message.type === "check" && message.memoryOnly ? unknownAll(message) : undefined });
    const sentences = Array.from({ length: 12 }, (_, index) => `Sentence number ${index} is here.`);
    const input = h.field(sentences.join(" "));
    await h.flush();
    await h.advance(10_000);
    expect(modelChecks(h)).toHaveLength(0);
    expect(memoryChecks(h)).toHaveLength(0);
    const edited = `${sentences.slice(0, 11).join(" ")} Sentence number 11 is here!`;
    h.change(input, edited);
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h).map((message) => message.sentences)).toEqual([["Sentence number 11 is here!"]]);
    h.panel.handlers.onCheckAll();
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h).slice(1).map((message) => message.sentences)).toEqual([sentences.slice(0, 8), sentences.slice(8, 11)]);
  });

  it("retries only unanswered sentences without fresh", async () => {
    let modelCall = 0;
    const h = harness({ handler: (message) => {
      if (message.type !== "check" || message.memoryOnly) return undefined;
      modelCall += 1;
      if (modelCall === 1) return { ok: true, identity, textHash: "hash", contextToken: "token", suggestions: [] };
      if (modelCall === 2) return { ok: false, error: "unavailable" };
      return { ok: true, identity, textHash: "hash", contextToken: "token", suggestions: [] };
    } });
    const input = h.field("");
    await h.flush();
    h.change(input, "First sentence here.");
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(1);
    h.change(input, "First sentence here. Second sentence here. Third sentence here.");
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(2);
    expect(modelChecks(h)[1].sentences).toEqual(["Second sentence here.", "Third sentence here."]);
    await h.advance(16);
    h.panel.openRail();
    await h.flush();
    await h.advance(16);
    h.panel.handlers.onStatusAction();
    await h.flush();
    await h.advance(16);
    expect(modelChecks(h)).toHaveLength(3);
    expect(modelChecks(h)[2].sentences).toEqual(["Second sentence here.", "Third sentence here."]);
    expect(modelChecks(h)[2].fresh).toBeUndefined();
  });

  it("shows a known memory answer for a changed sentence on return, while the provider asks to wait", async () => {
    const h = harness({ handler: (message) => {
      if (message.type !== "check") return undefined;
      if (!message.memoryOnly) return { ok: false, error: "rate_limited", retryAt: h.time() + 600_000, task: "writing", fallbackConfigured: false };
      return {
        ok: true, identity, textHash: "memory-hash", contextToken: "memory-token",
        suggestions: [{
          id: "memory-fix", category: "error", start: 0, end: 5,
          original: "Third", replacement: "3rd", reason: "Memory fix.", meaningChange: false,
        }],
        unknown: [],
      };
    } });
    const input = h.field("First sentence here. Second sentence here.");
    await h.flush();
    h.change(input, "First sentence here. Second sentence here. Third sentence here.");
    h.document.activeElement = null;
    h.fire("focusout", input);
    await h.advance(5000);
    h.focus(input);
    await h.advance(16);
    await h.advance(16);
    expect(memoryChecks(h)).toHaveLength(1);
    expect(memoryChecks(h)[0].sentences).toEqual(["Third sentence here."]);
    expect(memoryChecks(h)[0].text).toBeUndefined();
    expect(h.panel.model?.compactItems?.map((row: Message) => row.suggestion?.replacement)).toContain("3rd");
    await h.advance(200_000);
    expect(memoryChecks(h)).toHaveLength(1);
    expect(modelChecks(h)).toHaveLength(1);
  });

  it("a fresh controller sends nothing for a field it finds filled in and says how to check it", async () => {
    const h = harness();
    h.field("First sentence here. Second sentence here. Third sentence here.");
    await h.advance(10_000);
    expect(memoryChecks(h)).toHaveLength(0);
    expect(modelChecks(h)).toHaveLength(0);
    expect(h.panel.model?.notChecked).toBe("gloss checks only what you change.");
    expect(h.panel.model?.waiting).toBe(false);
  });

  it("opens and closes the panel repeatedly without extra lookups, model calls or busy state", async () => {
    const h = harness({ handler: (message) => {
      if (message.type !== "check" || !message.memoryOnly) return undefined;
      return { ok: true, identity, textHash: "memory-hash", contextToken: "memory-token", suggestions: [], unknown: [0, 1] };
    } });
    h.field("First sentence here. Second sentence here.");
    await h.flush();
    expect(memoryChecks(h)).toHaveLength(0);
    const statusBefore = h.messages.filter((message) => message.type === "status").length;
    for (let index = 0; index < 3; index += 1) {
      h.panel.openRail();
      await h.flush();
      await h.advance(16);
      expect(h.panel.model?.scanning).toBe(false);
      h.panel.close();
      await h.flush();
    }
    expect(h.messages.filter((message) => message.type === "status").length - statusBefore).toBe(3);
    expect(memoryChecks(h)).toHaveLength(0);
    expect(modelChecks(h)).toHaveLength(0);
  });

  it("the first edit of a filled-in field sends the changed sentence once after the pause and nothing more", async () => {
    const h = harness();
    const input = h.field("She go to school. My brother have two cats.");
    await h.flush();
    expect(memoryChecks(h)).toHaveLength(0);
    h.change(input, "She go to schools. My brother have two cats.");
    await h.advance(CHECK_PAUSE_MS - 1);
    expect(modelChecks(h)).toHaveLength(0);
    await h.advance(1);
    await h.flush();
    expect(modelChecks(h).map((message) => message.sentences)).toEqual([["She go to schools."]]);
    await h.advance(3500);
    expect(modelChecks(h)).toHaveLength(1);
    h.change(input, "She go to school now. My brother have two cats.");
    await h.advance(5000);
    expect(modelChecks(h)).toHaveLength(2);
    expect(modelChecks(h)[1].sentences).toEqual(["She go to school now."]);
  });

  it("moving the caret only sends no model check and no extra proofread HTTP", async () => {
    const h = harness({ handler: (message) => message.type === "check" && message.memoryOnly ? unknownAll(message) : undefined });
    const input = h.field("First sentence here. Second sentence here.");
    await h.flush();
    expect(memoryChecks(h)).toHaveLength(0);
    input.selectionStart = 3;
    input.selectionEnd = 3;
    h.fire("keydown", input, { key: "ArrowRight", isTrusted: true });
    input.selectionStart = 20;
    input.selectionEnd = 20;
    h.fire("keydown", input, { key: "ArrowLeft", isTrusted: true });
    h.fire("click", input, { isTrusted: true });
    await h.advance(10_000);
    expect(modelChecks(h)).toHaveLength(0);
    expect(memoryChecks(h)).toHaveLength(0);
  });

  it("hiding and showing the tab without an edit sends no model check and no extra proofread HTTP", async () => {
    const h = harness({ handler: (message) => message.type === "check" && message.memoryOnly ? unknownAll(message) : undefined });
    h.field("First sentence here. Second sentence here.");
    await h.flush();
    expect(memoryChecks(h)).toHaveLength(0);
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    await h.advance(2000);
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    await h.advance(10_000);
    expect(modelChecks(h)).toHaveLength(0);
    expect(memoryChecks(h)).toHaveLength(0);
  });

  it("typing three sentences with 200 ms between keys sends exactly one model call with all three", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "I has a cat.");
    await h.advance(200);
    h.change(input, "I has a cat. She go to school.");
    await h.advance(200);
    h.change(input, "I has a cat. She go to school. We was happy.");
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(1);
    expect(modelChecks(h)[0].sentences).toEqual([
      "I has a cat.", "She go to school.", "We was happy.",
    ]);
  });

  it("a finished sentence goes after the short pause and the unfinished caret sentence after the longer one", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to school. My brother have two");
    await h.advance(CHECK_PAUSE_MS);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(1);
    expect(modelChecks(h)[0].sentences).toEqual(["She go to school."]);
    await h.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1);
    expect(modelChecks(h)).toHaveLength(1);
    await h.advance(1);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(2);
    expect(modelChecks(h)[1].sentences).toEqual(["My brother have two"]);
  });

  it("finishing the second sentence sends it once after the next short pause", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to school. My brother have two");
    await h.advance(CHECK_PAUSE_MS);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(1);
    await h.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1);
    h.change(input, "She go to school. My brother have two cats.");
    await h.advance(CHECK_PAUSE_MS - 1);
    expect(modelChecks(h)).toHaveLength(1);
    await h.advance(1);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(2);
    expect(modelChecks(h)[1].sentences).toEqual(["My brother have two cats."]);
  });

  it("pasting 41 sentences sends six paid batches of 8, 8, 8, 8, 8 and 1 sentences", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    const sentences = Array.from({ length: 40 }, (_, index) =>
      `Sentence ${String(index).padStart(2, "0")} contains several ordinary words.`);
    const pasted = [...sentences, "Sentence 40 has ordinary text."].join(" ");
    expect(pasted).toHaveLength(1830);
    h.change(input, pasted, "insertFromPaste");
    await h.advance(1500);
    await h.flush();
    expect(modelChecks(h).map((message) => message.sentences.length)).toEqual([8, 8, 8, 8, 8, 1]);
    expect(modelChecks(h).flatMap((message) => message.sentences).join(" ")).toBe(pasted);
  });

  it("the same text in a second field is answered from memory with no paid call", async () => {
    const engineMemory = new Set<string>();
    const providerCalls: string[][] = [];
    const h = harness({ handler: (message) => {
      if (message.type !== "check" || message.memoryOnly) return undefined;
      const misses = message.sentences.filter((sentence: string) => !engineMemory.has(sentence));
      if (misses.length) {
        providerCalls.push(misses);
        for (const sentence of misses) engineMemory.add(sentence);
      }
      return {
        ok: true, identity, textHash: "memory-hash", contextToken: `context-${message.fieldId}`,
        suggestions: [],
      };
    } });
    const text = "She go to school yesterday.";
    const first = h.field("");
    await h.flush();
    h.change(first, text);
    await h.advance(1500);
    expect(modelChecks(h)).toHaveLength(1);
    const second = h.field("");
    await h.flush();
    h.change(second, text);
    await h.advance(10_000);
    expect(modelChecks(h).map(({ sentences }) => sentences)).toEqual([[text], [text]]);
    expect(modelChecks(h)[0].fieldId).not.toBe(modelChecks(h)[1].fieldId);
    expect(memoryChecks(h)).toHaveLength(0);
    expect(providerCalls).toEqual([[text]]);
  });
});

describe("check memory guarantees", () => {
  const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
  type FixSpec = { sentence: string; find: string; replacement: string; key: string; id: string };
  const aiHandler = (fixes: FixSpec[]) => (message: Message) => {
    if (message.type !== "check" || message.memoryOnly) return undefined;
    const text = String(message.text);
    const suggestions = [];
    for (const fix of fixes) {
      const sentenceStart = text.indexOf(fix.sentence);
      if (sentenceStart < 0) continue;
      const at = text.indexOf(fix.find, sentenceStart);
      if (at < 0 || at >= sentenceStart + fix.sentence.length) continue;
      suggestions.push({
        id: fix.id, category: "error", source: "ai", start: at, end: at + fix.find.length,
        original: fix.find, replacement: fix.replacement, reason: "", meaningChange: false, decisionKey: fix.key,
      });
    }
    return { ok: true, identity, textHash: `hash-${text.length}`, contextToken: "ctx-batch", suggestions };
  };
  const modelChecks = (h: ReturnType<typeof harness>) =>
    h.messages.filter((m) => m.type === "check" && !m.memoryOnly);
  const memoryChecks = (h: ReturnType<typeof harness>) =>
    h.messages.filter((m) => m.type === "check" && m.memoryOnly && !m.cacheOnly);
  const items = (h: ReturnType<typeof harness>) => (h.panel.model?.compactItems ?? []) as Message[];
  const byKey = (h: ReturnType<typeof harness>, key: string) => {
    const found = items(h).find((item) => (item.suggestion?.decisionKey ?? item.decisionKey) === key);
    return found ? { ...found.suggestion, id: found.id } : undefined;
  };
  const threeSentences = "She go to school. He go home. They go now.";
  const goFixes: FixSpec[] = [
    { sentence: "She go to school.", find: "go", replacement: "goes", key: "k1", id: "ai-s1" },
    { sentence: "He go home.", find: "go", replacement: "goes", key: "k2", id: "ai-s2" },
    { sentence: "They go now.", find: "go", replacement: "goes", key: "k3", id: "ai-s3" },
  ];

  async function checkedThree() {
    const h = harness({ geometryRects: true, handler: aiHandler(goFixes) });
    const input = h.field("");
    h.change(input, threeSentences);
    await h.advance(3000);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    return { h, input };
  }

  it("a dismissed fix stays hidden; typing in sentence 2 checks only sentence 2", async () => {
    const { h, input } = await checkedThree();
    const first = byKey(h, "k1");
    expect(first?.id).toBeTruthy();
    h.panel.handlers.onDismiss(first!.id);
    await h.flush();
    await h.advance(16);
    expect(h.messages).toContainEqual(expect.objectContaining({ type: "check-memory.dismiss", decisionKey: "k1" }));
    expect(byKey(h, "k1")).toBeUndefined();
    const before = modelChecks(h).length;
    h.change(input, threeSentences.replace("home", "homes"));
    await h.advance(4000);
    await h.flush();
    const sent = modelChecks(h).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].sentences).toEqual(["He go homes."]);
    h.panel.openRail();
    await h.advance(16);
    expect(byKey(h, "k1")).toBeUndefined();
  });

  it("applying a model fix sends no model check and keeps the other fixes shifted", async () => {
    const { h, input } = await checkedThree();
    const second = byKey(h, "k2");
    expect(second?.id).toBeTruthy();
    const before = modelChecks(h).length;
    h.panel.handlers.onApply(second!.id);
    await h.flush();
    await h.advance(4000);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(before);
    expect(input.value).toContain("He goes home.");
    const applied = h.messages.find((m) => m.type === "check-memory.applied");
    expect(applied).toMatchObject({ before: "He go home.", edits: [{ start: 3, end: 5, replacement: "goes" }] });
    h.panel.openRail();
    await h.advance(16);
    expect(byKey(h, "k2")).toBeUndefined();
    const third = byKey(h, "k3");
    expect(third).toBeTruthy();
    expect(input.value.slice(Number(third!.start), Number(third!.end))).toBe("go");
  });

  it("applying a local fix in a model-checked sentence posts the applied fix and sends no model check", async () => {
    const text = "She goed to school. He go home.";
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked: string) => {
        const start = checked.indexOf("goed");
        return start < 0 ? [] : [{
          id: "local-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "good", reason: "", meaningChange: false,
        }];
      },
      handler: aiHandler([
        { sentence: "She goed to school.", find: "school", replacement: "the school", key: "k-school", id: "ai-school" },
        { sentence: "He go home.", find: "go", replacement: "goes", key: "k-home", id: "ai-home" },
      ]),
    });
    const input = h.field("");
    h.change(input, text);
    await h.advance(3000);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    const local = items(h).find((item) => item.id === "local-goed");
    expect(local).toBeTruthy();
    const before = modelChecks(h).length;
    h.panel.handlers.onApply("local-goed");
    await h.flush();
    await h.advance(4000);
    await h.flush();
    expect(input.value).toContain("She good to school.");
    expect(modelChecks(h)).toHaveLength(before);
    expect(h.messages).toContainEqual(expect.objectContaining({
      type: "check-memory.applied", before: "She goed to school.",
      edits: [{ start: 4, end: 8, replacement: "good" }], sourceOccurrence: 0,
    }));
  });

  it("a local fix whose source sentence the session does not know sends no text and no model check from the apply", async () => {
    const text = "She goed to school.";
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked: string) => {
        const start = checked.indexOf("goed");
        return start < 0 ? [] : [{
          id: "local-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "good", reason: "", meaningChange: false,
        }];
      },
    });
    const input = h.field("");
    h.change(input, text);
    await h.advance(300);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    expect(items(h).some((item) => item.id === "local-goed" || item.suggestion?.id === "local-goed")).toBe(true);
    const modelBefore = modelChecks(h).length;
    h.panel.handlers.onApply("local-goed");
    await h.flush();
    expect(input.value).toBe("She good to school.");
    expect(h.messages.some((m) => m.type === "check-memory.applied")).toBe(false);
    // The check that the typing itself asked for still comes after its pause (T15c).
    await h.advance(CHECK_PAUSE_MS - 320);
    await h.flush();
    expect(modelChecks(h)).toHaveLength(modelBefore);
  });

  it("a local fix accepted before the check began leaves the corrected sentence to the same check", async () => {
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked: string) => {
        const start = checked.indexOf("goed");
        return start < 0 ? [] : [{
          id: "local-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "went", reason: "", meaningChange: false,
        }];
      },
    });
    const input = h.field("");
    // Without a full stop the sentence waits for the longer pause.
    h.change(input, "She goed to school yesterday");
    await h.advance(400);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    expect(modelChecks(h)).toHaveLength(0);
    h.panel.handlers.onApply("local-goed");
    await h.flush();
    expect(input.value).toBe("She went to school yesterday");
    await h.advance(4000);
    await h.flush();
    expect(modelChecks(h).map((message) => message.sentences)).toEqual([["She went to school yesterday"]]);
  });

  it("a local fix in a sentence the page wrote does not send that sentence", async () => {
    const h = harness({
      geometryRects: true,
      localSuggestions: (checked: string) => {
        const start = checked.indexOf("goed");
        return start < 0 ? [] : [{
          id: "local-goed", category: "error", start, end: start + 4,
          original: "goed", replacement: "went", reason: "", meaningChange: false,
        }];
      },
    });
    const input = h.field("She goed to school yesterday.");
    await h.advance(400);
    await h.flush();
    h.panel.openRail();
    await h.advance(16);
    h.panel.handlers.onApply("local-goed");
    await h.flush();
    expect(input.value).toBe("She went to school yesterday.");
    h.change(input, `${input.value} He is home.`);
    await h.advance(4000);
    await h.flush();
    expect(modelChecks(h).map((message) => message.sentences)).toEqual([["He is home."]]);
  });

  it("undoing an applied model fix brings it back with no model call", async () => {
    const { h, input } = await checkedThree();
    const first = byKey(h, "k1");
    h.panel.handlers.onApply(first!.id);
    await h.flush();
    expect(input.value).toContain("She goes to school.");
    await h.advance(16);
    const before = modelChecks(h).length;
    h.panel.handlers.onUndo();
    await h.advance(400);
    await h.flush();
    expect(input.value).toContain("She go to school.");
    expect(modelChecks(h)).toHaveLength(before);
    h.panel.openRail();
    await h.advance(16);
    expect(byKey(h, "k1")).toBeTruthy();
  });

  it("dismissing in the extension posts the key the engine then withholds everywhere", async () => {
    const { h } = await checkedThree();
    const first = byKey(h, "k1");
    h.panel.handlers.onDismiss(first!.id);
    await h.flush();
    expect(h.messages).toContainEqual(expect.objectContaining({
      type: "check-memory.dismiss", decisionKey: "k1", expectedIdentity: identity,
    }));
    // The other client (empty session memory): the engine answer for the
    // same sentence simply has no k1 fix, and the panel shows none.
    const other = harness({ geometryRects: true, handler: aiHandler(goFixes.slice(1)) });
    const otherInput = other.field("");
    other.change(otherInput, threeSentences);
    await other.advance(3000);
    await other.flush();
    other.panel.openRail();
    await other.advance(16);
    expect(modelChecks(other)).toHaveLength(1);
    expect(byKey(other, "k1")).toBeUndefined();
    expect(byKey(other, "k2")).toBeTruthy();
  });

  it("after a restart the dismissed fix stays hidden when the engine answers the first edit", async () => {
    const h = harness({
      geometryRects: true,
      handler: (message: Message) => {
        if (message.type !== "check") return undefined;
        const text = (message.sentences as string[]).join(" ");
        const suggestions = [{
          id: "ai-s1", category: "error", source: "ai",
          start: text.indexOf("go"), end: text.indexOf("go") + 2,
          original: "go", replacement: "goes", reason: "", meaningChange: false, decisionKey: "k1",
        }];
        return message.memoryOnly
          ? { ok: true, identity, textHash: "memory-hash", contextToken: "ctx-memory", suggestions, unknown: [] }
          : { ok: true, identity, textHash: "model-hash", contextToken: "ctx-model", suggestions };
      },
    });
    const input = h.field(threeSentences);
    await h.flush();
    h.deliverExt({ type: "check-memory.result", readAt: 1, nextReadAt: 8001, textEpoch: 0, decisionsRevision: 5, settingsRevision: "s1", keys: ["k1"] });
    await h.flush();
    h.change(input, `Today ${threeSentences}`);
    await h.advance(4000);
    await h.flush();
    expect(memoryChecks(h)).toHaveLength(0);
    expect(modelChecks(h)).toHaveLength(1);
    h.panel.openRail();
    await h.advance(16);
    expect(byKey(h, "k1")).toBeUndefined();
  });
});
