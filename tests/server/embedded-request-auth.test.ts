import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as meRoute } from "@/app/api/me/route";
import { PUT as providerKeysPut } from "@/app/api/desktop/provider-keys/route";
import { PUT as aiKeyPut } from "@/app/api/ai-settings/keys/[provider]/route";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { requireLearner } from "@/server/auth/request";
import { createGuestSession } from "@/server/auth/guest";
import { getConfig } from "@/server/config";
import { UnauthorizedError } from "@/server/errors";
import { getDb } from "@/server/db";
import { installApp, requestHeaders, session } from "./helpers/app";

installApp();

const ENV_KEYS = ["GLOSSY_EMBEDDED_LOCAL_MODE", "GLOSSY_PUBLIC_URL", "GLOSSY_EMBEDDED_LOCAL_SECRET"];
let previous = new Map<string, string | undefined>();

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const saved = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function cleanup() {
  const db = getDb();
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM usage_reservations").run();
  db.prepare("DELETE FROM guest_enrollments").run();
  db.prepare("DELETE FROM learners").run();
  db.prepare("DELETE FROM settings WHERE key = 'embedded_local_learner_id'").run();
}

beforeEach(() => {
  previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  session.cookie = undefined;
  cleanup();
});

afterEach(() => {
  cleanup();
  requestHeaders.values = new Headers({ host: "localhost:3000" });
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("embedded session header", () => {
  it("authenticates extension requests with the app-issued session", async () => {
    await withEnv({
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
      GLOSSY_EMBEDDED_LOCAL_SECRET: "test-only-launch-secret",
    }, async () => {
      const redemption = createEmbeddedLocalSession({ config: getConfig() });
      requestHeaders.values = new Headers({
        host: "127.0.0.1:43180",
        "x-gloss-session": redemption.sessionToken,
        "x-gloss-learner": redemption.learner.id,
      });

      await expect(requireLearner()).resolves.toMatchObject({ id: redemption.learner.id });
      const response = await meRoute(new Request("http://127.0.0.1:43180/api/me", {
        headers: { "x-gloss-session": redemption.sessionToken },
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).learner.id).toBe(redemption.learner.id);
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  });

  it("ignores X-Gloss-Session in hosted mode", async () => {
    await withEnv({
      GLOSSY_EMBEDDED_LOCAL_MODE: "false",
      GLOSSY_PUBLIC_URL: "https://gloss.example",
      GLOSSY_EMBEDDED_LOCAL_SECRET: "test-only-launch-secret",
    }, async () => {
      const guest = createGuestSession("hosted-header-test", { config: getConfig() });
      requestHeaders.values = new Headers({
        host: "localhost:3000",
        "x-gloss-session": guest.sessionToken,
      });

      await expect(requireLearner()).rejects.toBeInstanceOf(UnauthorizedError);
    });
  });
});

describe("embedded provider key channel", () => {
  it("rejects key pushes and key writes without the current launch secret", async () => {
    await withEnv({
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
      GLOSSY_EMBEDDED_LOCAL_SECRET: "test-only-launch-secret",
    }, async () => {
      const headers = { host: "127.0.0.1:43180", "content-type": "application/json" };
      const push = await providerKeysPut(new Request("http://127.0.0.1:43180/api/desktop/provider-keys", {
        method: "PUT", headers, body: JSON.stringify({ credentials: [] }),
      }));
      const add = await aiKeyPut(new Request("http://127.0.0.1:43180/api/ai-settings/keys/groq", {
        method: "PUT", headers, body: JSON.stringify({ key: "test-only-not-a-provider-key" }),
      }), { params: Promise.resolve({ provider: "groq" }) });
      expect(push.status).toBe(403);
      expect(add.status).toBe(403);
    });
  });

  it("requires both the launch secret and learner session for an authorized push", async () => {
    await withEnv({
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
      GLOSSY_EMBEDDED_LOCAL_SECRET: "test-only-launch-secret",
    }, async () => {
      requestHeaders.values = new Headers({ host: "127.0.0.1:43180" });
      const response = await providerKeysPut(new Request("http://127.0.0.1:43180/api/desktop/provider-keys", {
        method: "PUT",
        headers: {
          host: "127.0.0.1:43180",
          "x-gloss-local-secret": "test-only-launch-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ credentials: [] }),
      }));
      expect(response.status).toBe(401);
    });
  });
});
