// Sends one real request of each kind through gloss's own code to every provider
// that has a key, and says whether it worked:
//   GROQ_API_KEY=... npm run check:providers
//   npm run check:providers -- --dry-run
//   npm run check:providers -- --only groq,soniox
// Keys come from environment variables alone: no file is read, and no key,
// header or answer is ever printed. The run stops before it could cost $0.045.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createByokSession } from "../src/server/auth/byok";
import { reserve } from "../src/server/budget";
import { resetModelFailureLog } from "../src/server/budget/model-call";
import { getConfig } from "../src/server/config";
import { openDatabase } from "../src/server/db";
import { buildCleanupMessages, DICTATION_JSON_SCHEMA, parseCleanup } from "../src/server/dictation/service";
import { newId } from "../src/server/ids";
import { providerAccessForLearner } from "../src/server/models/access";
import { getProviderDescriptor, MODEL_CATALOG } from "../src/server/models/catalog";
import { saveProviderKey } from "../src/server/models/key-store";
import { KEY_CREDIT_MESSAGE, KEY_FAILED_MESSAGE } from "../src/server/models/key-test";
import { runReservedChat } from "../src/server/models/reserved-chat";
import { DICTATION_CLEANUP_ROLE } from "../src/server/models/roles";
import { saveTaskChoice } from "../src/server/models/screen";
import { handleAddKey, handleCheckModel, type HandlerOptions } from "../src/server/models/screen-handlers";
import { evaluatePracticeOutput } from "../src/server/practice/output-evaluation";
import { proofread } from "../src/server/proofread/service";

// The dearest provider goes first, while the whole cap is still free for it.
export const KEY_NAMES: Readonly<Record<string, string>> = {
  "gemini-compatible": "GEMINI_API_KEY", groq: "GROQ_API_KEY", openrouter: "OPENROUTER_API_KEY", openai: "OPENAI_API_KEY", cerebras: "CEREBRAS_API_KEY",
  mistral: "MISTRAL_API_KEY", deepseek: "DEEPSEEK_API_KEY", meta: "META_API_KEY",
  soniox: "SONIOX_API_KEY", elevenlabs: "ELEVENLABS_API_KEY", vercel: "AI_GATEWAY_API_KEY",
};

export const SPENDING_CAP_USD = 0.045;

// The text model that is asked, and the highest price per million tokens of any
// model the run may reach at this provider. From the providers' price pages,
// read December 26, 2026; where a price depends on the hour or the date, the
// higher one stands here.
const TEXT: Readonly<Record<string, { model: string; usdIn: number; usdOut: number }>> = {
  groq: { model: "openai/gpt-oss-120b", usdIn: 0.33, usdOut: 0.71 },
  openrouter: { model: "openai/gpt-oss-120b", usdIn: 0.35, usdOut: 0.75 },
  openai: { model: "gpt-6-luna", usdIn: 0.1, usdOut: 0.5 },
  cerebras: { model: "gpt-oss-120b", usdIn: 0.35, usdOut: 0.75 },
  mistral: { model: "mistral-small-latest", usdIn: 0.15, usdOut: 0.6 },
  deepseek: { model: "deepseek-flash", usdIn: 0.3, usdOut: 1.2 },
  // Vercel's dearest route for this model is not published: twice its list price.
  vercel: { model: "meta/muse-ember-1.1", usdIn: 0.14, usdOut: 0.7 },
  meta: { model: "muse-ember-1.1", usdIn: 1.25, usdOut: 4.25 },
  "gemini-compatible": { model: "gemini-3.8-flash", usdIn: 1.5, usdOut: 7.5 },
};
// Half a second of sound. Ten seconds is the shortest time any provider bills,
// and the dearest one asks $0.54 an hour for live speech and $0.27 for a recording.
const LIVE_REQUEST_USD = 0.0015;
const RECORDING_REQUEST_USD = 0.00075;

type Kind = "key test" | "check" | "practice answer" | "dictation clean-up" | "recorded speech" | "live speech";
interface Job { kind: Kind; model: string }

export function jobsFor(provider: string): Job[] {
  const text = TEXT[provider];
  const speech = (feature: "live" | "after-stop") => MODEL_CATALOG.find((model) => model.provider === provider &&
    model.tasks.includes("Dictation") && (feature === "live" ? !model.features.includes("after-stop") : model.features.includes(feature)))?.model;
  const recorded = speech("after-stop");
  const live = speech("live");
  return [
    { kind: "key test", model: text?.model ?? recorded ?? "" },
    ...(text ? (["check", "practice answer", "dictation clean-up"] as const).map((kind) => ({ kind, model: text.model })) : []),
    ...(recorded ? [{ kind: "recorded speech" as const, model: recorded }] : []),
    ...(live ? [{ kind: "live speech" as const, model: live }] : []),
  ];
}

