// Simulated model providers for end-to-end tests. Used only when
// GLOSSY_MODEL_MOCK=true; it is off by default and must stay off in any real
// deployment. It replaces the network call in sendProviderRequest and nothing
// else, so routing, budget reservations, response parsing and error handling
// run exactly as in production. Answers are deterministic and depend only on
// the request. This module has no imports so that tests can read its
// constants without loading the server.

// Learner text containing one of these makes the simulated provider fail in
// that way, so tests can check what a learner sees when a provider breaks.
export const MOCK_FAILURE_MARKERS = {
  // HTTP 500 with a raw error body.
  http: "mock-provider-http-error",
  // The connection drops before an answer arrives.
  network: "mock-provider-network-error",
  // HTTP 200 with a body that is not a provider answer.
  output: "mock-provider-bad-output",
} as const;

export const MOCK_AMBIGUITY_MARKER = "mock-two-options-fit";

export type MockFailure = keyof typeof MOCK_FAILURE_MARKERS;

// A whole-run fault for tests that need every simulated call to misbehave, not
// just the calls whose learner text carries a marker. It is read only here, so
// it cannot affect a real provider, and it is ignored unless GLOSSY_MODEL_MOCK
// is on (this module is only reached in that mode).
export const MOCK_FAULT_SETTING = "GLOSSY_MODEL_MOCK_FAULT";
export const MOCK_DELAY_SETTING = "GLOSSY_MODEL_MOCK_DELAY_MS";
// Clean fixtures for screenshots meant for a person: grammatical sentences
// without the internal variation marker. Repeated generations stay distinct
// by rotating through a few complete variants, so it suits short demos only.
export const MOCK_CLEAN_SETTING = "GLOSSY_MODEL_MOCK_CLEAN";
// A slow answer near the default 20 s chat deadline still needs a deterministic
// upper bound, so tests can exercise a real wait safely.
export const MOCK_DEFAULT_DELAY_MS = 20_000;
export const MOCK_MAX_DELAY_MS = 30_000;

export const MOCK_FAULTS = [
  "none", "delay", "http", "rate_limit", "network", "output", "invalid_key", "model_access", "credit",
] as const;
export type MockFault = (typeof MOCK_FAULTS)[number];

export function resolveMockFault(value: string | undefined): MockFault {
  const normalized = (value ?? "").trim().toLowerCase();
  return (MOCK_FAULTS as readonly string[]).includes(normalized) ? normalized as MockFault : "none";
}

export function resolveMockDelayMs(value: string | undefined, fault: MockFault = "none"): number {
  const requested = Number(value ?? "");
  if (!Number.isFinite(requested) || requested <= 0) {
    // `fault=delay` without an explicit duration still means a slow answer.
    return fault === "delay" ? MOCK_DEFAULT_DELAY_MS : 0;
  }
  return Math.max(0, Math.min(MOCK_MAX_DELAY_MS, Math.floor(requested)));
}

// Provider detail carried by the failures above. It must never reach a learner.
export const MOCK_RAW_ERROR_DETAIL = "Traceback (most recent call last): mock upstream worker crashed";

// Spelling mistakes the simulated proofreader corrects. The on-device checker
// leaves spelling alone, so these never compete with a local suggestion.
export const MOCK_CORRECTIONS = [
  { wrong: "recieve", right: "receive", reason: "“Receive” is spelled with “ei” after “c”." },
  { wrong: "untill", right: "until", reason: "“Until” ends with a single “l”." },
  { wrong: "definately", right: "definitely", reason: "“Definitely” is spelled with “ite” in the middle." },
  { wrong: "She go", right: "She went", reason: "Use the past tense “went” with “yesterday”." },
  { wrong: "buyed", right: "bought", reason: "The past tense of “buy” is “bought”." },
  { wrong: "a apple", right: "an apple", reason: "Use “an” before a word that starts with a vowel sound." },
  { wrong: "explain you the situation", right: "explain the situation to you", reason: "The verb “explain” takes the thing explained first, then “to” plus the person." },
  { wrong: "Their is many", right: "There are many", reason: "Use “there are” with a plural subject." },
  { wrong: "should of", right: "should have", reason: "After “should”, use “have”, not “of”." },
] as const;

