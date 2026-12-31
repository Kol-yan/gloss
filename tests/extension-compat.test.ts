import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../extension/lib/api.mjs";
import { compareVersions, displayVersion, extensionVersion, outdatedSide } from "../extension/lib/compat.mjs";
import { createRouter } from "../extension/lib/router.mjs";
import { accountLines } from "../extension/lib/status.mjs";
import { statusLineFor } from "@/shared/suggestions/ui/status-line";
import { MetaResponse } from "@/shared/contracts";
import { serverMeta } from "@/server/version";

const VERSION = "0.2.0-alpha.1";
const meta = (over: Record<string, unknown> = {}) => ({ server: "0.2.0", api: 1, minClient: { desktop: "0.1.0", extension: "0.1.0-alpha.1" }, ...over });
const json = (body: unknown, status = 200) => Response.json(body, { status });
const ME = { learner: { id: "learner-1" }, accessMode: "byok", aiEnabled: true, quotas: {} };

function setup(answerMeta: () => Response | Promise<Response>, target: Record<string, unknown> = { origin: "https://gloss.example" }, answerMe: () => Response | Promise<Response> = () => json(ME)) {
  let time = 1_000_000;
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => (url.endsWith("/api/meta") ? answerMeta() : answerMe()));
  const api = createApi({ fetch: fetch as never, resolveOrigin: async () => target as never, randomId: () => "request-1", version: VERSION, platform: "chrome", now: () => time });
  const asked = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/api/meta")).length;
  return { api, fetch, asked, wait: (ms: number) => { time += ms; } };
}

describe("version order", () => {
  it("follows semantic versioning and ignores a browser's build number", () => {
    const ordered = ["0.1.0-alpha.1", "0.1.0-alpha.2", "0.1.0-alpha.10", "0.1.0-beta.1", "0.1.0-rc.1", "0.1.0", "0.1.1-alpha.1", "0.2.0", "1.0.0"];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(compareVersions(ordered[index - 1], ordered[index]), ordered[index]).toBe(-1);
      expect(compareVersions(ordered[index], ordered[index - 1]), ordered[index]).toBe(1);
    }
    expect(compareVersions("0.1.0.12", "0.1.0")).toBe(0);
    expect(compareVersions("next", "0.1.0")).toBeNaN();
  });
});

describe("which side is outdated", () => {
  it("accepts this repository's own server", () => {
    const own = MetaResponse.parse(serverMeta());
    expect(outdatedSide(own, JSON.parse(readFileSync("extension/manifest.json", "utf8")).version_name)).toBeNull();
  });

  it("names the client or the server, and never blocks on an unreadable answer", () => {
    expect(outdatedSide(meta(), VERSION)).toBeNull();
    expect(outdatedSide(meta({ api: 2 }), VERSION)).toBe("client");
    expect(outdatedSide(meta({ api: 0 }), VERSION)).toBe("server");
    expect(outdatedSide(meta({ minClient: { extension: "0.2.0-alpha.2" } }), VERSION)).toBe("client");
    for (const odd of [null, {}, { api: "2" }, meta({ minClient: undefined }), meta({ minClient: { extension: "soon" } })]) {
      expect(outdatedSide(odd, VERSION)).toBeNull();
    }
  });
});