export interface CheckOptions {
  keys: Readonly<Record<string, string>>;
  only?: readonly string[];
  dryRun?: boolean;
  capUsd?: number;
  write: (line: string) => void;
  realtimeSocketFactory?: HandlerOptions["realtimeSocketFactory"];
}

class SpendingCapError extends Error {}

/** Counts what each request may cost before it leaves, and what it did cost
 * after the answer. A request that could pass the cap is never sent. */
function meteredFetch(send: typeof fetch, capUsd: number) {
  let spentUsd = 0;
  let price = { usdIn: 0, usdOut: 0 };
  let tokens: string | null = null;
  let stopped = false;
  const book = (usd: number) => {
    if (spentUsd + usd > capUsd) {
      stopped = true;
      throw new SpendingCapError();
    }
    spentUsd += usd;
  };
  const metered: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if ((init?.method ?? "GET") !== "POST") return send(input, init);
    if (!url.endsWith("/chat/completions")) {
      book(RECORDING_REQUEST_USD);
      return send(input, init);
    }
    const text = typeof init?.body === "string" ? init.body : "";
    const body = JSON.parse(text) as { max_tokens?: number; max_completion_tokens?: number };
    const limit = Number(body.max_completion_tokens ?? body.max_tokens);
    if (!Number.isInteger(limit)) throw new SpendingCapError();
    // English text and JSON take about four characters a token; three is safe.
    const most = (text.length / 3 * price.usdIn + limit * price.usdOut) / 1e6;
    book(most);
    const response = await send(input, init);
    if (!response.ok) {
      spentUsd -= most;
      return response;
    }
    const usage = await response.clone().json().then((answer: { usage?: Record<string, unknown> }) => answer.usage, () => undefined);
    const sent = Number(usage?.prompt_tokens);
    // Hidden reasoning may stand only in the total.
    const answered = Math.max(Number(usage?.completion_tokens), Number(usage?.total_tokens ?? 0) - sent);
    if (Number.isFinite(sent) && Number.isFinite(answered)) {
      spentUsd += (sent * price.usdIn + answered * price.usdOut) / 1e6 - most;
      tokens = `${sent}+${answered} tokens`;
    } else tokens = "no usage in the answer";
    return response;
  };
  return {
    metered, book,
    spent: () => spentUsd,
    start: (next: { usdIn: number; usdOut: number }) => { price = next; tokens = null; stopped = false; },
    tokens: () => tokens,
    stopped: () => stopped,
  };
}

