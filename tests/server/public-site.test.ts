import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { isDemoEnabled, loadConfig } from "@/server/config";
import { isHiddenDemoPath } from "@/server/public-site";
import { guestAccessAvailability } from "@/server/auth/turnstile";
import { GET as downloadMac } from "@/app/download/mac/route";
import { GET as downloadExtension } from "@/app/download/extension/route";
import { findDownload, latestDownloadUrl, resetReleaseCache } from "@/server/releases/latest";

const BASE = "https://github.com/Kol-yan/gloss/releases/download";
const DEMO_ENV = ["GLOSS_DEMO_ROUTES", "GLOSS_LOCAL_GUEST_ACCESS", "GLOSSY_EMBEDDED_LOCAL_MODE", "GLOSSY_PUBLIC_URL"];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of DEMO_ENV) { saved.set(key, process.env[key]); delete process.env[key]; }
  resetReleaseCache();
});
afterEach(() => {
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  saved.clear();
  vi.unstubAllGlobals();
});

function release(tag: string, assets: string[], extra: Record<string, unknown> = {}) {
  return { tag_name: tag, draft: false, assets: assets.map((name) => ({ name, browser_download_url: `${BASE}/${tag}/${name}` })), ...extra };
}

function mockGithub(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("route hiding switch", () => {
  it("is off by default and on with GLOSS_DEMO_ROUTES, a loopback guest setting or the embedded engine", () => {
    expect(isDemoEnabled(loadConfig({}))).toBe(false);
    expect(isDemoEnabled(loadConfig({ GLOSS_DEMO_ROUTES: "true" }))).toBe(true);
    expect(isDemoEnabled(loadConfig({ GLOSS_LOCAL_GUEST_ACCESS: "true", GLOSSY_PUBLIC_URL: "http://127.0.0.1:4173" }))).toBe(true);
    expect(isDemoEnabled(loadConfig({ GLOSS_LOCAL_GUEST_ACCESS: "true", GLOSSY_PUBLIC_URL: "https://gloss.li" }))).toBe(false);
    expect(isDemoEnabled(loadConfig({ GLOSSY_EMBEDDED_LOCAL_MODE: "true", GLOSSY_PUBLIC_URL: "http://127.0.0.1:4377" }))).toBe(true);
  });

  it("lists the demo pages and no public page or API route", () => {
    for (const path of ["/onboarding", "/editor", "/practice", "/words", "/expressions", "/settings", "/join/abc", "/dev/states"]) {
      expect(isHiddenDemoPath(path)).toBe(true);
    }
    for (const path of ["/", "/privacy", "/install", "/download/mac", "/api/me", "/api/health", "/editors"]) {
      expect(isHiddenDemoPath(path)).toBe(false);
    }
  });

  it("redirects demo pages to / and leaves public pages and API routes alone", () => {
    for (const path of ["/onboarding", "/editor", "/practice", "/words", "/expressions", "/settings", "/join/abc", "/dev/states"]) {
      const response = proxy(new NextRequest(`https://gloss.li${path}`));
      expect(response?.status).toBe(307);
      expect(response?.headers.get("location")).toBe("https://gloss.li/");
    }
    const forwarded = proxy(new NextRequest("http://127.0.0.1:3000/editor", { headers: { "x-forwarded-host": "gloss.li", "x-forwarded-proto": "https" } }));
    expect(forwarded?.headers.get("location")).toBe("https://gloss.li/");
    for (const path of ["/", "/privacy", "/install", "/download/mac", "/api/me", "/api/access/byok"]) {
      expect(proxy(new NextRequest(`https://gloss.li${path}`))).toBeUndefined();
    }
  });

  it("builds the redirect from GLOSSY_PUBLIC_URL when it is set, ignoring a forwarded host", () => {
    process.env.GLOSSY_PUBLIC_URL = "https://gloss.li/";
    const spoofed = proxy(new NextRequest("http://127.0.0.1:3000/editor", { headers: { "x-forwarded-host": "evil.example", "host": "other.example" } }));
    expect(spoofed?.headers.get("location")).toBe("https://gloss.li/");
    process.env.GLOSSY_PUBLIC_URL = "   ";
    const blank = proxy(new NextRequest("http://127.0.0.1:3000/editor", { headers: { "x-forwarded-host": "gloss.li", "x-forwarded-proto": "https" } }));
    expect(blank?.headers.get("location")).toBe("https://gloss.li/");
  });

  it("keeps the demo pages when the switch is on", () => {
    process.env.GLOSS_DEMO_ROUTES = "true";
    expect(proxy(new NextRequest("https://gloss.li/onboarding"))).toBeUndefined();
    expect(proxy(new NextRequest("https://gloss.li/editor"))).toBeUndefined();
  });

  it("turns guest enrollment off with the demo and on again with the switch", () => {
    expect(guestAccessAvailability(loadConfig({})).available).toBe(false);
    expect(guestAccessAvailability(loadConfig({ TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" })).available).toBe(false);
    expect(guestAccessAvailability(loadConfig({ GLOSS_DEMO_ROUTES: "true", TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" })).available).toBe(true);
  });
});

describe("download routes", () => {
  it("redirects each product to its newest release file", async () => {
    mockGithub([
      release("web-v1.0.0", ["gloss-web.tgz"]),
      release("extension-v0.3.0", ["gloss-extension-0.3.0.zip"]),
      release("desktop-v0.2.0", ["gloss-0.2.0-macos-x64.dmg", "gloss-0.2.0-macos-arm64.dmg", "gloss-0.2.0-macos-arm64.app.zip", "SHA256SUMS.txt"]),
      release("desktop-v0.1.0", ["gloss-0.1.0-macos-arm64.dmg"]),
    ]);
    const mac = await downloadMac();
    expect(mac.status).toBe(302);
    expect(mac.headers.get("location")).toBe(`${BASE}/desktop-v0.2.0/gloss-0.2.0-macos-arm64.dmg`);
    const extension = await downloadExtension();
    expect(extension.headers.get("location")).toBe(`${BASE}/extension-v0.3.0/gloss-extension-0.3.0.zip`);
  });

  it("serves the newest pre-release of a product until it has a stable version", async () => {
    const zip = (version: string) => release(`extension-v${version}`, [`gloss-extension-${version}.zip`], { prerelease: version.includes("-") });
    // GitHub's order follows commit dates, so the newest version is not always first.
    const alphas = [release("web-v0.3.0-alpha.1", []), zip("0.1.0-alpha.2"), zip("0.1.0-alpha.10"), zip("0.1.0-alpha.9")];
    mockGithub(alphas);
    expect((await downloadExtension()).headers.get("location")).toBe(`${BASE}/extension-v0.1.0-alpha.10/gloss-extension-0.1.0-alpha.10.zip`);
    expect(await findDownload("mac")).toEqual({ status: "none" });

    resetReleaseCache();
    mockGithub([...alphas, zip("0.1.0-beta.1")]);
    expect(await findDownload("extension")).toMatchObject({ status: "ready", version: "0.1.0-beta.1" });

    resetReleaseCache();
    mockGithub([zip("0.2.0-alpha.1"), zip("0.1.0"), ...alphas, zip("oops")]);
    expect(await findDownload("extension")).toMatchObject({ status: "ready", version: "0.1.0" });

    resetReleaseCache();
    mockGithub({ message: "rate limited" }, 403);
    expect(await findDownload("extension")).toEqual({ status: "unknown" });
  });

  it("opens the short page when the product has no release yet", async () => {
    mockGithub([release("extension-v0.3.0", ["gloss-extension-0.3.0.zip"]), release("desktop-v0.1.0", [], { draft: true })]);
    const mac = await downloadMac();
    expect(mac.headers.get("location")).toBe("/download/not-ready/mac");
    expect(mac.headers.get("cache-control")).toBe("no-store");
    mockGithub([]);
    resetReleaseCache();
    expect((await downloadExtension()).headers.get("location")).toBe("/download/not-ready/extension");
  });

  it("opens the short page when GitHub fails, answers badly or hangs", async () => {
    mockGithub({ message: "rate limited" }, 403);
    expect((await downloadMac()).headers.get("location")).toBe("/download/not-ready/mac");
    resetReleaseCache();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    expect((await downloadExtension()).headers.get("location")).toBe("/download/not-ready/extension");
    resetReleaseCache();
    mockGithub({ not: "a list" });
    expect((await downloadMac()).headers.get("location")).toBe("/download/not-ready/mac");
  });

  it("never links a file outside the repository's releases", async () => {
    mockGithub([{ tag_name: "desktop-v0.2.0", draft: false, assets: [{ name: "gloss.dmg", browser_download_url: "https://evil.example/gloss.dmg" }] }]);
    expect(await latestDownloadUrl("mac")).toBeNull();
  });

  it("asks GitHub without a token, with a timeout, and caches the list briefly", async () => {
    const fetchMock = mockGithub([release("desktop-v0.2.0", ["gloss-0.2.0-macos-arm64.dmg"])]);
    await downloadMac();
    await downloadMac();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/Kol-yan/gloss/releases?per_page=100");
    expect(Object.keys(init.headers as Record<string, string>)).not.toContain("Authorization");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    await latestDownloadUrl("mac", Date.now() + 6 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("remembers a failed lookup for about a minute", async () => {
    const failing = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", failing);
    const start = Date.now();
    expect(await latestDownloadUrl("mac", start)).toBeNull();
    expect(await latestDownloadUrl("extension", start + 30_000)).toBeNull();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await latestDownloadUrl("mac", start + 61_000)).toBeNull();
    expect(failing).toHaveBeenCalledTimes(2);
    const recovered = mockGithub([release("desktop-v0.2.0", ["gloss-0.2.0-macos-arm64.dmg"])]);
    expect(await latestDownloadUrl("mac", start + 125_000)).toContain("desktop-v0.2.0");
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it("serves the last good list for a while when GitHub then fails", async () => {
    mockGithub([release("desktop-v0.2.0", ["gloss-0.2.0-macos-arm64.dmg"])]);
    const start = Date.now();
    expect(await latestDownloadUrl("mac", start)).toContain("desktop-v0.2.0");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await latestDownloadUrl("mac", start + 10 * 60_000)).toContain("desktop-v0.2.0");
    expect(await latestDownloadUrl("mac", start + 2 * 60 * 60_000)).toBeNull();
  });
});
