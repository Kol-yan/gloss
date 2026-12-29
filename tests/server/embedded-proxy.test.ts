import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

const saved = new Map<string, string | undefined>();

function withEmbeddedEnv(run: () => Promise<void> | void) {
  for (const key of ["GLOSSY_EMBEDDED_LOCAL_MODE", "GLOSSY_PUBLIC_URL", "PORT"]) {
    saved.set(key, process.env[key]);
  }
  process.env.GLOSSY_EMBEDDED_LOCAL_MODE = "true";
  process.env.GLOSSY_PUBLIC_URL = "http://127.0.0.1:4377";
  process.env.PORT = "4377";
  return Promise.resolve(run()).finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });
}

function request(host: string, extraHeaders: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1:4377/api/words/today", {
    headers: { host, ...extraHeaders },
  });
}

describe("embedded request guard", () => {
  afterEach(() => saved.clear());

  it("refuses untrusted hosts and forwarded hosts before a route can run", async () => {
    await withEmbeddedEnv(async () => {
      for (const incoming of [
        request("evil.example"),
        request("127.0.0.1:4377", { "x-forwarded-host": "evil.example" }),
        request("evil.example", { origin: "http://evil.example" }),
        request("localhost:4377", { origin: "http://evil.example" }),
      ]) {
        let routeRan = false;
        const denied = await proxy(incoming);
        if (!denied) routeRan = true;
        expect(denied?.status).toBe(403);
        expect(routeRan).toBe(false);
      }
    });
  });

  it("allows only the engine's IPv4 and localhost hostnames", async () => {
    await withEmbeddedEnv(async () => {
      expect(await proxy(request("127.0.0.1:4377"))).toBeUndefined();
      expect(await proxy(request("localhost:4377"))).toBeUndefined();
      expect(await proxy(request("127.0.0.1:4377", { "x-forwarded-host": "127.0.0.1:4377" }))).toBeUndefined();
      expect(await proxy(request("127.0.0.1:4377", { origin: "chrome-extension://abcdefghijklmnop" }))).toBeUndefined();
    });
  });

  it("lets requests of a copy run from source through", async () => {
    process.env.GLOSSY_EMBEDDED_LOCAL_MODE = "false";
    process.env.GLOSSY_PUBLIC_URL = "http://localhost:4377";
    expect(await proxy(request("localhost:4377"))).toBeUndefined();
  });
});
