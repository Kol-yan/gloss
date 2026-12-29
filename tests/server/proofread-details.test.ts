import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as detailsRoute } from "@/app/api/proofread/details/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { createByokSession } from "@/server/auth/byok";
import { getDb } from "@/server/db";
import { saveProviderKey } from "@/server/models/key-store";
import { saveModelPreferences } from "@/server/models/settings";
import { LOCAL_NO_KEY } from "@/shared/ai-settings";
import { fetchMock, installApp, login, session } from "./helpers/app";
import {
  detailsTextsEligible,
  parseProofreadDetails,
} from "../../src/server/proofread/details";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();
afterEach(() => vi.unstubAllEnvs());

const HEAVY = "Due to the fact that the parts were late, the installation has not been started yet.";
const CLEAR = "Because the parts were late, the installation has not started yet.";

function answer(reason: string, rewriteText = "", rewriteReason = "") {
  return JSON.stringify({ reason, rewrite_text: rewriteText, rewrite_reason: rewriteReason });
}

describe("proofread details", () => {
  it("returns a finished empty result when no detail is usable", () => {
    expect(parseProofreadDetails(answer(" ", " ", " "), HEAVY, true)).toEqual({});
  });

  it("keeps a safe English rewrite with its reason", () => {
    expect(parseProofreadDetails(answer("This fixes the sentence.", CLEAR, "The opening is shorter."), HEAVY, true))
      .toEqual({
        reason: "This fixes the sentence.",
        rewrite: { text: CLEAR, reason: "The opening is shorter." },
      });
  });

  it("drops a rewrite that changes a number", () => {
    const corrected = "The delivery of the 15 boxes will be made on Monday.";
    expect(parseProofreadDetails(
      answer("This fixes the sentence.", "The 50 boxes will arrive Monday.", "Shorter."),
      corrected,
      true,
    )).toEqual({ reason: "This fixes the sentence." });
  });

  it("does not return rewrites when the language guard disallows English", () => {
    expect(parseProofreadDetails(answer("This fixes the sentence.", CLEAR, "Shorter."), HEAVY, false))
      .toEqual({ reason: "This fixes the sentence." });
  });

  it("rejects malformed model output", () => {
    expect(parseProofreadDetails("not json", HEAVY, true)).toBeNull();
  });

  it("checks the language of both texts", () => {
    expect(detailsTextsEligible(["This is in English.", "This is also English."], ["en"])).toBe(true);
    expect(detailsTextsEligible(["This is in English.", "Das ist ein deutscher Satz."], ["en"])).toBe(false);
  });
});

describe("opening a local correction", () => {
  const original = "We will recieve a new shipment tomorrow.";
  const corrected = "We will receive a new shipment tomorrow.";

  function post(route: (request: Request) => Promise<Response>, body: unknown) {
    return route(new Request("http://localhost/api/proofread", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
  }

  function dispatches(learnerId: string) {
    return getDb().prepare(`SELECT actual_cost_micros AS cost FROM usage_reservations r
      JOIN budget_dispatches d ON r.id = d.reservation_id WHERE r.learner_id = ?`).all(learnerId);
  }

  it("reserves once for the correction and once only when details are explicitly requested", async () => {
    const address = "http://127.0.0.1:4890/v1";
    vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", address);
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    vi.stubEnv("GLOSSY_KEY_SECRET", "fixture material ".repeat(3));
    const redemption = createByokSession();
    const learner = redemption.learner.id;
    session.cookie = redemption.sessionToken;
    const model = "text-model";
    saveProviderKey(learner, "local", LOCAL_NO_KEY, { address, models: [model] });
    const primary = { provider: "local", model };
    saveModelPreferences(learner, { tasks: { writing: { primary }, practice: { primary }, dictation: { primary } } });

    const checked = await post(proofreadRoute, { text: original, requestId: crypto.randomUUID() });
    expect(checked.status).toBe(200);
    expect((await checked.json()).suggestions).toMatchObject([{ replacement: "receive" }]);
    expect(dispatches(learner)).toEqual([{ cost: 0 }]);
    const details = await post(detailsRoute, { original, corrected, knownEpoch: 0 });
    expect(details.status).toBe(200);
    expect(await details.json()).toEqual({ reason: "This correction fixes a clear mistake while keeping the meaning." });
    expect(dispatches(learner)).toEqual([{ cost: 0 }, { cost: 0 }]);

    getDb().prepare("UPDATE learners SET text_epoch = 1 WHERE id = ?").run(learner);
    expect((await post(detailsRoute, { original, corrected, knownEpoch: 0 })).status).toBe(409);
    expect(dispatches(learner)).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not reserve or dispatch to a hosted provider", async () => {
    const { learner } = login();
    expect((await post(detailsRoute, { original, corrected })).status).toBeGreaterThanOrEqual(400);
    expect(dispatches(learner.id)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
