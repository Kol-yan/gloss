import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createApi } from "../../extension/lib/api.mjs";
import { proxy } from "@/proxy";

const SOURCE = "http://localhost:4300";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const ENGINE = "http://127.0.0.1:4377";
const KEYS = ["GLOSSY_EMBEDDED_LOCAL_MODE", "GLOSS_LOCAL_GUEST_ACCESS", "GLOSSY_PUBLIC_URL", "PORT"] as const;
let saved: Array<string | undefined> = [];

function startAs(kind: "source" | "embedded") {
  process.env.GLOSSY_EMBEDDED_LOCAL_MODE = kind === "embedded" ? "true" : "false";
  process.env.GLOSS_LOCAL_GUEST_ACCESS = kind === "source" ? "true" : "false";
  process.env.GLOSSY_PUBLIC_URL = kind === "embedded" ? ENGINE : SOURCE;
  process.env.PORT = "4377";
}

beforeEach(() => { saved = KEYS.map((key) => process.env[key]); });
afterEach(() => {
  KEYS.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
});

function send(path: string, headers: Record<string, string> = {}, method = "POST", base = SOURCE) {
  return proxy(new NextRequest(`${base}${path}`, { method, headers: { host: new URL(base).host, ...headers } }));
}

const CHANGING = [
  ["POST", "/api/proofread"], ["POST", "/api/proofread/details"], ["DELETE", "/api/words/w1"], ["POST", "/api/mistakes"],
  ["POST", "/api/practice/sessions"], ["POST", "/api/onboarding/complete"], ["POST", "/api/speech/transcribe"],
  ["PUT", "/api/ai-settings/choice"], ["DELETE", "/api/ai-settings/keys/openrouter"], ["POST", "/api/access/local"],
  ["POST", "/api/privacy/forget-texts"], ["POST", "/api/route-added-later"],
  // Another spelling of a path must not go around the check.
  ["DELETE", "/%61pi/words/w1"],
] as const;

describe("the one check of who sends a changing request", () => {
  it.each(CHANGING)("%s %s is refused from another site and from a sibling subdomain", async (method, path) => {
    startAs("source");
    for (const headers of [
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { origin: "https://evil.example" },
      { origin: "http://blog.localhost:4300", "sec-fetch-site": "same-site" },
      { origin: "http://blog.localhost:4300" },
      { origin: "https://localhost:4300" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "null" },
    ]) {
      const denied = await send(path, headers as Record<string, string>, method);
      expect(denied?.status, JSON.stringify(headers)).toBe(403);
      expect(denied?.headers.get("cache-control")).toBe("no-store");
      expect(await denied!.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
  });

  it.each(CHANGING)("%s %s is allowed from the pages themselves", async (method, path) => {
    startAs("source");
    expect(await send(path, { origin: SOURCE, "sec-fetch-site": "same-origin" }, method)).toBeUndefined();
  });

  it("does not look at requests that only read", async () => {
    startAs("source");
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(await send("/api/words", { origin: "https://evil.example", "sec-fetch-site": "cross-site" }, method)).toBeUndefined();
    }
  });

  it("allows the website of a Mac app engine and refuses other sites there", async () => {
    startAs("embedded");
    for (const method of ["POST", "PUT", "DELETE"]) {
      expect(await send("/api/words/w1", { origin: ENGINE, "sec-fetch-site": "same-origin" }, method, ENGINE)).toBeUndefined();
      expect((await send("/api/words/w1", { "sec-fetch-site": "cross-site" }, method, ENGINE))?.status).toBe(403);
      expect((await send("/api/words/w1", { origin: "http://127.0.0.1:9999", "sec-fetch-site": "same-site" }, method, ENGINE))?.status).toBe(403);
    }
  });

  // The app's own HTTP client sends no Sec-Fetch-Site; some calls carry the server's origin.
  it.each([["source", SOURCE], ["embedded", ENGINE]] as const)("allows the Mac app with a %s server", async (kind, base) => {
    startAs(kind);
    for (const path of ["/api/proofread", "/api/proofread/details", "/api/speech/stream", "/api/access/signout", "/api/learning/journal"]) {
      expect(await send(path, { cookie: "gloss_session=x" }, "POST", base)).toBeUndefined();
      expect(await send(path, { cookie: "gloss_session=x", origin: base }, "POST", base)).toBeUndefined();
    }
  });

  // Runs the extension's real client, so a new changing call there fails here
  // until the server lets it in.
  it.each([["source", SOURCE], ["embedded", ENGINE]] as const)("allows every changing call of the extension with a %s server", async (kind, base) => {
    startAs(kind);
    const changed: string[] = [];
    const refused: string[] = [];
    const api = createApi({
      version: "0.1.0-alpha.1", platform: "chrome", randomId: () => "request-1",
      resolveOrigin: async () => ({ origin: base }),
      fetch: async (url: string, init: RequestInit) => {
        const { pathname } = new URL(url);
        if ((init.method ?? "GET") !== "GET") {
          changed.push(pathname);
          for (const site of ["none", "cross-site"]) {
            const answer = await send(pathname, { origin: EXTENSION, "sec-fetch-site": site }, init.method, base);
            if (answer) refused.push(`${pathname} ${site}`);
          }
        }
        return Response.json({});
      },
    });
    const context = { learnerId: "l1" };
    for (const call of Object.values(api) as Array<(...args: unknown[]) => Promise<unknown>>) {
      for (const args of [[context], ["x", context], [["en"], context], ["x", "x", context], [{ text: "one two three", sentences: [], id: "x" }, context]]) {
        await call(...args).catch(() => undefined);
      }
    }
    expect(refused).toEqual([]);
    expect([...new Set(changed)].length).toBeGreaterThanOrEqual(8);
  });

  it("keeps sessions, provider keys and settings out of reach of an extension", async () => {
    for (const [kind, base] of [["source", SOURCE], ["embedded", ENGINE]] as const) {
      startAs(kind);
      for (const path of ["/api/access/local", "/api/access/byok", "/api/ai-settings/keys/openrouter", "/api/ai-settings/choice", "/api/desktop/provider-keys"]) {
        expect((await send(path, { origin: EXTENSION, "sec-fetch-site": "none" }, "POST", base))?.status, path).toBe(403);
      }
    }
  });
});