describe("connecting", () => {
  it("sends the version and the browser with every request", async () => {
    const { api, fetch } = setup(() => json(meta()));
    await expect(api.me()).resolves.toMatchObject({ ok: true, learnerId: "learner-1" });
    expect(fetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)["X-Gloss-Client"]))
      .toEqual(Array(2).fill("extension/0.2.0-alpha.1 (chrome)"));
  });

  it("names only the product without consent, and asks before every request", async () => {
    let shares = false;
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(ME));
    const api = createApi({
      fetch: fetch as never, resolveOrigin: async () => ({ origin: "https://gloss.example" }) as never, randomId: () => "request-1",
      version: VERSION, platform: "firefox", sharesVersion: async () => shares,
    });
    const label = () => (fetch.mock.calls.at(-1)![1]?.headers as Record<string, string>)["X-Gloss-Client"];
    await api.listWords();
    expect(label()).toBe("extension");
    shares = true;
    await api.listWords();
    expect(label()).toBe("extension/0.2.0-alpha.1 (firefox)");
  });

  it("says what to update, and notices the update within a minute", async () => {
    let answer = meta({ api: 2 });
    const { api, wait, asked } = setup(() => json(answer));
    await expect(api.me()).resolves.toEqual({ ok: false, error: "update_extension" });
    answer = meta();
    await expect(api.me()).resolves.toEqual({ ok: false, error: "update_extension" });
    expect(asked()).toBe(1);
    wait(60_001);
    await expect(api.me()).resolves.toMatchObject({ ok: true });
  });

  it("tells the Mac app's engine from any other server", async () => {
    await expect(setup(() => json(meta({ api: 0 }))).api.me()).resolves.toEqual({ ok: false, error: "update_server" });
    const engine = { origin: "http://127.0.0.1:43180", sessionToken: "token-of-the-app" };
    await expect(setup(() => json(meta({ api: 0 })), engine).api.me()).resolves.toEqual({ ok: false, error: "update_app" });
  });

  it("explains a mismatch even when the account answer is already unreadable", async () => {
    const { api } = setup(() => json(meta({ api: 2 })), undefined, () => json({ changed: true }));
    await expect(api.me()).resolves.toEqual({ ok: false, error: "update_extension" });
  });

  it("keeps working with a server that has no /api/meta", async () => {
    for (const old of [() => new Response("Not found", { status: 404 }), () => new Response("<!doctype html>", { status: 200 }), () => json({}, 500)]) {
      const { api, asked } = setup(old);
      await expect(api.me()).resolves.toMatchObject({ ok: true });
      await expect(api.me()).resolves.toMatchObject({ ok: true });
      expect(asked()).toBe(1);
    }
  });

  it("asks for the version beside the account, not after it", async () => {
    let answerAccount = (_: Response) => {};
    const account = new Promise<Response>((resolve) => { answerAccount = resolve; });
    const { api, asked } = setup(() => json(meta()), undefined, () => account);
    const pending = api.me();
    await vi.waitFor(() => expect(asked()).toBe(1));
    answerAccount(json({ learner: { id: "learner-a" } }));
    await expect(pending).resolves.toMatchObject({ ok: true });
  });

  it("does not let a lost version answer break the connection, and asks again", async () => {
    const { api, asked } = setup(() => { throw new Error("offline"); });
    await expect(api.me()).resolves.toMatchObject({ ok: true });
    await expect(api.me()).resolves.toMatchObject({ ok: true });
    expect(asked()).toBe(2);
  });
});

describe("what the person sees", () => {
  it("is one short phrase in the popup and in the field window", async () => {
    const { api } = setup(() => json(meta({ api: 2 })));
    const router = createRouter({
      api, extensionId: "gloss", randomToken: () => "token",
      getSettings: async () => ({ appOrigin: "https://gloss.example", checksEnabled: true, checksOffSites: [], checksPausedSites: {} }),
    } as never);
    const status = await router.handle({ type: "status" }, { id: "gloss" });
    expect(status).toMatchObject({ ok: false, error: "update_extension" });
    expect(accountLines(status)).toEqual({ text: "Update the gloss extension", note: "", openApp: false });
    expect(accountLines({ ok: false, error: "update_app" }).text).toBe("Update gloss for Mac");
    expect(accountLines({ ok: false, error: "update_server" }).text).toBe("Update gloss for Mac");
    for (const target of ["update_extension", "update_app", "update_server"]) {
      expect(statusLineFor({ kind: "update", target })?.text).toBe(accountLines({ ok: false, error: target }).text);
    }
  });

  it("is the full version in Chrome and the numbers in Firefox", () => {
    expect(displayVersion({ version: "0.1.0.12", version_name: "0.1.0-alpha.1" })).toBe("gloss 0.1.0-alpha.1");
    expect(displayVersion({ version: "0.1.0.12" })).toBe("gloss 0.1.0.12");
    expect(extensionVersion({ version: "0.1.0.12", version_name: "0.1.0-alpha.1" })).toBe("0.1.0-alpha.1");
    for (const page of ["popup", "options"]) expect(readFileSync(`extension/${page}.html`, "utf8")).toContain('id="version"');
  });
});
