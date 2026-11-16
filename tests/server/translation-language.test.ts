import { describe, expect, it, vi } from "vitest";
import { MeResponse, TranslationLanguageResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as saveLanguage } from "@/app/api/settings/translation-language/route";
import { GET as getMe } from "@/app/api/me/route";
import { db, installApp, login, session } from "./helpers/app";

installApp();

function post(body: unknown, origin = "http://localhost") {
  return saveLanguage(new Request("http://localhost/api/settings/translation-language", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

describe("translation language settings", () => {
  it("changes the authenticated learner's setting and exposes it through /api/me", async () => {
    const learner = login("pilot").learner.id;
    const response = await post({ translationLanguage: "es" });
    expect(response.status).toBe(200);
    expect(TranslationLanguageResponse.parse(await response.json())).toEqual({ translationLanguage: "es" });
    expect(db().prepare("SELECT translation_language FROM learners WHERE id = ?").get(learner))
      .toEqual({ translation_language: "es" });

    const me = MeResponse.parse(await (await getMe(new Request("http://localhost/api/me"))).json());
    expect(me.learner.translationLanguage).toBe("es");
  });

  it("stores the no translation choice and rejects cross-origin writes", async () => {
    const learner = login("pilot").learner.id;
    expect((await post({ translationLanguage: "none" })).status).toBe(200);
    expect(db().prepare("SELECT translation_language FROM learners WHERE id = ?").get(learner))
      .toEqual({ translation_language: "none" });

    expect((await post({ translationLanguage: "fr" }, "https://outside.invalid")).status).toBe(403);
    expect(db().prepare("SELECT translation_language FROM learners WHERE id = ?").get(learner))
      .toEqual({ translation_language: "none" });
  });

  it("requires an authenticated session", async () => {
    session.cookie = undefined;
    expect((await post({ translationLanguage: "en" })).status).toBe(401);
  });
});
