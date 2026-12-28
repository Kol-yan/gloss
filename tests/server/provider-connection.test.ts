import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTION_IDLE_MS, guardedAgents, overOpenConnection, restingPool } from "@/server/models/connection";
import { createPinnedFetcher } from "@/server/models/key-test";
import { isAllowedLocalIp } from "@/server/models/local-address";

let server: Server;
let connections = 0;
let requests = 0;
let port = 0;

beforeEach(async () => {
  connections = 0;
  requests = 0;
  server = createServer((_request, response) => { requests += 1; response.end("ok"); });
  server.on("connection", () => { connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("connections to model providers", () => {
  it("are used again by the next request", async () => {
    const agents = guardedAgents();
    const send = createPinnedFetcher(async () => ["127.0.0.1"], ["http:"], isAllowedLocalIp, agents);
    for (let round = 0; round < 3; round += 1) {
      expect(await (await send(`http://models.test:${port}/v1`, { method: "GET" })).text()).toBe("ok");
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect({ requests, connections }).toEqual({ requests: 3, connections: 1 });
    expect((agents("http:") as unknown as { options: object }).options).toMatchObject({ keepAlive: true, timeout: 60_000 });
  });

  it("do not let an open connection past the address guard", async () => {
    let addresses = ["127.0.0.1"];
    let allowed = isAllowedLocalIp;
    const send = createPinnedFetcher(async () => addresses, ["http:"], (address, protocol) => allowed(address, protocol), guardedAgents());
    const ask = () => send(`http://models.test:${port}/v1`, { method: "POST", body: "{}" });
    await (await ask()).text();
    // The name now leads somewhere else, at least partly.
    addresses = ["127.0.0.1", "169.254.169.254"];
    await expect(ask()).rejects.toThrow("Address is not allowed");
    // The name looks right, but the connection was made to an address refused now.
    addresses = ["10.0.0.7"];
    allowed = (address) => address === "10.0.0.7";
    await expect(ask()).rejects.toThrow("Address is not allowed");
    expect(requests).toBe(1);
  });

  it("do not wait for a name lookup longer than the request may take", async () => {
    const send = createPinnedFetcher(() => new Promise(() => undefined), ["http:"], isAllowedLocalIp, guardedAgents());
    await expect(send(`http://models.test:${port}/v1`, { method: "GET", signal: AbortSignal.timeout(20) })).rejects.toThrow();
  });

  it("start anew after a rest or a clock that jumped", () => {
    let now = 1_000_000;
    const closed: number[] = [];
    let made = 0;
    const pool = restingPool(() => (made += 1), (old) => closed.push(old), () => now);
    expect(pool()).toBe(1);
    now += CONNECTION_IDLE_MS; expect(pool()).toBe(1);
    now += CONNECTION_IDLE_MS + 1; expect(pool()).toBe(2);
    now -= 5; expect(pool()).toBe(3);
    expect(closed).toEqual([1, 2]);
  });

  it("carry Node's own fetch as well", async () => {
    const init = overOpenConnection({ method: "GET" }) as RequestInit & { dispatcher?: object };
    expect(init.dispatcher).toBeDefined();
    const again = overOpenConnection({ method: "GET" }) as RequestInit & { dispatcher?: object };
    expect(again.dispatcher).toBe(init.dispatcher);
    vi.unstubAllGlobals();
    for (let round = 0; round < 2; round += 1) {
      expect(await (await fetch(`http://127.0.0.1:${port}/`, init)).text()).toBe("ok");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect({ requests, connections }).toEqual({ requests: 2, connections: 1 });
  });
});
