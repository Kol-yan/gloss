import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { createServer as createNetServer } from "node:net";

const serverPath = join(process.cwd(), ".next/standalone/server.js");

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function send(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      headers: { host: `127.0.0.1:${port}`, ...headers },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
        headers: response.headers,
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function startLoopbackProxy(upstreamPort) {
  const proxy = createHttpServer((incoming, outgoing) => {
    const upstream = httpRequest({
      hostname: "127.0.0.1",
      port: upstreamPort,
      path: incoming.url,
      method: incoming.method,
      headers: { ...incoming.headers, host: `127.0.0.1:${upstreamPort}` },
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => {
      outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert(address && typeof address === "object");
  return { proxy, port: address.port };
}

async function stopProxy(proxy) {
  if (!proxy.listening) return;
  await new Promise((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()));
}

async function waitUntilReady(port, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Production server exited with code ${child.exitCode}`);
    try {
      const response = await send(port, "/api/health");
      if (response.status === 200) return;
    } catch {
      // Keep waiting while the standalone server starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Production server did not become ready");
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = once(child, "exit");
  const timeout = new Promise((resolve) => setTimeout(resolve, 3_000, "timeout"));
  if (await Promise.race([exited.then(() => "exit"), timeout]) === "timeout" && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

async function withProductionServer(tempDir, { localGuestAccess }, run) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const databasePath = join(tempDir, `guest-access-${port}.sqlite`);
  const env = {
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    GLOSSY_PUBLIC_URL: origin,
    GLOSSY_DATABASE_PATH: databasePath,
    GLOSSY_MODEL_MOCK: "false",
    META_API_KEY: "test-only-meta-key",
    OPENROUTER_API_KEY: "test-only-or-key",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  if (localGuestAccess !== undefined) env.GLOSS_LOCAL_GUEST_ACCESS = String(localGuestAccess);
  const child = spawn(process.execPath, [serverPath], {
    cwd: join(process.cwd(), ".next/standalone"),
    env,
    stdio: "ignore",
  });
  try {
    await waitUntilReady(port, child);
    await run({ port, origin });
  } finally {
    await stopServer(child);
  }
}

function sameOriginHeaders(origin) {
  return {
    origin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
}

async function main() {
  await access(serverPath);
  const tempDir = await mkdtemp("/tmp/glossy-guest-http-");
  try {
    await withProductionServer(tempDir, {}, async ({ port, origin }) => {
      const availability = await send(port, "/api/access/guest");
      assert.equal(availability.status, 200);
      assert.deepEqual(JSON.parse(availability.body), { siteKey: null, available: false });

      const headers = sameOriginHeaders(origin);
      const web = await send(port, "/api/access/guest", { method: "POST", headers, body: "{}" });
      assert.equal(web.status, 503, "the default setting must keep production guest access closed");
      const desktop = await send(port, "/api/access/guest/desktop", { method: "POST", headers, body: "{}" });
      assert.equal(desktop.status, 503, "desktop guest access must also stay closed by default");

      const spoofed = await send(port, "/api/access/guest/desktop", {
        method: "POST",
        headers: { ...headers, "x-forwarded-for": "127.0.0.1" },
        body: "{}",
      });
      assert.equal(spoofed.status, 503, "loopback XFF must not enable the operator setting");

      let proxy;
      try {
        proxy = await startLoopbackProxy(port);
        const proxied = await send(proxy.port, "/api/access/guest/desktop", {
          method: "POST",
          headers: { ...headers, "x-forwarded-for": "127.0.0.1" },
          body: "{}",
        });
        assert.equal(proxied.status, 503, "the default setting must stay closed through a loopback proxy");
      } finally {
        if (proxy) await stopProxy(proxy.proxy);
      }
    });

    await withProductionServer(tempDir, { localGuestAccess: true }, async ({ port, origin }) => {
      const availability = await send(port, "/api/access/guest");
      assert.equal(availability.status, 200);
      assert.deepEqual(JSON.parse(availability.body), { siteKey: null, available: true });

      const headers = sameOriginHeaders(origin);
      const web = await send(port, "/api/access/guest", { method: "POST", headers, body: "{}" });
      assert.equal(web.status, 200, "the explicit loopback setting should allow web enrollment");

      const desktop = await send(port, "/api/access/guest/desktop", { method: "POST", headers, body: "{}" });
      assert.equal(desktop.status, 200, "the explicit loopback setting should allow desktop enrollment");
      assert.match(desktop.headers["set-cookie"]?.join(";") ?? "", /glossy_session/);
    });

    console.log("PASS: production loopback guest access is closed by default and works with explicit operator opt-in");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

await main();