// Words the simulated proofreader offers a more precise expression for.
export const MOCK_EXPRESSIONS = [
  {
    original: "fix",
    replacement: "resolve",
    meaning: "to find a solution to a problem",
    ipa: "/rɪˈzɑlv/",
    reason: "“Resolve” sounds more precise when you talk about problems at work.",
  },
] as const;

// Correct but heavy sentences the simulated proofreader offers a clearer version of.
export const MOCK_REWRITES = [
  {
    heavy: "I am writing to you in order to inform you that the meeting that was planned for Tuesday has been moved to Thursday.",
    rewritten: "The meeting planned for Tuesday has been moved to Thursday.",
    reason: "The long opening hides the news, so the reader has to look for it.",
  },
  {
    heavy: "Due to the fact that the supplier did not make the delivery of the parts on time, the installation has not been started yet.",
    rewritten: "Because the supplier did not deliver the parts on time, the installation has not started yet.",
    reason: "“Due to the fact that” and “make the delivery of” are long ways to say “because” and “deliver”.",
  },
] as const;

// Where the simulated proofreader finds a place for a word the learner is
// learning. It offers one only when the request names that word.
export const MOCK_WORD_OFFERS = [
  { word: "postpone", original: "move the meeting to a later date", replacement: "postpone the meeting", reason: "It says this in one word." },
  { word: "reluctant", original: "not willing", replacement: "reluctant", reason: "It names the feeling exactly." },
  { word: "clarify", original: "make the deadline easier to understand", replacement: "clarify the deadline", reason: "It says this in one word." },
] as const;

export const MOCK_SITUATION =
  "A teammate asks how you plan to handle a delay on a shared project. Answer in one or two sentences.";

export const MOCK_TRANSCRIPT = "i will send the report tomorrow";

let announced = false;
let sonioxStatusReads = 0;

