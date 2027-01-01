import { describe, expect, it } from "vitest";
import { errorFromResponse, createApi } from "../extension/lib/api.mjs";
import { accountLines } from "../extension/lib/status.mjs";
import { harness, type Message } from "./helpers/writing-controller-harness";

// The window names the real reason, and never one that sends the person to look
// for something that does not exist.
async function windowAfter(options: Parameters<typeof harness>[0], text = "She go to school today.") {
  const h = harness(options);
  const input = h.field("");
  await h.flush();
  h.change(input, text);
  await h.advance(5_000);
  return h.panel.model as Message;
}
const noStatus = (answer: Message) => ({ handler: (message: Message) => message.type === "status" ? { ok: false, ...answer } : undefined });
const noCheck = (answer: Message) => ({ handler: (message: Message) => message.type === "check" && !message.cacheOnly ? { ok: false, ...answer } : undefined });

describe("the window names the real reason", () => {
  it("without an app nobody is asked to sign in", async () => {
    for (const [answer, note] of [
      [{ error: "signed_out", noApp: true }, "Spelling and grammar work. AI needs gloss for Mac."],
      [{ error: "signed_out", macOnly: true }, "AI and My words work only with gloss for Mac."],
      [{ error: "signed_out" }, "Open gloss in this browser to use AI checks."],
    ] as const) {
      const model = await windowAfter(noStatus(answer));
      expect(model.notChecked).toBe(note);
      expect(model.notChecked).not.toMatch(/sign in/iu);
    }
  });

  it("a connection that is not there is not called offline", async () => {
    for (const [error, reason, action] of [
      ["app_closed", /gloss for Mac is not open/u, "Open gloss"],
      ["unreachable", /gloss is not answering/u, "Try again"],
      ["unavailable", /gloss could not answer/u, "Try again"],
      ["not_allowed", /Allow gloss to reach websites/u, "Try again"],
      ["settings", /address under Advanced/u, "Try again"],
      ["mac_unlinked", /can't connect to gloss for Mac/u, "Try again"],
    ] as const) {
      const { statusLine } = await windowAfter(noStatus({ error }));
      expect(statusLine, error).toMatchObject({ text: "Not connected", reason: expect.stringMatching(reason), action: { label: action } });
    }
  });

  it("opens the app when it is closed", async () => {
    const h = harness(noStatus({ error: "app_closed" }));
    h.field("She go to school.");
    await h.flush();
    await h.advance(1_000);
    h.panel.handlers.onStatusAction();
    expect(h.messages.filter((message) => message.type === "open")).toEqual([{ type: "open", target: "mac" }]);
  });

  it("a provider that asked to wait is named, with the time", async () => {
    const wait = { error: "rate_limited", retryAt: 1_800_000_600_000, task: "writing" };
    expect((await windowAfter(noCheck({ ...wait, fallbackConfigured: false }))).statusLine)
      .toMatchObject({ text: "AI asked to wait", reason: expect.stringMatching(/^AI checks resume by .+ No fallback is set\./u) });
    expect((await windowAfter(noCheck({ ...wait, fallbackConfigured: true }))).statusLine)
      .toMatchObject({ text: "AI asked to wait", reason: expect.stringMatching(/Your model and its fallback both asked to wait\./u) });
  });

  it("a check that did not finish says what went wrong", async () => {
    for (const [answer, reason] of [
      [{ error: "slow" }, /too long/u],
      [{ error: "unreachable" }, /gloss stopped answering/u],
      [{ error: "unavailable", reason: "Your local model isn't running. Start Ollama or LM Studio, then try again." }, /local model isn't running/u],
      [{ error: "unavailable" }, /could not finish/u],
    ] as const) {
      expect((await windowAfter(noCheck(answer))).statusLine).toMatchObject({ text: "Check didn't finish", reason: expect.stringMatching(reason) });
    }
  });

  it("AI that is switched off in gloss is not a failed check", async () => {
    expect(errorFromResponse(503, { error: { code: "ai_disabled" } })).toBe("paused");
    const model = await windowAfter(noCheck({ error: "paused" }));
    expect(model.notChecked).toMatch(/^AI checking isn't available/u);
    // Also where the window has words or suggestions to show instead of a note.
    expect(model.statusLine).toMatchObject({ text: "AI checks are off", action: null });
    expect(accountLines({ ok: true, byok: true, aiEnabled: false, origin: "http://127.0.0.1:43180" }).note).toBe("AI checks are off in gloss.");
  });

  it("the background passes on why the person's own model did not answer, and nothing else", async () => {
    const ask = (error: unknown) => createApi({
      fetch: async () => new Response(JSON.stringify({ error }), { status: 503 }),
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }), randomId: () => "r",
    }).check("A sentence to check.");
    expect(await ask({ code: "model_unavailable", message: "Your local model isn't running.", localProblem: "offline" }))
      .toEqual({ ok: false, error: "unavailable", reason: "Your local model isn't running." });
    expect(await ask({ code: "model_unavailable", message: "Server text." })).toEqual({ ok: false, error: "unavailable" });
  });
});

describe("text AI did not read is not called good for it", () => {
  it("says so when every line is too short for AI", async () => {
    const model = await windowAfter({}, "Thanks, Anna");
    expect(model.notChecked).toBe("Too short for AI. Checked on this device only.");
  });

  it("says so under a good text with a short line in it", async () => {
    const model = await windowAfter({}, "She went to school today.\nThanks, Anna");
    expect(model.notChecked).toBe("");
    expect(model.checksNotice).toBe("Lines under three words were checked without AI.");
    expect((await windowAfter({}, "She went to school today.")).checksNotice).toBe("");
  });
});
