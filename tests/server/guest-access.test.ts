import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as availabilityRoute, POST as guestRoute } from "@/app/api/access/guest/route";
import { POST as desktopGuestRoute } from "@/app/api/access/guest/desktop/route";
import { POST as localDesktopRoute } from "@/app/api/access/local/desktop/route";
import { POST as handoffRoute } from "@/app/api/access/local/desktop/handoff/route";
import { GET as handoffOpenRoute } from "@/app/api/access/local/desktop/open/route";
import { guestClientIpHash, createGuestSession } from "@/server/auth/guest";
import { findLearnerBySessionToken, getSessionCookieName, SESSION_TTL_SECONDS } from "@/server/auth/sessions";
import { getConfig } from "@/server/config";
import { proxy } from "@/proxy";
import { getQuotaUsage, reserve } from "@/server/budget";
import { learnerStatus } from "@/server/auth/status";
import { errorResponse } from "@/server/http";
import { QuotaExceededError, RateLimitedError } from "@/server/errors";
import { getDb } from "@/server/db";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import { fetchMock, installApp, session } from "./helpers/app";

// Guest enrollment is off on a public site unless the demo switch is on; these tests cover the enrolling server.
process.env.GLOSS_DEMO_ROUTES = "true";

installApp();

function request(body: unknown = {}, port = 3000, ip?: string): Request {
  return new Request(`http://localhost:${port}/api/access/guest`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://localhost:${port}`,
      "sec-fetch-site": "same-origin",
      ...(ip ? { "cf-connecting-ip": ip } : {}),
    },
  });
}

function nextForwardedHeaders(url: string, host: string): Record<string, string> {
  const requestUrl = new URL(url);
  const hostUrl = new URL(`http://${host}`);
  return {
    "x-forwarded-for": "127.0.0.1",
    "x-forwarded-host": host,
    "x-forwarded-port": hostUrl.port || (requestUrl.protocol === "https:" ? "443" : "80"),
    "x-forwarded-proto": requestUrl.protocol.slice(0, -1),
  };
}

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

function localGuestConfig() {
  const config = getConfig();
  return {
    ...config,
    localGuestAccess: true,
    publicUrl: "http://127.0.0.1:4174",
    turnstile: { ...config.turnstile, siteKey: undefined, secretKey: undefined },
  };
}

function cleanupGuestLearners() {
  const db = getDb();
  const guestLearners = "SELECT id FROM learners WHERE quota_profile IN ('guest', 'local')";
  db.prepare(`DELETE FROM budget_dispatches WHERE reservation_id IN (
    SELECT id FROM usage_reservations WHERE learner_id IN (${guestLearners})
  )`).run();
  db.prepare(`DELETE FROM usage_reservations WHERE learner_id IN (${guestLearners})`).run();
  db.prepare(`DELETE FROM sessions WHERE learner_id IN (${guestLearners})`).run();
  db.prepare("DELETE FROM guest_enrollments").run();
  db.prepare(`DELETE FROM learners WHERE quota_profile IN ('guest', 'local')`).run();
  db.prepare("DELETE FROM settings WHERE key = 'embedded_local_learner_id'").run();
  db.prepare("DELETE FROM settings WHERE key LIKE 'embedded_browser_handoff:%'").run();
}

