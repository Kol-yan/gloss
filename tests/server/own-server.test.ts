// The person's own server ("OpenAI Compatible"): what it is asked, what happens
// when it refuses, and that writing leaves room for a dictation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { resetModelFailureLog } from "@/server/budget/model-call";
import { getConfig } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/service";
import { RateLimitedError } from "@/server/errors";
import { newId } from "@/server/ids";
import { providerAccessForLearner } from "@/server/models/access";
import { forgetRefusals } from "@/server/models/chat-request";
import { saveProviderKey } from "@/server/models/key-store";
import { saveTaskChoice } from "@/server/models/screen";
import { proofread } from "@/server/proofread/service";
import { createTempDb, type TempDb } from "./helpers/db";

const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/server/models/key-test", async (original) => ({
  ...await original<typeof import("@/server/models/key-test")>(), createPinnedCustomFetcher: () => transport.send,
}));

const DICTATED = "i will send the report tomorrow";
const SECRET = Buffer.alloc(32, 9);
let temp: TempDb;
let learner: ReturnType<typeof createByokSession>["learner"];
const options = () => ({ db: temp.db, secret: SECRET });
const bodies = () => transport.send.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
const reply = (content: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] });
const answerFor = (init: RequestInit) => {
  return String(init.body).includes(DICTATED) ? reply({ text: "I will send the report tomorrow." }) : reply({ suggestions: [] });
};
const cleanUp = () => cleanDictationFinal(learner.id, DICTATED,
  providerAccessForLearner(learner, options()), { db: temp.db, now: new Date(), config: getConfig() });
const check = (text: string) => proofread(learner, { requestId: newId(), text },
  { db: temp.db, now: new Date(), providerAccess: providerAccessForLearner(learner, options()) });

beforeEach(() => {
  temp = createTempDb();
  learner = createByokSession({ db: temp.db }).learner;
  forgetRefusals();
  resetModelFailureLog();
  transport.send.mockReset();
  saveProviderKey(learner.id, "custom", ["custom", "fixture", "credential"].join("-"),
    { address: "https://models.example.com/v1", models: ["fast-1", "fast-2"] }, options());
  for (const task of ["writing", "answers"] as const) saveTaskChoice(learner.id, task, { provider: "custom", model: "fast-1" }, null, options());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => { temp.cleanup(); vi.restoreAllMocks(); });

describe("the person's own server", () => {
  it("is asked to think little", async () => {
    transport.send.mockImplementation(async (_url: string, init: RequestInit) => answerFor(init));
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toMatchObject({ model: "fast-1", reasoning_effort: "low", response_format: { type: "json_schema" } });
  });

  it.each([
    ["names the field", { error: { message: "Unrecognized request argument supplied: reasoning_effort" } }],
    ["names nothing", { error: { message: "Bad request" } }],
  ])("gets the request again without the effort when it %s, and is not asked twice", async (_name, refusal) => {
    transport.send.mockImplementation(async (_url: string, init: RequestInit) =>
      "reasoning_effort" in (JSON.parse(String(init.body)) as object) ? Response.json(refusal, { status: 400 }) : answerFor(init));
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    expect(bodies()).toHaveLength(2);
    // The strict format and the temperature stay: nothing was said against them.
    expect(bodies()[1]).toMatchObject({ temperature: 0, response_format: { type: "json_schema" } });
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    expect(bodies()).toHaveLength(3);
    expect(bodies()[2]).not.toHaveProperty("reasoning_effort");
  });

  it("still works when it also refuses strict answers without a word about it", async () => {
    transport.send.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { reasoning_effort?: string; response_format: { type: string } };
      return body.reasoning_effort || body.response_format.type === "json_schema"
        ? Response.json({ error: { message: "Bad request" } }, { status: 400 }) : answerFor(init);
    });
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    expect(bodies()).toHaveLength(3);
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    expect(bodies()).toHaveLength(4);
  });

  it("edits a dictation while two text checks are out, and takes no third check", async () => {
    const open: (() => void)[] = [];
    transport.send.mockImplementation((_url: string, init: RequestInit) => {
      const answer = answerFor(init);
      return String(init.body).includes(DICTATED) ? Promise.resolve(answer)
        : new Promise<Response>((resolve) => { open.push(() => resolve(answer)); });
    });
    const checks = [check("She go to school every day."), check("We was late again today.")];
    await vi.waitFor(() => expect(open).toHaveLength(2));
    await expect(check("He do not know the answer.")).rejects.toBeInstanceOf(RateLimitedError);
    expect(await cleanUp()).toBe("I will send the report tomorrow.");
    for (const answer of open) answer();
    await Promise.allSettled(checks);
  });
});
