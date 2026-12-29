import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as byokRoute } from "@/app/api/access/byok/route";
import { PROVIDER_KEY_HEADER } from "@/server/models/access";
import { getDb } from "@/server/db";
import { installApp, session } from "./helpers/app";

installApp();

const VALID_KEY = "sk-or-v1-" + "k".repeat(24);

async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function productionEnv(publicUrl: string): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    GLOSSY_MODEL_MOCK: "false",
    GLOSSY_PUBLIC_URL: publicUrl,
    GLOSS_LOCAL_GUEST_ACCESS: undefined,
    META_API_KEY: "test-only-meta-key",
    OPENROUTER_API_KEY: "test-only-or-key",
  };
}

function byokRequest(origin: string, host: string, key: string | null = VALID_KEY): Request {
  return new Request(`${origin}/api/access/byok`, {
    method: "POST",
    body: "{}",
    headers: {
      "content-type": "application/json",
      origin,
      "sec-fetch-site": "same-origin",
      host,
      ...(key ? { [PROVIDER_KEY_HEADER]: key } : {}),
    },
  });
}

const learnerCount = () => Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n);
const sessionCount = () => Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n);

describe("browser BYOK enrollment in embedded local mode", () => {
  beforeEach(() => {
    session.cookie = undefined;
    getDb().prepare("DELETE FROM sessions").run();
    getDb().prepare("DELETE FROM learners WHERE quota_profile = 'byok'").run();
  });

  afterEach(() => {
    session.cookie = undefined;
    getDb().prepare("DELETE FROM sessions").run();
    getDb().prepare("DELETE FROM learners WHERE quota_profile = 'byok'").run();
  });

  it("refuses POST /api/access/byok in embedded mode without creating a learner or session", async () => {
    const origin = "http://127.0.0.1:4388";
    const host = "127.0.0.1:4388";
    await withEnv({
      ...productionEnv(origin),
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_EMBEDDED_LOCAL_SECRET: "test-only-launch-secret",
    }, async () => {
      const learnersBefore = learnerCount();
      const sessionsBefore = sessionCount();

      for (const key of [VALID_KEY, null]) {
        const response = await byokRoute(byokRequest(origin, host, key));
        expect(response.status).toBe(403);
        const error = ApiError.parse(await response.json()).error;
        expect(error.code).toBe("invalid_request");
        expect(error.message).toMatch(/gloss Mac app/);
        expect(response.headers.get("set-cookie")).toBeNull();
      }

      expect(learnerCount()).toBe(learnersBefore);
      expect(sessionCount()).toBe(sessionsBefore);
    });
  });

  it("still accepts same-origin browser BYOK enrollment in a copy run from source", async () => {
    const origin = "http://localhost:3000";
    const host = "localhost:3000";
    await withEnv({ ...productionEnv(origin), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      const learnersBefore = learnerCount();
      const response = await byokRoute(byokRequest(origin, host));
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toContain("glossy_session=");
      expect(learnerCount()).toBe(learnersBefore + 1);
    });
  });
});
