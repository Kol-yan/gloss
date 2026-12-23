import { afterEach, describe, expect, it } from "vitest";
import { hashText } from "@/lib/text";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import { learnerStatus } from "@/server/auth/status";
import type { Learner } from "@/server/auth/sessions";
import { reserve } from "@/server/budget";
import { testConfig, createTempDb, insertLearner, type TempDb } from "./helpers/db";
import { detect } from "@/server/detect/service";
import { errorResponse } from "@/server/http";
import { serverMeta } from "@/server/version";
import { createApi } from "../../extension/lib/api.mjs";
import { accountLines } from "../../extension/lib/status.mjs";

let temp: TempDb | undefined;

afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

describe("connection quota", () => {
  it("uses the detect quota shown by the actual AI check path", async () => {
    temp = createTempDb();
    const config = testConfig({ OPENROUTER_API_KEY: `sk-or-v1-${"a".repeat(24)}` });
    const deps = { config, db: temp.db, now: new Date("2026-11-18T12:00:00.000Z") };
    const id = insertLearner(temp.db, "local");
    const learner: Learner = { id, displayName: "Test learner", quotaProfile: "local", fundingSource: "hosted" };

    for (let used = 0; used < 150; used += 1) {
      reserve({ learnerId: id, kind: "detect", requestId: `detect-${used}`, units: 1, maxCostMicros: 0 }, deps);
    }

    let usedUpMessage: string | undefined;
    const requestPaths: string[] = [];
    const api = createApi({
      resolveOrigin: async () => ({ origin: "http://127.0.0.1:4999" }),
      randomId: () => "detect-after-limit",
      fetch: async (url: string, init?: RequestInit) => {
        const pathname = new URL(url).pathname;
        requestPaths.push(pathname);
        if (pathname === "/api/me") return Response.json(learnerStatus(learner, deps));
        if (pathname === "/api/meta") return Response.json(serverMeta());
        if (pathname === "/api/detect") {
          try {
            return Response.json(await detect(learner, JSON.parse(String(init?.body)), deps));
          } catch (error) {
            const response = errorResponse(error);
            usedUpMessage = (await response.clone().json()).error.message;
            return response;
          }
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });

    const text = "A clear sentence for the exhausted quota.";
    const check = await api.detect([{ text, hash: await hashText(text) }]);
    const connection = await api.me();

    expect(requestPaths).toEqual(["/api/detect", "/api/me", "/api/meta"]);
    expect(check).toEqual({ ok: false, error: "quota" });
    expect(usedUpMessage).toBe(TODAY_FREE_CHECKS_USED_UP);
    expect(connection).toMatchObject({ ok: true, checks: { used: 150, limit: 150 } });
    expect(accountLines(connection).text).toBe("Connected to gloss · 0 of 150 checks left today");
  });
});