export async function mockProviderFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!announced) {
    announced = true;
    console.warn("[gloss] GLOSSY_MODEL_MOCK is on: model providers are simulated");
  }
  if (init.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
  const fault = resolveMockFault(process.env[MOCK_FAULT_SETTING]);
  const delayMs = resolveMockDelayMs(process.env[MOCK_DELAY_SETTING], fault);
  if (delayMs > 0) {
    await wait(delayMs, init.signal);
    if (init.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
  }

  if (fault === "network") throw new TypeError("fetch failed");
  if (fault === "http") {
    return Response.json(
      { error: { code: 500, message: MOCK_RAW_ERROR_DETAIL } },
      { status: 500, statusText: "Internal Server Error" },
    );
  }
  if (fault === "rate_limit") {
    return Response.json(
      { error: { code: 429, message: MOCK_RAW_ERROR_DETAIL } },
      { status: 429, statusText: "Too Many Requests", headers: { "Retry-After": "1" } },
    );
  }
  if (fault === "invalid_key") {
    return Response.json({ error: { code: 401, message: MOCK_RAW_ERROR_DETAIL } }, { status: 401 });
  }
  if (fault === "model_access") {
    return Response.json({ error: { code: 403, message: MOCK_RAW_ERROR_DETAIL } }, { status: 403 });
  }
  if (fault === "credit") {
    return Response.json({ error: { code: 402, message: MOCK_RAW_ERROR_DETAIL } }, { status: 402 });
  }
  if (fault === "output") {
    return new Response(`<html><body>${MOCK_RAW_ERROR_DETAIL}</body></html>`, {
      headers: { "Content-Type": "text/html" },
    });
  }

  const path = new URL(url).pathname;
  if (path.endsWith("/asr/transcribe")) return Response.json({ transcript: MOCK_TRANSCRIPT });
  if (path.endsWith("/audio/transcriptions")) return Response.json({ text: MOCK_TRANSCRIPT });
  if (path.endsWith(":generateContent")) {
    return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: MOCK_TRANSCRIPT }] }, finishReason: "STOP" }] });
  }
  if (path === "/v4/ai/transcription-model") {
    return Response.json({ text: MOCK_TRANSCRIPT, language: "en", durationInSeconds: 2, segments: [], warnings: [] });
  }
  if (path === "/v1/speech-to-text" && init.method === "POST") {
    return Response.json({
      language_code: "eng",
      language_probability: 1,
      text: MOCK_TRANSCRIPT,
      words: [],
      audio_duration_secs: 2,
    });
  }
  if (path === "/v1/files" && init.method === "POST") {
    return Response.json({ id: "mock-file", filename: "audio.wav", size: 16, created_at: new Date().toISOString() }, { status: 201 });
  }
  if (path === "/v1/transcriptions" && init.method === "POST") {
    sonioxStatusReads = 0;
    return Response.json({ id: "mock-transcription", status: "queued" }, { status: 201 });
  }
  if (path === "/v1/transcriptions/mock-transcription" && init.method === "GET") {
    sonioxStatusReads += 1;
    return Response.json({ id: "mock-transcription", status: sonioxStatusReads === 1 ? "processing" : "completed" });
  }
  if (path === "/v1/transcriptions/mock-transcription/transcript" && init.method === "GET") {
    return Response.json({ id: "mock-transcription", text: MOCK_TRANSCRIPT, tokens: [] });
  }
  if ((path === "/v1/files/mock-file" || path === "/v1/transcriptions/mock-transcription") && init.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (!path.endsWith("/chat/completions") || typeof init.body !== "string") {
    return new Response("Not found", { status: 404 });
  }

  const request = record(JSON.parse(init.body));
  const messages = Array.isArray(request.messages) ? request.messages.map(record) : [];
  const textOf = (role: string) =>
    messages.filter((m) => m.role === role && typeof m.content === "string").map((m) => String(m.content)).join("\n");
  const user = textOf("user");

  const failure = (Object.keys(MOCK_FAILURE_MARKERS) as MockFailure[]).find((kind) =>
    user.includes(MOCK_FAILURE_MARKERS[kind]),
  );
  if (failure === "network") throw new TypeError("fetch failed");
  if (failure === "http") {
    return Response.json(
      { error: { code: 500, message: MOCK_RAW_ERROR_DETAIL } },
      { status: 500, statusText: "Internal Server Error" },
    );
  }
  if (failure === "output") {
    return new Response(`<html><body>${MOCK_RAW_ERROR_DETAIL}</body></html>`, {
      headers: { "Content-Type": "text/html" },
    });
  }

  const schema = String(record(record(request.response_format).json_schema).name ??
    textOf("system").match(/(?:^|\n)Return a valid JSON object matching this JSON Schema \(([^)\n]{1,80})\): /)?.[1] ?? "");
  const answer = !request.response_format && request.reasoning_effort === "none"
    ? correctionsIn(user).reduce((text, fix) => text.replace(wordPattern(fix.wrong), fix.right), user)
    : answerFor(schema, user, textOf("system"));
  if (answer === null) {
    console.warn("[gloss] model mock has no answer for schema", schema);
    return new Response("Unsupported request", { status: 400 });
  }
  return Response.json({
    id: "mock-completion",
    provider: "mock",
    model: request.model,
    choices: [{ index: 0, finish_reason: "stop", message: {
      role: "assistant", content: typeof answer === "string" ? answer : JSON.stringify(answer),
    } }],
    usage: { prompt_tokens: Math.ceil(init.body.length / 4), completion_tokens: 64 },
  });
}

