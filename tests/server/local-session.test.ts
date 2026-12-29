import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as availabilityRoute, POST as localRoute } from "@/app/api/access/local/route";
import { POST as localDesktopRoute } from "@/app/api/access/local/desktop/route";
import { POST as handoffRoute } from "@/app/api/access/local/desktop/handoff/route";
import { GET as handoffOpenRoute } from "@/app/api/access/local/desktop/open/route";
import { findLearnerBySessionToken, getSessionCookieName, SESSION_TTL_SECONDS } from "@/server/auth/sessions";
import { proxy } from "@/proxy";
import { getDb } from "@/server/db";
import { fetchMock, installApp, session } from "./helpers/app";

installApp();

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

// A production build with placeholder model keys, not the mock server.
const productionEnv = (publicUrl: string) => ({
  NODE_ENV: "production",
  GLOSSY_MODEL_MOCK: "false",
  GLOSSY_PUBLIC_URL: publicUrl,
  GLOSS_LOCAL_GUEST_ACCESS: undefined,
  META_API_KEY: "test-only-meta-key",
  OPENROUTER_API_KEY: "test-only-or-key",
});

const localRequest = (path: string, origin: string, host: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  new Request(`${origin}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin", host, ...headers },
  });
const learnerCount = () => Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n);

beforeEach(() => {
  getDb().exec("DELETE FROM sessions; DELETE FROM learners; DELETE FROM settings WHERE key = 'embedded_local_learner_id'");
});

describe("sign-in of a copy run from source", () => {
  const ORIGIN = "http://localhost:4321";
  const HOST = "localhost:4321";
  const signIn = (headers: Record<string, string> = {}, body: unknown = {}) =>
    localRoute(localRequest("/api/access/local", ORIGIN, HOST, headers, body)) as Promise<NextResponse>;
  const available = async (headers: Record<string, string> = {}) =>
    (await availabilityRoute(new Request(`${ORIGIN}/api/access/local`, { headers: { host: HOST, ...headers } }))).json();

  it("creates a learner only on POST and returns a long-lived host-only session cookie", async () => {
    expect(await available()).toEqual({ available: true });
    expect(learnerCount()).toBe(0);

    const response = await signIn();
    const body = MeResponse.parse(await response.json());
    const cookie = response.cookies.get(getSessionCookieName(new Request(ORIGIN)));
    expect(body).toMatchObject({ accessMode: "hosted", learner: { displayName: "You" } });
    expect(cookie).toMatchObject({ name: "glossy_session_4321", httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_TTL_SECONDS });
    expect(cookie?.secure).toBe(false);
    expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    expect(findLearnerBySessionToken(cookie?.value)?.id).toBe(body.learner.id);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the learner of a browser that is already signed in", async () => {
    const first = await signIn();
    const { learner } = MeResponse.parse(await first.json());
    session.cookie = first.cookies.get("glossy_session_4321")?.value;
    // The cookie mock answers for port 3000.
    const repeated = await localRoute(localRequest("/api/access/local", "http://localhost:3000", "localhost:3000"));
    expect(MeResponse.parse(await repeated.json()).learner.id).toBe(learner.id);
    expect(learnerCount()).toBe(1);
  });

  it("refuses other sites and unexpected bodies", async () => {
    const crossSite = localRequest("/api/access/local", ORIGIN, HOST, { origin: "https://other.example", "sec-fetch-site": "cross-site" });
    expect(proxy(new NextRequest(crossSite))?.status).toBe(403);
    expect((await signIn({}, { unexpected: true })).status).toBe(400);
    expect((await localRoute(new Request(`${ORIGIN}/api/access/local`, { method: "POST", headers: { host: HOST } }))).status).toBe(400);
    expect(learnerCount()).toBe(0);
  });

  it.each([
    ["IPv4", "http://127.0.0.1:4123", "127.0.0.1:4123"],
    ["localhost", "http://localhost:5123", "localhost:5123"],
    ["Next's localhost URL with an IPv4 Host", "http://localhost:5623", "127.0.0.1:5623"],
    ["IPv6", "http://[::1]:6123", "[::1]:6123"],
  ])("works on loopback %s, and only when asked for", async (_name, origin, host) => {
    // Next adds these itself, so a local address in them is no reason to refuse.
    const headers = { "x-forwarded-for": "127.0.0.1", "x-forwarded-host": host, "x-forwarded-proto": "http" };
    await withEnv(productionEnv(origin), async () => {
      expect((await localRoute(localRequest("/api/access/local", origin, host, headers))).status).toBe(403);
      expect(learnerCount()).toBe(0);
    });
    await withEnv({ ...productionEnv(origin), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      expect((await localRoute(localRequest("/api/access/local", origin, host, headers))).status).toBe(200);
      expect(learnerCount()).toBe(1);
    });
  });

  it("refuses a public address, a proxy and a tunnel even when asked for", async () => {
    await withEnv({ ...productionEnv("https://gloss.example"), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      expect(await available()).toEqual({ available: false });
      expect((await signIn()).status).toBe(403);
    });
    await withEnv({ ...productionEnv(ORIGIN), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      const foreign: Record<string, string>[] = [{ host: "gloss.example" }, { host: "192.168.1.5:4321" }, { "x-forwarded-host": "gloss.example" }];
      for (const headers of foreign) {
        expect(await available(headers)).toEqual({ available: false });
        expect((await signIn(headers)).status).toBe(403);
      }
    });
    expect(learnerCount()).toBe(0);
  });
});

describe("sessions of the Mac app's engine", () => {
  it("issues an embedded session only with the launch secret and never through the local sign-in", async () => {
    const origin = "http://127.0.0.1:4377";
    const host = "127.0.0.1:4377";
    const launchSecret = "test-only-launch-secret";
    await withEnv({
      ...productionEnv(origin),
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_EMBEDDED_LOCAL_SECRET: launchSecret,
    }, async () => {
      expect(await (await availabilityRoute(new Request(`${origin}/api/access/local`, { headers: { host } }))).json()).toEqual({ available: true, localDesktop: true });

      const before = Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n);
      const missingSecret = await localDesktopRoute(localRequest("/api/access/local/desktop", origin, host));
      expect(missingSecret.status).toBe(403);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(before);
      const wrongSecret = await localDesktopRoute(localRequest("/api/access/local/desktop", origin, host, {
        "x-gloss-local-secret": "wrong-launch-secret",
      }));
      expect(wrongSecret.status).toBe(403);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(before);

      const app = await localDesktopRoute(localRequest("/api/access/local/desktop", origin, host, {
        "x-gloss-local-secret": launchSecret,
      })) as NextResponse;
      expect(app.status).toBe(200);
      const first = MeResponse.parse(await app.json());
      session.cookie = app.cookies.get("glossy_session")?.value;
      const repeatedApp = await localDesktopRoute(localRequest("/api/access/local/desktop", origin, host, {
        "x-gloss-local-secret": launchSecret,
      }));
      expect(repeatedApp.status).toBe(200);
      expect(MeResponse.parse(await repeatedApp.json()).learner.id).toBe(first.learner.id);
      const sessionsBefore = Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n);
      const web = await localRoute(localRequest("/api/access/local", origin, host)) as NextResponse;
      expect(web.status).toBe(403);
      expect(web.headers.get("set-cookie")).toBeNull();

      expect(first).toMatchObject({ accessMode: "byok", learner: { displayName: "You" } });
      expect(first.quotas.proofread?.unlimited).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners WHERE display_name = 'You'").get()?.n)).toBe(1);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(sessionsBefore);
    });
  });

  it("hands the embedded local session to a fresh browser through a one-time code", async () => {
    const origin = "http://127.0.0.1:4377";
    const host = "127.0.0.1:4377";
    const launchSecret = "test-only-launch-secret";
    await withEnv({
      ...productionEnv(origin),
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_EMBEDDED_LOCAL_SECRET: launchSecret,
    }, async () => {
      const handoffRequest = (body: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/access/local/desktop/handoff`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin", host, ...headers },
      });
      const openRequest = (query: string) => new Request(`${origin}/api/access/local/desktop/open?${query}`, {
        headers: { host },
      });

      // Without the launch secret nothing is minted and no learner appears.
      expect((await handoffRoute(handoffRequest({ to: "/practice" }))).status).toBe(403);
      expect((await handoffRoute(handoffRequest({ to: "/practice" }, { "x-gloss-local-secret": "wrong-launch-secret" }))).status).toBe(403);
      expect((await handoffRoute(handoffRequest({ to: "https://example.com" }, { "x-gloss-local-secret": launchSecret }))).status).toBe(400);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners WHERE display_name = 'You'").get()?.n)).toBe(0);

      const minted = await handoffRoute(handoffRequest({ to: "/practice" }, { "x-gloss-local-secret": launchSecret }));
      expect(minted.status).toBe(200);
      const { code } = await minted.json() as { code: string };
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // The browser exchange sets the ordinary session cookie for the same
      // learner the desktop session route creates, then redirects onward.
      const opened = await handoffOpenRoute(openRequest(`code=${code}&to=/practice`)) as NextResponse;
      expect(opened.status).toBe(303);
      expect(opened.headers.get("location")).toBe(`http://${host}/practice`);
      const cookie = opened.cookies.get("glossy_session")?.value ?? "";
      const learner = findLearnerBySessionToken(cookie);
      expect(learner?.displayName).toBe("You");

      // The code is single-use, and a tampered target never signs anyone in.
      expect((await handoffOpenRoute(openRequest(`code=${code}&to=/practice`))).status).toBe(403);

      const second = await handoffRoute(handoffRequest({ to: "/practice" }, { "x-gloss-local-secret": launchSecret }));
      const { code: secondCode } = await second.json() as { code: string };
      expect((await handoffOpenRoute(openRequest(`code=${secondCode}&to=/editor`))).status).toBe(403);

      // An expired code is refused and removed.
      const third = await handoffRoute(handoffRequest({ to: "/expressions" }, { "x-gloss-local-secret": launchSecret }));
      const { code: thirdCode } = await third.json() as { code: string };
      const { hashToken } = await import("@/server/auth/tokens");
      getDb().prepare("UPDATE settings SET value = ? WHERE key = ?").run(
        JSON.stringify({ to: "/expressions", expiresAt: new Date(Date.now() - 1000).toISOString() }),
        `embedded_browser_handoff:${hashToken(thirdCode)}`,
      );
      expect((await handoffOpenRoute(openRequest(`code=${thirdCode}&to=/expressions`))).status).toBe(403);
      expect(getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'embedded_browser_handoff:%'").get()).toEqual({ n: 0 });
    });
  });

  it("signs in two clean isolated browser contexts, each with a fresh code, and refuses repeats", async () => {
    const origin = "http://127.0.0.1:4377";
    const host = "127.0.0.1:4377";
    const launchSecret = "test-only-launch-secret";
    await withEnv({
      ...productionEnv(origin),
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_EMBEDDED_LOCAL_SECRET: launchSecret,
    }, async () => {
      const mint = async () => {
        const minted = await handoffRoute(new Request(`${origin}/api/access/local/desktop/handoff`, {
          method: "POST",
          body: JSON.stringify({ to: "/practice" }),
          headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin", host, "x-gloss-local-secret": launchSecret },
        }));
        expect(minted.status).toBe(200);
        return (await minted.json() as { code: string }).code;
      };
      // Each context is a clean cookie jar: it starts with no session and
      // no provider key, exactly like a new browser profile.
      const redeem = async (code: string, jar: { cookie?: string }) => {
        const req = new Request(`${origin}/api/access/local/desktop/open?code=${code}&to=/practice`, {
          headers: { host, ...(jar.cookie ? { cookie: `glossy_session=${jar.cookie}` } : {}) },
        });
        return handoffOpenRoute(req) as Promise<NextResponse>;
      };

      const contextA: { cookie?: string } = {};
      const codeA = await mint();
      const openedA = await redeem(codeA, contextA);
      expect(openedA.status).toBe(303);
      const locationA = openedA.headers.get("location") ?? "";
      expect(locationA).toBe(`http://${host}/practice`);
      expect(locationA).not.toContain("code=");
      contextA.cookie = openedA.cookies.get("glossy_session")?.value;
      expect(contextA.cookie).toBeTruthy();
      // The engine is a production build on plain http: Safari drops a Secure
      // cookie there, and the link would sign nobody in.
      expect(openedA.headers.get("set-cookie")).toMatch(/; HttpOnly/i);
      expect(openedA.headers.get("set-cookie")).not.toMatch(/; Secure/i);
      const learnerA = findLearnerBySessionToken(contextA.cookie ?? "");
      expect(learnerA?.displayName).toBe("You");
      // Repeating the same link never signs in again.
      expect((await redeem(codeA, contextA)).status).toBe(403);

      // A second clean context needs its own fresh code and its own cookie;
      // it lands on the same local learner without any provider key.
      const contextB: { cookie?: string } = {};
      const codeB = await mint();
      expect(codeB).not.toBe(codeA);
      const openedB = await redeem(codeB, contextB);
      expect(openedB.status).toBe(303);
      expect(openedB.headers.get("location") ?? "").not.toContain("code=");
      contextB.cookie = openedB.cookies.get("glossy_session")?.value;
      expect(contextB.cookie).toBeTruthy();
      expect(contextB.cookie).not.toBe(contextA.cookie);
      expect(findLearnerBySessionToken(contextB.cookie ?? "")?.id).toBe(learnerA?.id);

      // An expired fresh link is refused in the clean context too.
      const codeC = await mint();
      const { hashToken } = await import("@/server/auth/tokens");
      getDb().prepare("UPDATE settings SET value = ? WHERE key = ?").run(
        JSON.stringify({ to: "/practice", expiresAt: new Date(Date.now() - 1000).toISOString() }),
        `embedded_browser_handoff:${hashToken(codeC)}`,
      );
      expect((await redeem(codeC, contextB)).status).toBe(403);
      expect(getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'embedded_browser_handoff:%'").get()).toEqual({ n: 0 });
    });
  });

  it("keeps the embedded local-session endpoint closed outside embedded mode", async () => {
    const origin = "http://127.0.0.1:4377";
    const host = "127.0.0.1:4377";
    await withEnv(productionEnv(origin), async () => {
      const response = await localDesktopRoute(localRequest("/api/access/local/desktop", origin, host));
      expect(response.status).toBe(503);
      expect(ApiError.parse(await response.json()).error.code).toBe("ai_disabled");
    });
  });
});