describe("guest access", () => {
  beforeEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  afterEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  it("reports availability without creating a learner on GET", async () => {
    const before = Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n);
    const response = await availabilityRoute();

    expect(await response.json()).toEqual({ siteKey: null, available: true });
    expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(before);
    expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
  });

  it("creates a guest only on POST and returns a long-lived host-only session cookie", async () => {
    const req = request({}, 4321);
    const response = await guestRoute(req) as NextResponse;
    const body = MeResponse.parse(await response.json());
    const cookie = response.cookies.get(getSessionCookieName(req));

    expect(body).toMatchObject({
      accessMode: "hosted",
      learner: { displayName: "Guest" },
      quotas: {
        proofread: { used: 0, limit: 30 },
        detect: { used: 0, limit: 30 },
        evaluate: { used: 0, limit: 3 },
        asrSeconds: { used: 0, limit: 300 },
      },
    });
    expect(cookie).toMatchObject({ name: "glossy_session_4321", httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_TTL_SECONDS });
    expect(cookie?.secure).toBe(false);
    expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    expect(getDb().prepare("SELECT quota_profile, funding_source FROM learners WHERE id = ?").get(body.learner.id))
      .toEqual({ quota_profile: "guest", funding_source: "hosted" });
    expect(getDb().prepare("SELECT id, ip_hash FROM guest_enrollments WHERE id = ?").get(body.learner.id))
      .toMatchObject({ id: body.learner.id });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives loopback-only local guests the 150-call detect allowance", () => {
    const config = localGuestConfig();
    const local = createGuestSession("local-profile-test", { config, now: new Date("2026-11-04T12:00:00.000Z") });

    expect(local.learner.quotaProfile).toBe("local");
    expect(getDb().prepare("SELECT quota_profile FROM learners WHERE id = ?").get(local.learner.id))
      .toEqual({ quota_profile: "local" });
    expect(getQuotaUsage(local.learner, { config, now: new Date("2026-11-04T12:00:00.000Z") }).detect)
      .toEqual({ used: 0, limit: 150 });
    expect(getQuotaUsage(local.learner, { config, now: new Date("2026-11-04T12:00:00.000Z") }).asrSeconds)
      .toEqual({ used: 0, limit: 300 });
    expect(learnerStatus(local.learner, { config, now: new Date("2026-11-04T12:00:00.000Z") }).checkQuota)
      .toEqual({ used: 0, limit: 150 });
    expect(config.dailyBudgetMicros).toBe(5_000_000);
  });

  it("uses the same 150-call detect quota for status and the exhausted message", async () => {
    const config = localGuestConfig();
    const now = new Date("2026-11-04T12:00:00.000Z");
    const local = createGuestSession("local-status-quota-test", { config, now });
    for (let used = 0; used < 150; used += 1) {
      reserve({
        learnerId: local.learner.id,
        kind: "detect",
        requestId: `local-detect-${used}`,
        units: 1,
        maxCostMicros: 0,
      }, { config, now });
    }

    const quota = getQuotaUsage(local.learner, { config, now }).detect;
    expect(quota).toEqual({ used: 150, limit: 150 });
    expect(learnerStatus(local.learner, { config, now }).checkQuota).toEqual(quota);

    let quotaError: unknown;
    try {
      reserve({
        learnerId: local.learner.id,
        kind: "detect",
        requestId: "local-detect-over-limit",
        units: 1,
        maxCostMicros: 0,
      }, { config, now });
    } catch (error) {
      quotaError = error;
    }
    expect(quotaError).toBeInstanceOf(QuotaExceededError);
    const response = await errorResponse(quotaError);
    const body = ApiError.parse(await response.json());
    expect(response.status).toBe(429);
    expect(body.error.message).toBe(TODAY_FREE_CHECKS_USED_UP);
    expect(body.error.message).not.toContain("try again in a moment");
    expect(config.dailyBudgetMicros).toBe(5_000_000);
  });

  it("updates existing guest sessions only while local guest access is active", async () => {
    const guest = createGuestSession("existing-profile-test", {
      config: { ...getConfig(), localGuestAccess: false },
      now: new Date("2026-11-04T12:00:00.000Z"),
    });
    expect(guest.learner.quotaProfile).toBe("guest");

    const local = await withEnv({
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:4174",
      TURNSTILE_SITE_KEY: undefined,
      TURNSTILE_SECRET_KEY: undefined,
    }, async () => findLearnerBySessionToken(guest.sessionToken));
    expect(local?.quotaProfile).toBe("local");
    expect(getDb().prepare("SELECT quota_profile FROM learners WHERE id = ?").get(guest.learner.id))
      .toEqual({ quota_profile: "local" });

    const remote = await withEnv({
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      GLOSSY_PUBLIC_URL: "https://example.com",
      TURNSTILE_SITE_KEY: undefined,
      TURNSTILE_SECRET_KEY: undefined,
    }, async () => findLearnerBySessionToken(guest.sessionToken));
    expect(remote?.quotaProfile).toBe("guest");
    expect(getDb().prepare("SELECT quota_profile FROM learners WHERE id = ?").get(guest.learner.id))
      .toEqual({ quota_profile: "guest" });
  });

  it("returns the same learner on an authenticated repeat POST", async () => {
    const first = await guestRoute(request());
    const original = MeResponse.parse(await first.json());
    session.cookie = (first as NextResponse).cookies.get(getSessionCookieName(request()))?.value;

    const repeated = await guestRoute(request());
    expect(MeResponse.parse(await repeated.json()).learner.id).toBe(original.learner.id);
    expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(1);
  });

  it("rejects cross-origin and unexpected request bodies without enrollment", async () => {
    const crossSite = request();
    crossSite.headers.set("origin", "https://other.example");
    crossSite.headers.set("sec-fetch-site", "cross-site");

    expect(proxy(new NextRequest(crossSite))?.status).toBe(403);
    expect((await guestRoute(request({ unexpected: true }))).status).toBe(400);
    expect((await guestRoute(new Request("http://localhost:3000/api/access/guest", { method: "POST" }))).status).toBe(400);
    expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
  });

  it("fails closed without Turnstile keys when production is not a loopback deployment", async () => {
    await withEnv({
      NODE_ENV: "production",
      GLOSSY_PUBLIC_URL: "https://gloss.example",
      TURNSTILE_SITE_KEY: undefined,
      TURNSTILE_SECRET_KEY: undefined,
    }, async () => {
      const available = await availabilityRoute();
      expect(await available.json()).toEqual({ siteKey: null, available: false });

      const response = await guestRoute(request());
      expect(response.status).toBe(503);
      const error = ApiError.parse(await response.json());
      expect(error.error.code).toBe("ai_disabled");
      expect(error.error.message).toContain("Add your own provider key");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
    });
  });

  it("verifies Turnstile action and hostname before creating a production guest", async () => {
    await withEnv({
      NODE_ENV: "production",
      TURNSTILE_SITE_KEY: "public-site-key",
      TURNSTILE_SECRET_KEY: "server-secret",
      TURNSTILE_ACTION: "guest_access",
      TURNSTILE_HOSTNAME: "localhost",
      BYOK_TRUST_PROXY_HEADERS: "true",
      GLOSSY_PUBLIC_URL: "https://gloss.example",
    }, async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, action: "guest_access", hostname: "localhost",
      })));
      const response = await guestRoute(request({ turnstileToken: "valid-token" }, 3000, "192.0.2.11")) as NextResponse;
      expect(response.status).toBe(200);
      expect(response.cookies.get("glossy_session")?.secure).toBe(true);
      const siteverify = fetchMock.mock.calls[0];
      expect(siteverify[0]).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
      expect(JSON.parse(siteverify[1].body)).toEqual({
        secret: "server-secret", response: "valid-token", remoteip: "192.0.2.11",
      });
      expect(JSON.stringify(await availabilityRoute().then((value) => value.json()))).not.toContain("server-secret");
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(1);
    });
  });

  it("rejects failed Siteverify, action or hostname results", async () => {
    await withEnv({
      NODE_ENV: "production",
      TURNSTILE_SITE_KEY: "public-site-key",
      TURNSTILE_SECRET_KEY: "server-secret",
      TURNSTILE_ACTION: "guest_access",
      TURNSTILE_HOSTNAME: "localhost",
    }, async () => {
      for (const verification of [
        { success: false },
        { success: true, action: "other_action", hostname: "localhost" },
        { success: true, action: "guest_access", hostname: "other.example" },
      ]) {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(verification)));
        const response = await guestRoute(request({ turnstileToken: "token" }));
        expect(response.status).toBe(403);
        expect(ApiError.parse(await response.json()).error.code).toBe("invalid_request");
      }
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
    });
  });

  it("enforces the persistent three-per-IP daily cap atomically", async () => {
    await withEnv({ BYOK_TRUST_PROXY_HEADERS: "true", GUEST_DAILY_IP_LIMIT: "3" }, async () => {
      const responses = await Promise.all(Array.from({ length: 5 }, () => guestRoute(request({}, 3000, "192.0.2.22"))));
      expect(responses.filter((response) => response.status === 200)).toHaveLength(3);
      expect(responses.filter((response) => response.status === 429)).toHaveLength(2);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(3);
      const storedHashes = getDb().prepare("SELECT DISTINCT ip_hash FROM guest_enrollments").all() as { ip_hash: string }[];
      expect(storedHashes).toEqual([{ ip_hash: guestClientIpHash(request({}, 3000, "192.0.2.22"), getConfig()) }]);
      expect(storedHashes[0].ip_hash).not.toBe("192.0.2.22");
    });
  });

  it("tells a capped browser when the allowance returns", async () => {
    await withEnv({ BYOK_TRUST_PROXY_HEADERS: "true", GUEST_DAILY_IP_LIMIT: "1" }, async () => {
      await guestRoute(request({}, 3000, "192.0.2.44"));
      const capped = await guestRoute(request({}, 3000, "192.0.2.44"));
      expect(capped.status).toBe(429);
      const retryAfter = Number(capped.headers.get("retry-after"));
      // Never a zero or negative wait, and never more than a day.
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(86_400);
    });
  });

  it("groups IPv6 privacy addresses by /64 without changing IPv4 buckets", () => {
    const config = { ...getConfig(), byokTrustProxyHeaders: true };
    const hash = (ip: string) => guestClientIpHash(request({}, 3000, ip), config);
    expect(hash("2001:db8:abcd:1234::1")).toBe(hash("2001:0db8:abcd:1234:ffff::99"));
    expect(hash("2001:db8:abcd:1234::1")).not.toBe(hash("2001:db8:abcd:1235::1"));
    expect(hash("::ffff:192.0.2.1")).toBe(hash("::ffff:192.0.2.2"));
    expect(hash("192.0.2.1")).not.toBe(hash("192.0.2.2"));
  });

  it("uses one fail-closed bucket when the proxy IP header is not trusted", () => {
    const config = getConfig();
    const first = guestClientIpHash(request({}, 3000, "192.0.2.1"), config);
    const second = guestClientIpHash(request({}, 3000, "192.0.2.2"), config);
    expect(first).toBe(second);
  });

  it("resets the persistent IP cap at the next UTC day", () => {
    const config = getConfig();
    const ipHash = guestClientIpHash(request({}, 3000, "192.0.2.33"), { ...config, byokTrustProxyHeaders: true });
    const beforeMidnight = new Date("2026-11-03T23:59:00.000Z");
    for (let i = 0; i < 3; i++) createGuestSession(ipHash, { config, now: beforeMidnight });
    expect(() => createGuestSession(ipHash, { config, now: beforeMidnight })).toThrow(RateLimitedError);
    expect(() => createGuestSession(ipHash, { config, now: new Date("2026-11-04T00:00:00.000Z") })).not.toThrow();
  });
});

