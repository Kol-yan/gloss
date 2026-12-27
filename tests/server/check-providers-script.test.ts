import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetRefusals } from "@/server/models/chat-request";
import { checkProviders, jobsFor, KEY_NAMES, SPENDING_CAP_USD } from "../../scripts/check-providers";
import { TEST_BYOK_KEY } from "./helpers/budgeted-model-call";
import { fakeProviders, type FakeCall } from "./helpers/fake-providers";

const KEY = TEST_BYOK_KEY;
const everyKey = Object.fromEntries(Object.keys(KEY_NAMES).map((provider) => [provider, KEY]));
let lines: string[];
const write = (line: string) => { lines.push(line); };

function install(answer?: (call: FakeCall) => Response | null) {
  const fake = fakeProviders({ keys: new Set([KEY]), answer });
  vi.stubGlobal("fetch", fake.fetcher);
  return fake;
}

// A live service that closes the door at once: these are tested with their adapters.
class ClosedSocket extends EventTarget {
  readyState = 3;
  readonly bufferedAmount = 0;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor() {
    super();
    setTimeout(() => {
      this.dispatchEvent(new Event("error"));
      this.onerror?.();
      this.dispatchEvent(new Event("close"));
      this.onclose?.({ code: 1006 });
    }, 0);
  }
  send(): void { throw new Error("closed"); }
  close(): void { /* Already closed. */ }
}
const refusedSocket = () => new ClosedSocket();

beforeEach(() => { lines = []; forgetRefusals(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("npm run check:providers", () => {
  it("runs every kind of request at every provider and never prints a key", async () => {
    const fake = install();
    // Only the three live models fail here: their service closes the door.
    expect(await checkProviders({ keys: everyKey, write, realtimeSocketFactory: refusedSocket }), lines.join("\n")).toBe(3);
    const said = lines.join("\n");
    for (const provider of Object.keys(KEY_NAMES)) {
      for (const job of jobsFor(provider)) {
        const line = lines.find((item) => item.startsWith(provider.padEnd(18) + job.kind.padEnd(20)));
        expect(line, `${provider} ${job.kind}`).toBeDefined();
        if (job.kind !== "live speech") expect(line).toContain("ok, ");
      }
    }
    expect(said).not.toContain(KEY);
    expect(said).not.toMatch(/bearer|authorization/i);
    expect(fake.chats().length).toBeGreaterThanOrEqual(8 * 4);
  });

  it("lists the calls in a dry run and sends nothing", async () => {
    const fake = install();
    expect(await checkProviders({ keys: { groq: KEY }, dryRun: true, write })).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(lines.join("\n")).toContain("api.groq.com");
    expect(lines.join("\n")).toContain("skipped, no OPENAI_API_KEY");
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("names the providers it skipped and asks only the ones it was told to", async () => {
    const fake = install();
    await checkProviders({ keys: { groq: KEY, openai: KEY }, only: ["groq", "mistral"], write });
    expect(new Set(fake.calls.map((call) => call.provider))).toEqual(new Set(["groq"]));
    expect(lines.join("\n")).toMatch(/mistral\s+skipped, no MISTRAL_API_KEY/);
    expect(lines.join("\n")).not.toContain("openai  ");
  });

  it("says the reason of a failure and stops at a wrong key", async () => {
    install();
    const wrong = ["sk", "or", "v1", "wrong", "key", "1234567890"].join("-");
    expect(await checkProviders({ keys: { groq: wrong }, write })).toBe(1);
    expect(lines[0]).toMatch(/FAILED.*That key did not work\. \(http_401\)/);
    expect(lines.filter((line) => line.startsWith("groq"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(wrong);
  });

  it("shows the provider's code when one kind of request fails", async () => {
    install((call) => JSON.stringify(call.body).includes("dictation_cleanup")
      ? Response.json({ error: { message: "secret upstream words" } }, { status: 400 }) : null);
    expect(await checkProviders({ keys: { groq: KEY }, only: ["groq"], write })).toBe(1);
    expect(lines.find((line) => line.includes("dictation clean-up"))).toMatch(/FAILED.*http_400/);
    expect(lines.join("\n")).not.toContain("secret upstream words");
  });

  it("never sends a request that could pass the spending cap", async () => {
    expect(SPENDING_CAP_USD).toBeLessThan(0.05);
    // An answer that spends the whole limit every time, at a cap for about one.
    const fake = install((call) => call.url.endsWith("/chat/completions") ? Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"answer":"yes"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: call.body.max_completion_tokens },
    }) : null);
    await checkProviders({ keys: { openai: KEY }, only: ["openai"], capUsd: 0.0015, write });
    expect(fake.chats()).toHaveLength(1);
    expect(lines.join("\n")).toContain("not sent: it could pass the spending cap");
  });
});