function wait(delayMs: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function answerFor(schema: string, user: string, system: string): unknown {
  switch (schema) {
    case "model_check":
      return { answer: "yes" };
    case "proofread_sentences":
      return proofread(user, system);
    case "proofread_details":
      return proofreadDetails(user);
    case "practice_situation":
      return { situation: MOCK_SITUATION };
    case "practice_exercise_pool":
      return practicePool(user);
    case "practice_exercise_quality":
      return practiceExerciseQuality(user);
    case "practice_meaning_translation":
      return practiceMeaningTranslation(user);
    case "attempt_evaluation":
      return evaluate(user);
    case "practice_output_evaluation":
      return evaluatePracticeOutput(user);
    case "dictation_cleanup":
      return cleanUp(user);
    default:
      return null;
  }
}

function proofreadDetails(user: string) {
  let input: Record<string, unknown>;
  try {
    input = record(JSON.parse(user));
  } catch {
    input = {};
  }
  const rewrite = input.allowRewrite === true
    ? MOCK_REWRITES.find(({ heavy }) => heavy === input.corrected)
    : undefined;
  return {
    reason: "This correction fixes a clear mistake while keeping the meaning.",
    rewrite_text: rewrite?.rewritten ?? "",
    rewrite_reason: rewrite?.reason ?? "",
  };
}

function practiceMeaningTranslation(user: string) {
  const content = user.match(/<translation_request_json>([\s\S]*?)<\/translation_request_json>/)?.[1];
  let request: { targetLanguageCode?: string; targetLanguageName?: string } = {};
  try {
    request = content ? JSON.parse(content) as typeof request : {};
  } catch {
    request = {};
  }
  const language = String(request.targetLanguageCode ?? "");
  const translations: Record<string, string> = {
    ru: "\u043d\u0430\u0439\u0442\u0438 \u0440\u0435\u0448\u0435\u043d\u0438\u0435 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b",
    es: "encontrar una soluci\u00f3n a un problema",
    fr: "trouver une solution \u00e0 un probl\u00e8me",
    de: "eine L\u00f6sung f\u00fcr ein Problem finden",
  };
  return {
    translation: translations[language] ?? `Simulated meaning in ${String(request.targetLanguageName ?? language)}.`,
  };
}

function practiceExerciseQuality(user: string) {
  const content = user.match(/<exercise_json>([\s\S]*?)<\/exercise_json>/)?.[1];
  let exercise: {
    options?: string[] | null;
    acceptedAnswers?: string[] | null;
    target?: string;
    meaning?: string;
    taskType?: string;
    candidateDefinition?: string;
    sentence?: string;
    prompt?: string;
    example?: string;
    hints?: string[];
  } = {};
  try {
    exercise = content ? JSON.parse(content) as typeof exercise : {};
  } catch {
    exercise = {};
  }
  const acceptedAnswers = Array.isArray(exercise.acceptedAnswers) ? exercise.acceptedAnswers : null;
  const options = Array.isArray(exercise.options) ? exercise.options
    : acceptedAnswers ?? [];
  const answerIndex = options.findIndex((option) => normalize(option) === normalize(String(exercise.target ?? "")) ||
    normalize(option) === normalize(String(exercise.meaning ?? "")));
  const ambiguous = user.includes(MOCK_AMBIGUITY_MARKER);
  const normalizedQuestion = normalize(`${exercise.sentence ?? ""} ${exercise.prompt ?? ""}`);
  const hints = Array.isArray(exercise.hints) ? exercise.hints : [];
  const hintsValid = hints.every((hint, index) => !/_{2,}|\bthe (?:answer|expression)\b/i.test(hint) &&
    !/noun formed from the verb lose.*\+\s*-s suffix|past tense owes, owed|employees were encouraged work from home/i.test(hint) &&
    !normalizedQuestion.includes(normalize(hint.replace(/^[^:]{1,40}:\s*/, ""))) &&
    hints.slice(0, index).every((prior) => normalize(prior) !== normalize(hint)));
  const definitionIsLexical = exercise.taskType !== "definition_match" ||
    !/the instructions were so vague that nobody could understand them/i.test(exercise.candidateDefinition ?? exercise.sentence ?? "");
  const taskText = (exercise.sentence ?? "").replace("___", acceptedAnswers?.[0] ?? "___");
  const natural = !/employees were encouraged work from home/i.test(taskText);
  const fits = ambiguous && options.length > 1
    ? [answerIndex < 0 ? 0 : answerIndex, (answerIndex < 0 ? 0 : answerIndex) === 1 ? 0 : 1]
    : acceptedAnswers ? options.map((_, index) => index) : answerIndex < 0 ? [] : [answerIndex];
  return {
    fits,
    choices: options.map((option, index) => ({ option, fits: fits.includes(index), clash: "" })), opposites: [], farFetched: [],
    otherAnswers: ambiguous ? ["one", "two", "three", "four"] : [],
    objectKind: "none",
    unclearWords: natural ? "" : exercise.sentence ?? "",
    definition: definitionIsLexical,
    badHints: hintsValid ? [] : [0],
    situationFits: true, everyday: true,
    doer: "", trueToLife: true,
    actualMeaning: "", definingWords: "",
    solvable: true,
  };
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function evaluatePracticeOutput(user: string) {
  const taskType = user.match(/Task type: (define_in_own_words|use_in_sentence)/)?.[1] ?? "define_in_own_words";
  const target = user.match(/Target word: ([^\n]*)/)?.[1]?.toLowerCase() ?? "resolve";
  const response = user.match(/<answer>([\s\S]*?)<\/answer>/)?.[1]?.toLowerCase() ?? "";
  const labels = taskType === "define_in_own_words"
    ? ["Target sense understood", "Explanation semantically correct", "No meaning-distorting errors"]
    : ["Word used in correct sense", "Part of speech correct", "Grammar acceptable", "Collocations and prepositions natural"];
  const targetPresent = response.includes(target);
  return {
    checks: labels.map((check, index) => ({ check, passed: index === 0 ? targetPresent || taskType === "define_in_own_words" : true })),
    feedback: "Your answer gives a clear example for the target meaning.",
    suggestedRewrite: response || `I can ${target} the issue today.`,
  };
}

// The exercise pool asks for eight exercises for one expression: two on each
// of the four rungs. The nonce in the request keeps repeated generations
// distinct, as the real prompt asks for variation.
function mockOptions(correct: string, candidates: string[]): string[] {
  const key = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  const seen = new Set([key(correct)]);
  const options = [correct];
  for (const candidate of candidates) {
    const normalized = key(candidate);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    options.push(candidate);
    if (options.length === 4) break;
  }
  return options;
}

function practicePool(user: string) {
  const expression = user.match(/<expression>([^<]*)<\/expression>/)?.[1] ?? "resolve";
  const meaning = user.match(/<meaning>([^<]*)<\/meaning>/)?.[1] ?? "to find a solution to a problem";
  const nonce = (user.match(/Variation nonce: ([0-9a-f-]+)/)?.[1] ?? "0").slice(0, 8);
  const lexical = mockOptions(expression, [
    "resolve", "review", "remind", "reject", "adjust", "clarify", "support", "handle",
    "consider", "avoid", "follow up", "turn down", "work through",
  ]);
  const alternateLexical = [lexical[0], ...lexical.slice(1).reverse()];
  const meanings = mockOptions(meaning, [
    "to read something again", "to tell someone about a task", "to decide against something",
    "to notice a change in the plan", "to explain an idea to another person", "to delay an event until later",
    "to agree on a useful way forward", "to describe how a task should be done", "to make a choice after careful thought",
    "to ask another person for helpful advice", "to bring a difficult discussion to a close",
  ]);
  const alternateMeanings = [meanings[0], ...meanings.slice(1).reverse()];
  // The variation nonce stays in the exercise sentence so repeated generations
  // remain distinct. Examples are shown in the learner's word list, so they use
  // natural wording without any internal marker.
  const examples = [
    `We used ${expression} in the update we sent to the team.`,
    `The note used ${expression} to explain the next step.`,
    `Their message used ${expression} when describing the plan.`,
    `I used ${expression} in my reply to the customer.`,
  ];
  const clean = process.env[MOCK_CLEAN_SETTING] === "true";
  const turn = Number.parseInt(nonce, 16) || 0;
  const rotate = <T,>(items: readonly T[], slot: number): T => items[(turn + slot) % items.length];
  // Complete, grammatical variants for clean mode, one set per rung slot.
  const cleanSentences: Record<string, readonly string[]> = {
    "1a": [`The team agreed to ${expression} the billing issue before Friday.`, `Everyone wanted to ${expression} the delay before the launch.`, `She asked us to ${expression} the question during the call.`, `They plan to ${expression} the problem by the end of the week.`],
    "1b": [`She helped ${expression} the scheduling conflict in one call.`, `He tried to ${expression} the confusion with a short note.`, `We met early to ${expression} the open questions.`, `The manager chose to ${expression} the matter at once.`],
    "2a": ["We need to settle the billing issue before Friday.", "The group wants to settle the question before the launch.", "She hopes to settle the matter during the call.", "They plan to settle the problem by the end of the week."],
    "2b": ["The two leads will settle the scheduling conflict in one call.", "He tried to settle the confusion with a short note.", "We met early to settle the open questions.", "The manager chose to settle the matter at once."],
    "3a": ["We need to ___ the billing issue before Friday.", "The group wants to ___ the question before the launch.", "She hopes to ___ the matter during the call.", "They plan to ___ the problem by the end of the week."],
    "3b": ["The two leads will ___ the scheduling conflict in one call.", "He tried to ___ the confusion with a short note.", "We met early to ___ the open questions.", "The manager chose to ___ the matter at once."],
    "4a": ["A problem with billing is holding up the launch.", "A late reply is keeping the team from moving on.", "Two requests clash and nobody knows which comes first.", "A small mistake in the report needs to be put right."],
    "4b": ["A schedule clash is stopping both teams from starting.", "Two plans overlap and the team must settle them.", "A customer is waiting for an answer to a hard question.", "The group is stuck on one open point."],
    "4f": ["We can ___ it before the next meeting.", "Let us ___ it before the end of the day.", "She will ___ it as soon as the data arrives.", "They want to ___ it before the review."],
  };
  const make = (rung: number, slot: string, sentence: string, prompt: string, options: string[] | null, answer: string, hint: string) => ({
    rung,
    sentence: clean
      ? rung === 4 ? rotate(cleanSentences["4f"], slot === "4b" ? 1 : 0) : rotate(cleanSentences[slot], 0)
      : rung === 4 ? `We can ___ it before the next meeting (batch ${nonce}).` : `${sentence} (batch ${nonce})`,
    context: rung === 4 ? (clean ? rotate(cleanSentences[slot], 0) : `${sentence} (batch ${nonce})`) : "",
    prompt, options, answer, hint,
    acceptedAnswers: rung === 4 ? [answer] : null,
    fillAnswers: rung === 4 ? [answer] : null,
    example: examples[rung - 1],
  });
  return {
    wordData: {
      origin: "A simulated catalog origin note.",
      morphology: "A base form without an added ending.",
      partOfSpeech: "verb",
      collocations: [`${expression} an issue`, `${expression} a concern`],
      confusables: ["solve"],
      translation: "",
    },
    exercises: [
      make(1, "1a", `The team agreed to ${expression} the billing issue before Friday.`, "What does the highlighted expression mean?",
        meanings, meaning, "Think about the situation and its meaning."),
      make(1, "1b", `She helped ${expression} the scheduling conflict in one call.`, "What does the highlighted expression mean?",
        alternateMeanings, meaning, "Think about the situation and its meaning."),
      make(2, "2a", `We need to settle the billing issue before Friday.`, `Which expression means: ${meaning}?`,
        lexical, expression, "Think of the action described in the sentence."),
      make(2, "2b", `The two leads will settle the scheduling conflict in one call.`, `Which expression means: ${meaning}?`,
        alternateLexical, expression, "Think of the action described in the sentence."),
      make(3, "3a", `We need to ___ the billing issue before Friday.`, "Choose the best expression for the gap.",
        lexical, expression, "Think of the action described in the sentence."),
      make(3, "3b", `The two leads will ___ the scheduling conflict in one call.`, "Choose the best expression for the gap.",
        alternateLexical, expression, "Think of the action described in the sentence."),
      make(4, "4a", "A problem with billing is holding up the launch.", `Which expression means: ${meaning}?`,
        null, expression, "Recall the action described in the situation."),
      make(4, "4b", "A schedule clash is stopping both teams from starting.", `Which expression means: ${meaning}?`,
        null, expression, "Recall the action described in the situation."),
    ],
  };
}

// Sentences arrive one per line as "[n] text" between <text> tags.
function proofread(user: string, system: string) {
  const verify = system.includes('"rewrites" and "improvements" must always be empty lists');
  const corrections: unknown[] = [];
  const rewrites: unknown[] = [];
  const improvements: unknown[] = [];
  const listed = /<words>\n([\s\S]*)\n<\/words>/.exec(user)?.[1].split("\n").map((line) => line.split(": ")[0]);
  const words: unknown[] = [];
  for (const line of user.split("\n")) {
    const match = /^\[(\d+)\] (.*)$/.exec(line);
    if (!match) continue;
    const index = Number(match[1]);
    const sentence = match[2];

    const fixes = correctionsIn(sentence);
    const corrected = fixes.reduce((text, fix) => text.replace(wordPattern(fix.wrong), fix.right), sentence);
    if (fixes.length > 0) {
      corrections.push({
        sentence_index: index,
        corrected,
        changes: fixes.map((fix) => ({ original: fix.wrong, replacement: fix.right, reason: fix.reason })),
      });
    }
    if (verify) continue;
    const rewrite = MOCK_REWRITES.find(({ heavy }) => heavy === corrected);
    if (rewrite) {
      rewrites.push({ sentence_index: index, rewritten: rewrite.rewritten, reason: rewrite.reason });
      continue;
    }
    for (const { word, original, replacement, reason } of MOCK_WORD_OFFERS) {
      if (listed?.includes(word) && sentence.includes(original)) {
        words.push({ sentence_index: index, word, original, replacement, reason });
      }
    }
    for (const expression of expressionsIn(sentence)) {
      improvements.push({
        sentence_index: index,
        original: expression.original,
        replacement: expression.replacement,
        category: "expression",
        reason: expression.reason,
        meaning: expression.meaning,
        ipa: expression.ipa,
      });
    }
  }
  return { corrections, rewrites, improvements, ...(listed ? { words } : {}) };
}

// A target counts as used when the answer contains it.
function evaluate(user: string) {
  const target = /^Target expression: (.*)$/m.exec(user)?.[1]?.trim() ?? "";
  const answer = /<answer>\n([\s\S]*)\n<\/answer>/.exec(user)?.[1] ?? "";
  const used = target !== "" && answer.toLowerCase().includes(target.toLowerCase());
  return {
    task_completed: answer.trim() !== "",
    target_used: used,
    meaning_correct: used,
    form_correct: used,
    message: used
      ? `Nice work: “${target}” fits your answer naturally.`
      : `Good answer. Next time, try to use “${target}” in it.`,
    correction: "",
  };
}

// Only capitalization and a full stop, so every word is still one the speaker said.
function cleanUp(user: string) {
  const transcript = /<<<\n([\s\S]*)\n>>>/.exec(user)?.[1]?.trim() ?? "";
  const sentence = transcript.charAt(0).toUpperCase() + transcript.slice(1);
  return { text: /[.!?]$/.test(sentence) ? sentence : `${sentence}.` };
}

function correctionsIn(text: string) {
  return MOCK_CORRECTIONS.filter((fix) => wordPattern(fix.wrong).test(text));
}

function expressionsIn(text: string) {
  return MOCK_EXPRESSIONS.filter((expression) => wordPattern(expression.original).test(text));
}

function wordPattern(word: string): RegExp {
  return new RegExp(`\\b${word}\\b`, "g");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