/** Runs the checks. Returns the number of failed ones. */
export async function checkProviders(options: CheckOptions): Promise<number> {
  const names = Object.keys(KEY_NAMES);
  const wanted = options.only?.length ? names.filter((name) => options.only!.includes(name)) : names;
  const keys: Record<string, string> = Object.fromEntries(Object.entries(options.keys).map(([name, key]) => [name, key.trim()]).filter(([, key]) => key));
  // The last guard of the promise above: a key in a line would be a bug.
  const write = (line: string) => options.write(Object.values(keys).reduce<string>((text, key) => text.split(key).join("[key]"), line));
  const cap = Math.min(options.capUsd ?? SPENDING_CAP_USD, SPENDING_CAP_USD);
  const skipped = wanted.filter((name) => !keys[name]);
  const ready = wanted.filter((name) => keys[name]);

  if (options.dryRun) {
    write("Dry run: nothing is sent.");
    for (const provider of wanted) {
      for (const job of jobsFor(provider)) {
        write(row(provider, job.kind, `${job.model} at ${new URL(getProviderDescriptor(provider)!.baseUrl!).host}` +
          (keys[provider] ? "" : ` (skipped, no ${KEY_NAMES[provider]})`)));
      }
    }
    write(`The run stops before it could cost $${cap}.`);
    return 0;
  }

  const directory = mkdtempSync(path.join(tmpdir(), "gloss-check-"));
  const db = openDatabase(path.join(directory, "check.db"));
  const secret = randomBytes(32);
  const realFetch = globalThis.fetch;
  const meter = meteredFetch(realFetch, cap);
  const realWarn = console.warn;
  const realInfo = console.info;
  let code: string | null = null;
  let failed = 0;
  globalThis.fetch = meter.metered;
  // The engine names the reason of a failure only in its log line.
  console.warn = (...parts: unknown[]) => { code = /\bcode=([a-z0-9_-]+)/.exec(parts.join(" "))?.[1] ?? code; };
  console.info = () => undefined;
  try {
    for (const provider of ready) {
      const store = { db, secret };
      const { learner } = createByokSession({ db });
      for (const job of jobsFor(provider)) {
        code = null;
        resetModelFailureLog();
        meter.start(TEXT[provider] ?? { usdIn: 0, usdOut: 0 });
        const started = performance.now();
        let reason: string | null;
        try {
          if (job.kind === "live speech") meter.book(LIVE_REQUEST_USD);
          reason = await run(job, provider, keys[provider]!, learner, store, options.realtimeSocketFactory);
        } catch (error) {
          reason = error instanceof Error ? error.name : "unknown";
        }
        const capped = reason !== null && meter.stopped();
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        if (reason !== null) failed += 1;
        write(row(provider, job.kind, reason === null ? `ok, ${seconds} s${meter.tokens() ? `, ${meter.tokens()}` : ""}`
          : capped ? "not sent: it could pass the spending cap"
            : `FAILED, ${seconds} s: ${reason}${code ? ` (${code})` : ""}`));
        // Nothing else can work with a dead key or an empty balance.
        if (job.kind === "key test" && reason !== null && (capped || [KEY_FAILED_MESSAGE, KEY_CREDIT_MESSAGE].includes(reason))) break;
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    console.info = realInfo;
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
  for (const provider of skipped) write(row(provider, "", `skipped, no ${KEY_NAMES[provider]}`));
  write(`${failed} failed. Cost at most $${meter.spent().toFixed(4)} of $${cap}.`);
  return failed;
}

const row = (provider: string, kind: string, text: string) => `${provider.padEnd(18)}${kind.padEnd(20)}${text}`;

/** Null when the job worked, or a short reason. */
async function run(
  job: Job, provider: string, key: string, learner: ReturnType<typeof createByokSession>["learner"],
  store: { db: ReturnType<typeof openDatabase>; secret: Buffer }, realtimeSocketFactory?: HandlerOptions["realtimeSocketFactory"],
): Promise<string | null> {
  const { db } = store;
  const choice = { provider, model: job.model };
  const request = (body: unknown) => new Request("http://localhost/", { method: "PUT", body: JSON.stringify(body) });
  const verdict = async (response: Response) => {
    const answer = await response.json() as { ok?: boolean; message?: string };
    return answer.ok ? null : answer.message ?? "no verdict";
  };
  if (job.kind === "key test") {
    const reason = await verdict(await handleAddKey(request({ key }), learner, provider, { ...store, embeddedLocalMode: false }));
    // The other jobs still say what works with this key.
    if (reason !== null) saveProviderKey(learner.id, provider, key, {}, store);
    return reason;
  }
  if (job.kind === "recorded speech" || job.kind === "live speech") {
    saveTaskChoice(learner.id, "dictation", choice, null, store);
    return verdict(await handleCheckModel(request({ task: "dictation", ...choice }), learner,
      { ...store, ...(realtimeSocketFactory ? { realtimeSocketFactory } : {}) }));
  }
  for (const task of ["writing", "practice", "answers"] as const) saveTaskChoice(learner.id, task, choice, null, store);
  const now = new Date();
  const providerAccess = providerAccessForLearner(learner, store);
  if (job.kind === "check") {
    await proofread(learner, { requestId: newId(), text: "She go to the office yesterday." }, { db, now, providerAccess });
  } else if (job.kind === "practice answer") {
    await evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "resolve", meaning: "find a solution to a problem",
      partOfSpeech: "verb", response: "We resolved the problem before lunch.",
    }, { db, now, providerAccess });
  } else {
    // The clean-up itself hides a failure and keeps the spoken text, so the
    // same request is made here with its error visible.
    const config = getConfig();
    const spoken = "um i will send the report tomorrow";
    await runReservedChat({
      db, now, config, providerAccess, tier: DICTATION_CLEANUP_ROLE.tier,
      reservation: reserve({ learnerId: learner.id, kind: "proofread", role: "dictation_cleanup",
        requestId: `dictation-cleanup:${newId()}`, units: 1, maxCostMicros: 0 }, { db, now, config }),
      chat: { messages: buildCleanupMessages(spoken), jsonSchema: DICTATION_JSON_SCHEMA,
        maxTokens: DICTATION_CLEANUP_ROLE.maxTokens, temperature: DICTATION_CLEANUP_ROLE.temperature },
      parse: (content) => parseCleanup(content, spoken),
    });
  }
  return null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = args.indexOf("--only");
  const only = at >= 0 ? (args[at + 1] ?? "").split(",").filter(Boolean) : [];
  const unknown = [...args.filter((arg, index) => arg !== "--dry-run" && !(at >= 0 && (index === at || index === at + 1))),
    ...only.filter((name) => !(name in KEY_NAMES))];
  if (unknown.length || (at >= 0 && !only.length)) {
    console.error(`Usage: npm run check:providers -- [--dry-run] [--only ${Object.keys(KEY_NAMES).join(",")}]`);
    process.exitCode = 2;
    return;
  }
  const keys: Record<string, string> = {};
  for (const [provider, name] of Object.entries(KEY_NAMES)) {
    if (process.env[name]) keys[provider] = process.env[name];
    // The engine would take these two for the operator's own keys.
    delete process.env[name];
  }
  delete process.env.GLOSSY_MODEL_MOCK;
  const failed = await checkProviders({ keys, only, dryRun: args.includes("--dry-run"), write: (line) => console.log(line) });
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`The check stopped: ${error instanceof Error ? error.name : "unknown"}`);
    process.exitCode = 1;
  });
}
