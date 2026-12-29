import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse, NO_QUOTA } from "@/shared/contracts";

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
import { createLocalSession } from "@/server/auth/local-session";
import { setAiEnabled } from "@/server/budget";
import { closeDb, getDb } from "@/server/db";

let dir: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "glossy-routes-"));
  for (const key of ["GLOSSY_DATABASE_PATH", "AI_ENABLED", "OPENROUTER_API_KEY"]) {
    saved[key] = process.env[key];
  }
  process.env.GLOSSY_DATABASE_PATH = path.join(dir, "routes.db");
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

const meRequest = () => new Request("http://localhost:3000/api/me");

function signIn() {
  sessionCookie = createLocalSession().sessionToken;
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

  it("answers that there is no quota, which installed clients still read", async () => {
    signIn();
    const body = MeResponse.parse(await (await me(meRequest())).json());
    expect(body.learner.displayName).toBe("You");
    expect(body.aiEnabled).toBe(true);
    expect(body.quotas).toEqual({ proofread: NO_QUOTA, detect: NO_QUOTA, evaluate: NO_QUOTA, practice: NO_QUOTA, asrSeconds: NO_QUOTA });
    expect(body.checkQuota).toEqual(NO_QUOTA);
  });

  it("reports aiEnabled false for the kill switch", async () => {
    signIn();

    setAiEnabled(false);
    expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(false);

    setAiEnabled(true);
    expect(MeResponse.parse(await (await me(meRequest())).json()).aiEnabled).toBe(true);
  });

  it("disables hosted AI when the owner OpenRouter key is missing or invalid", async () => {
    signIn();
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
