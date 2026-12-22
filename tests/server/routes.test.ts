import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextResponse } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse } from "@/shared/contracts";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";

// The handlers run outside a Next request here, so the two request-scoped
// helpers are replaced; everything else (cookies, redirects, SQL) is real.
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "glossy_session_3000" && sessionCookie ? { name, value: sessionCookie } : undefined,
  }),
  headers: async () => new Headers({ host: "localhost:3000" }),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

import { GET as me } from "@/app/api/me/route";
import { POST as join } from "@/app/join/[token]/continue/route";
import { createInvite } from "@/server/auth/invites";
import { getSessionCookieName } from "@/server/auth/sessions";
import { reserve, setAiEnabled } from "@/server/budget";
import { errorResponse } from "@/server/http";
import { QuotaExceededError } from "@/server/errors";
import { closeDb, getDb } from "@/server/db";

let dir: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "glossy-routes-"));
  for (const key of ["GLOSSY_DATABASE_PATH", "DAILY_BUDGET_USD", "AI_ENABLED", "OPENROUTER_API_KEY"]) {
    saved[key] = process.env[key];
  }
  process.env.GLOSSY_DATABASE_PATH = path.join(dir, "routes.db");
  process.env.DAILY_BUDGET_USD = "1";
  process.env.AI_ENABLED = "true";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "a".repeat(16);
});

afterAll(() => {
  closeDb();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  sessionCookie = undefined;
  getDb().prepare("DELETE FROM usage_reservations").run();
  setAiEnabled(true);
});

// Redeems an invite the way the join page's form does.
const joinRequest = async (token: string) =>
  (await join(
    new Request(`http://localhost:3000/join/${token}/continue`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", origin: "http://localhost:3000" },
    }),
    { params: Promise.resolve({ token }) },
  )) as NextResponse;

const meRequest = () => new Request("http://localhost:3000/api/me");
const sessionCookieName = getSessionCookieName(meRequest());

function newInvite(maxUses = 1, profile: "pilot" | "judge" | "owner" = "judge") {
  return createInvite({ label: "Route test", maxUses, quotaProfile: profile }).token;
}

describe("GET /api/me", () => {
  it("answers 401 with an ApiError when there is no session", async () => {
    const response = await me(meRequest());
    expect(response.status).toBe(401);
    const body = ApiError.parse(await response.json());
    expect(body.error.code).toBe("unauthorized");
    expect(body.error.message.length).toBeLessThan(100);
  });

  it("answers 401 for an unknown session token", async () => {
    sessionCookie = "q".repeat(43);
    expect((await me(meRequest())).status).toBe(401);
  });

  it("returns quotas used today versus the limit", async () => {
    const joined = await joinRequest(newInvite(1, "pilot"));
    sessionCookie = joined.cookies.get(sessionCookieName)?.value;

    let body = MeResponse.parse(await (await me(meRequest())).json());
    expect(body.learner.displayName).toBe("Route test 1");
    expect(body.aiEnabled).toBe(true);
    expect(body.quotas).toEqual({
      proofread: { used: 0, limit: 20 },
      detect: { used: 0, limit: 100 },
      evaluate: { used: 0, limit: 12 },
      practice: { used: 0, limit: 280 },
      asrSeconds: { used: 0, limit: 180 },
    });

    reserve({ learnerId: body.learner.id, kind: "detect", requestId: "detect-1", units: 1, maxCostMicros: 1000 });
    body = MeResponse.parse(await (await me(meRequest())).json());
    expect(body.quotas.detect).toEqual({ used: 1, limit: 100 });
    expect(body.checkQuota).toEqual(body.quotas.detect);
    for (let used = 2; used <= 100; used += 1) {
      reserve({ learnerId: body.learner.id, kind: "detect", requestId: `detect-${used}`, units: 1, maxCostMicros: 0 });
    }
    body = MeResponse.parse(await (await me(meRequest())).json());
    expect(body.checkQuota).toEqual({ used: 100, limit: 100 });
    let quotaError: unknown;
    try {
      reserve({
        learnerId: body.learner.id,
        kind: "detect",
        requestId: "detect-over-limit",
        units: 1,
        maxCostMicros: 0,
      });
    } catch (error) {
      quotaError = error;
    }
    expect(quotaError).toBeInstanceOf(QuotaExceededError);
    const quotaFailure = ApiError.parse(await errorResponse(quotaError).json());
    expect(quotaFailure.error.message).toBe(TODAY_FREE_CHECKS_USED_UP);

    reserve({
      learnerId: body.learner.id,
      kind: "asrSeconds",
      requestId: "r1",
      units: 45,
      maxCostMicros: 1000,
    });
    body = MeResponse.parse(await (await me(meRequest())).json());
    expect(body.quotas.asrSeconds).toEqual({ used: 45, limit: 180 });
  });

  it("reports aiEnabled false for the kill switch and for a spent ceiling", async () => {
    const joined = await joinRequest(newInvite(1, "owner"));
    sessionCookie = joined.cookies.get(sessionCookieName)?.value;
    const learnerId = MeResponse.parse(await (await me(meRequest())).json()).learner.id;

    setAiEnabled(false);
    expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(false);

    setAiEnabled(true);
    expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(true);
    const spent = getDb()
      .prepare("SELECT COALESCE(SUM(max_cost_micros), 0) AS n FROM usage_reservations")
      .get();
    reserve({
      learnerId,
      kind: "proofread",
      requestId: "drain",
      units: 1,
      maxCostMicros: 1_000_000 - Number(spent?.n ?? 0),
    });
    expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(false);
  });

  it("disables hosted AI when the owner OpenRouter key is missing or invalid", async () => {
    const joined = await joinRequest(newInvite(1, "pilot"));
    sessionCookie = joined.cookies.get(sessionCookieName)?.value;
    const validKey = process.env.OPENROUTER_API_KEY;
    try {
      delete process.env.OPENROUTER_API_KEY;
      expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(false);
      process.env.OPENROUTER_API_KEY = "invalid";
      expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(false);
      process.env.OPENROUTER_API_KEY = validKey!;
      expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(true);
    } finally {
      if (validKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = validKey;
    }
  });
});