describe("desktop guest access", () => {
  beforeEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  afterEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  const desktopRequest = (ip?: string) => new Request("http://localhost:3000/api/access/guest/desktop", {
    method: "POST",
    body: "{}",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
      ...(ip ? { "cf-connecting-ip": ip } : {}),
    },
  });

  it("creates the same guest learner without Turnstile and keeps the IP limit", async () => {
    const response = await desktopGuestRoute(desktopRequest("198.51.100.7")) as NextResponse;
    expect(response.status).toBe(200);
    const body = MeResponse.parse(await response.json());
    expect(body).toMatchObject({ accessMode: "hosted", learner: { displayName: "Guest" } });
    expect(response.cookies.get(getSessionCookieName(desktopRequest()))).toMatchObject({ name: "glossy_session_3000", httpOnly: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caps desktop enrollment globally across IPs and returns Retry-After", async () => {
    await withEnv({ BYOK_TRUST_PROXY_HEADERS: "true", DESKTOP_GUEST_HOURLY_LIMIT: "2" }, async () => {
      const responses = await Promise.all(["192.0.2.1", "192.0.2.2", "192.0.2.3"].map(ip => desktopGuestRoute(desktopRequest(ip))));
      expect(responses.map(r => r.status)).toEqual([200, 200, 429]);
      expect(Number(responses[2].headers.get("retry-after"))).toBeGreaterThan(0);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(2);
    });
  });

  it("does not count web enrollments toward the desktop global hourly cap", async () => {
    await withEnv({ BYOK_TRUST_PROXY_HEADERS: "true", DESKTOP_GUEST_HOURLY_LIMIT: "2" }, async () => {
      for (const ip of ["192.0.2.10", "192.0.2.11", "192.0.2.12"]) {
        expect((await guestRoute(request({}, 3000, ip))).status).toBe(200);
      }
      expect((await desktopGuestRoute(desktopRequest("198.51.100.10"))).status).toBe(200);
      expect((await desktopGuestRoute(desktopRequest("198.51.100.11"))).status).toBe(200);
      const capped = await desktopGuestRoute(desktopRequest("198.51.100.12"));
      expect(capped.status).toBe(429);
      const retryAfter = Number(capped.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(3_600);
      expect(getDb().prepare("SELECT source, COUNT(*) AS n FROM guest_enrollments GROUP BY source ORDER BY source").all())
        .toEqual([{ source: "desktop", n: 2 }, { source: "web", n: 3 }]);
    });
  });

  it.each([
    { family: "IPv4", addresses: ["192.0.2.20", "192.0.2.20", "192.0.2.20", "192.0.2.20"], other: "192.0.2.21" },
    { family: "IPv6 /64", addresses: ["2001:db8:20:1::1", "2001:db8:20:1::2", "2001:db8:20:1:ffff::3", "2001:db8:20:1::4"], other: "2001:db8:20:2::1" },
  ])("limits desktop guests per $family in a rolling hour while other networks remain available", async ({ addresses, other }) => {
    await withEnv({
      BYOK_TRUST_PROXY_HEADERS: "true",
      GUEST_DAILY_IP_LIMIT: "50",
      DESKTOP_GUEST_HOURLY_IP_LIMIT: undefined,
      DESKTOP_GUEST_HOURLY_LIMIT: "100",
    }, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-11-04T12:59:00.000Z"));
        for (const ip of addresses.slice(0, 3)) {
          expect((await desktopGuestRoute(desktopRequest(ip))).status).toBe(200);
        }
        // Crossing the wall-clock hour does not reset a rolling allowance.
        vi.setSystemTime(new Date("2026-11-04T13:01:00.000Z"));
        const capped = await desktopGuestRoute(desktopRequest(addresses[3]));
        expect(capped.status).toBe(429);
        const retryAfter = Number(capped.headers.get("retry-after"));
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(3_600);
        expect((await desktopGuestRoute(desktopRequest(other))).status).toBe(200);
        expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(4);

        vi.setSystemTime(new Date("2026-11-04T13:59:01.000Z"));
        expect((await desktopGuestRoute(desktopRequest(addresses[3]))).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("shares the IPv6 daily bucket with web enrollment", async () => {
    await withEnv({ BYOK_TRUST_PROXY_HEADERS: "true", GUEST_DAILY_IP_LIMIT: "1" }, async () => {
      expect((await guestRoute(request({}, 3000, "2001:db8:1:2::1"))).status).toBe(200);
      const blocked = await desktopGuestRoute(desktopRequest("2001:db8:1:2::2"));
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    });
  });

  it("still refuses a crossed origin and a non-empty body", async () => {
    const crossSite = desktopRequest();
    crossSite.headers.set("origin", "https://other.example");
    crossSite.headers.set("sec-fetch-site", "cross-site");
    expect(proxy(new NextRequest(crossSite))?.status).toBe(403);
    expect((await desktopGuestRoute(new Request("http://localhost:3000/api/access/guest/desktop", {
      method: "POST",
      body: JSON.stringify({ unexpected: true }),
      headers: { "content-type": "application/json" },
    }))).status).toBe(400);
  });
});

describe("guest access without Turnstile in production", () => {
  const loopbackCases = [
    { name: "IPv4", origin: "http://127.0.0.1:4123", host: "127.0.0.1:4123" },
    { name: "localhost", origin: "http://localhost:5123", host: "localhost:5123" },
    { name: "Next localhost URL with IPv4 Host", origin: "http://localhost:5623", host: "127.0.0.1:5623" },
    { name: "IPv6", origin: "http://[::1]:6123", host: "[::1]:6123" },
  ];

  // Production with test-only model-key placeholders, not the mock server.
  const productionEnv = (publicUrl: string) => ({
    NODE_ENV: "production",
    GLOSSY_MODEL_MOCK: "false",
    GLOSSY_PUBLIC_URL: publicUrl,
    GLOSS_LOCAL_GUEST_ACCESS: undefined,
    META_API_KEY: "test-only-meta-key",
    OPENROUTER_API_KEY: "test-only-or-key",
    TURNSTILE_SITE_KEY: undefined,
    TURNSTILE_SECRET_KEY: undefined,
    TURNSTILE_ACTION: undefined,
    TURNSTILE_HOSTNAME: undefined,
  });

  const guestRequest = (
    path: string,
    origin: string,
    host: string,
    extraHeaders: Record<string, string> = {},
  ) => new Request(`${origin}${path}`, {
    method: "POST",
    body: "{}",
    headers: {
      "content-type": "application/json",
      origin,
      "sec-fetch-site": "same-origin",
      host,
      ...nextForwardedHeaders(origin, host),
      ...extraHeaders,
    },
  });
  const localRequest = (path: string, origin: string, host: string, extraHeaders: Record<string, string> = {}) =>
    new Request(`${origin}${path}`, {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin",
        host,
        ...extraHeaders,
      },
    });
  const enrollmentCount = () => Number(getDb().prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n);

  it("issues an embedded session only with the launch secret and never through guest access", async () => {
    const origin = "http://127.0.0.1:4377";
    const host = "127.0.0.1:4377";
    const launchSecret = "test-only-launch-secret";
    await withEnv({
      ...productionEnv(origin),
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_EMBEDDED_LOCAL_SECRET: launchSecret,
      GUEST_DAILY_IP_LIMIT: "1",
      DESKTOP_GUEST_HOURLY_LIMIT: "1",
      DESKTOP_GUEST_HOURLY_IP_LIMIT: "1",
    }, async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey: null, available: true, localDesktop: true });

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
      const legacyGuest = await desktopGuestRoute(localRequest("/api/access/guest/desktop", origin, host));
      expect(legacyGuest.status).toBe(503);
      expect(ApiError.parse(await legacyGuest.json()).error.code).toBe("ai_disabled");
      const sessionsBeforeGuestRoute = Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n);
      const web = await guestRoute(localRequest("/api/access/guest", origin, host)) as NextResponse;
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");

      expect(first).toMatchObject({ accessMode: "byok", learner: { displayName: "You" } });
      expect(first.quotas.proofread?.unlimited).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners WHERE quota_profile = 'local'").get()?.n)).toBe(1);
      expect(enrollmentCount()).toBe(0);
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(sessionsBeforeGuestRoute);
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
      expect(Number(getDb().prepare("SELECT COUNT(*) AS n FROM learners WHERE quota_profile = 'local'").get()?.n)).toBe(0);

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
      expect(learner?.quotaProfile).toBe("local");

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
      expect(learnerA?.quotaProfile).toBe("local");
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
      const response = await localDesktopRoute(guestRequest("/api/access/local/desktop", origin, host));
      expect(response.status).toBe(503);
      expect(ApiError.parse(await response.json()).error.code).toBe("ai_disabled");
      expect(enrollmentCount()).toBe(0);
    });
  });

  beforeEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  afterEach(() => {
    session.cookie = undefined;
    cleanupGuestLearners();
  });

  it.each(loopbackCases)("keeps production guest access closed on loopback $name when forwarded values claim a local peer", async ({ origin, host }) => {
    await withEnv(productionEnv(origin), async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey: null, available: false });

      const web = await guestRoute(guestRequest("/api/access/guest", origin, host));
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");
      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, host));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it.each(loopbackCases)("allows opt-in production guest access on loopback $name with no Turnstile keys", async ({ origin, host }) => {
    await withEnv({ ...productionEnv(origin), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey: null, available: true });

      const web = await guestRoute(guestRequest("/api/access/guest", origin, host));
      expect(web.status).toBe(200);
      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, host));
      expect(desktop.status).toBe(200);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getDb().prepare("SELECT source, COUNT(*) AS n FROM guest_enrollments GROUP BY source ORDER BY source").all())
        .toEqual([{ source: "desktop", n: 1 }, { source: "web", n: 1 }]);
    });
  });

  it("does not derive the opt-in from forwarded client-address headers", async () => {
    const origin = "http://127.0.0.1:4123";
    const forwarded = {
      "x-forwarded-for": "203.0.113.9",
      via: "1.1 proxy.example",
    };
    await withEnv({ ...productionEnv(origin), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      const web = await guestRoute(guestRequest("/api/access/guest", origin, "127.0.0.1:4123", forwarded));
      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, "127.0.0.1:4123", forwarded));

      expect(web.status).toBe(200);
      expect(desktop.status).toBe(200);
      expect(enrollmentCount()).toBe(2);
    });
  });

  it("does not trust a client-supplied loopback x-forwarded-for through a proxy", async () => {
    const origin = "http://127.0.0.1:4123";
    const host = "127.0.0.1:4123";
    await withEnv(productionEnv(origin), async () => {
      const forwarded = nextForwardedHeaders(origin, host);
      expect(forwarded["x-forwarded-for"]).toBe("127.0.0.1");

      const web = await guestRoute(guestRequest("/api/access/guest", origin, host, forwarded));
      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, host, forwarded));
      expect(web.status).toBe(503);
      expect(desktop.status).toBe(503);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it("refuses the local-access opt-in on a non-loopback public URL", async () => {
    const origin = "http://127.0.0.1:4123";
    await withEnv({ ...productionEnv("https://gloss.example"), GLOSS_LOCAL_GUEST_ACCESS: "true" }, async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey: null, available: false });

      const web = await guestRoute(guestRequest("/api/access/guest", origin, "127.0.0.1:4123"));
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");

      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, "127.0.0.1:4123"));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it("does not enable the local exception when the operator switch is off", async () => {
    const origin = "http://127.0.0.1:4123";
    await withEnv(productionEnv(origin), async () => {
      const web = await guestRoute(guestRequest("/api/access/guest", origin, "gloss.example"));
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");

      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, "gloss.example"));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it.each([
    { header: "x-forwarded-host", value: "gloss.example" },
    { header: "x-forwarded-port", value: "443" },
    { header: "x-forwarded-proto", value: "https" },
    { header: "x-forwarded-for", value: "203.0.113.9" },
    { header: "forwarded", value: "for=203.0.113.9;host=gloss.example" },
    { header: "via", value: "1.1 proxy.example" },
    { header: "cf-connecting-ip", value: "203.0.113.9" },
  ])("refuses a loopback Host that carries $header", async ({ header, value }) => {
    const origin = "http://127.0.0.1:4123";
    const host = "127.0.0.1:4123";
    await withEnv(productionEnv(origin), async () => {
      const web = await guestRoute(guestRequest("/api/access/guest", origin, host, { [header]: value }));
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");

      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, host, { [header]: value }));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it.each([
    { name: "only the site key", env: { TURNSTILE_SITE_KEY: "public-site-key" }, siteKey: "public-site-key" },
    { name: "only the secret key", env: { TURNSTILE_SECRET_KEY: "server-secret" }, siteKey: null },
  ])("does not exempt loopback access with $name even when the local switch is on", async ({ env, siteKey }) => {
    const origin = "http://127.0.0.1:4123";
    await withEnv({ ...productionEnv(origin), GLOSS_LOCAL_GUEST_ACCESS: "true", ...env }, async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey, available: false });

      const web = await guestRoute(guestRequest("/api/access/guest", origin, "127.0.0.1:4123"));
      expect(web.status).toBe(503);
      expect(ApiError.parse(await web.json()).error.code).toBe("ai_disabled");

      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, "127.0.0.1:4123"));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it("requires Turnstile for web and refuses desktop when both keys are configured on loopback", async () => {
    const origin = "http://127.0.0.1:4123";
    await withEnv({
      ...productionEnv(origin),
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      TURNSTILE_SITE_KEY: "public-site-key",
      TURNSTILE_SECRET_KEY: "server-secret",
    }, async () => {
      expect(await (await availabilityRoute()).json()).toEqual({ siteKey: "public-site-key", available: true });

      const web = await guestRoute(guestRequest("/api/access/guest", origin, "127.0.0.1:4123"));
      expect(web.status).toBe(403);
      expect(ApiError.parse(await web.json()).error.code).toBe("invalid_request");

      const desktop = await desktopGuestRoute(guestRequest("/api/access/guest/desktop", origin, "127.0.0.1:4123"));
      expect(desktop.status).toBe(503);
      expect(ApiError.parse(await desktop.json()).error.code).toBe("ai_disabled");

      expect(fetchMock).not.toHaveBeenCalled();
      expect(enrollmentCount()).toBe(0);
    });
  });

  it("still verifies configured Turnstile on a loopback web POST with a token", async () => {
    const origin = "http://127.0.0.1:4123";
    const host = "127.0.0.1:4123";
    await withEnv({
      ...productionEnv(origin),
      TURNSTILE_SITE_KEY: "public-site-key",
      TURNSTILE_SECRET_KEY: "server-secret",
      TURNSTILE_ACTION: "guest_access",
      TURNSTILE_HOSTNAME: "127.0.0.1",
    }, async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, action: "guest_access", hostname: "127.0.0.1",
      })));
      const verified = await guestRoute(new Request(`${origin}/api/access/guest`, {
        method: "POST",
        body: JSON.stringify({ turnstileToken: "valid-token" }),
        headers: {
          "content-type": "application/json",
          origin,
          "sec-fetch-site": "same-origin",
          host,
        },
      }));
      expect(verified.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(enrollmentCount()).toBe(1);
    });
  });
});
