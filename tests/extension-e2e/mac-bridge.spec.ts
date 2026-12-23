import { chromium, expect, test, type BrowserContext, type Worker } from "@playwright/test";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

// The app's bridge gives the engine session to browsers only. Here the real
// bridge (built from desktop/src-tauri) faces a real Chromium with the
// packaged extension, and a program that is not a browser.
const runFile = promisify(execFile);
const CRATE = path.resolve("desktop/src-tauri");
const EXTENSION_ID = "eopbffapghhildghekakcmpejicjnfib";
const SESSION = "bridge-e2e-session1";
const CONNECTION_REQUEST = { method: "POST", headers: { Accept: "application/json", "X-Gloss-Extension-Client": "gloss" } };

function missingTool(): string | null {
  if (process.platform !== "darwin") return "the bridge proves its peer on macOS only";
  if (spawnSync("cargo", ["--version"]).status !== 0) return "cargo is not installed";
  if (!existsSync(path.resolve("desktop/dist"))) return "the desktop frontend is not built (npm run build in desktop/)";
  return null;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

// Points the packaged copy at the test bridge, so an installed app on the
// real port is never asked.
async function usePort(directory: string, port: number): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.m?js$/u.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = await readFile(file, "utf8");
    if (text.includes("47931")) await writeFile(file, text.replaceAll("47931", String(port)));
  }
}

test.describe("the Mac app bridge", () => {
  const skipReason = missingTool();
  test.skip(skipReason !== null, skipReason ?? "");

  let folder = "";
  let bridge: ChildProcess | null = null;
  let bridgeUrl = "";
  let engine: Server | null = null;
  let engineOrigin = "";
  const engineRequests: IncomingMessage[] = [];
  let context: BrowserContext | null = null;
  let worker: Worker;
  let stranger: Worker;

  test.beforeAll(async () => {
    // The first run compiles the app's crate.
    test.setTimeout(900_000);
    folder = await mkdtemp(path.join(tmpdir(), "gloss-mac-bridge-"));

    engine = createServer((request, response) => {
      engineRequests.push(request);
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin ?? "*");
      response.setHeader("Access-Control-Allow-Headers", "Accept, Content-Type, X-Gloss-Client, X-Gloss-Learner, X-Gloss-Session");
      if (request.method === "OPTIONS") return void response.writeHead(204).end();
      if (request.url === "/page") {
        response.setHeader("Content-Type", "text/html");
        return void response.end("<!doctype html><title>Web page</title>");
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url === "/api/me"
        ? { learner: { id: "bridge-learner", displayName: "You" }, accessMode: "byok", keySource: "server", aiEnabled: true, quotas: {} }
        : {}));
    });
    engineOrigin = `http://127.0.0.1:${await listen(engine)}`;

    bridge = spawn("cargo", ["test", "--quiet", "--lib", "--", "--ignored", "--exact", "--nocapture",
      "windows::presence_tests::serve_bridge_for_extension_e2e"], {
      cwd: CRATE,
      env: { ...process.env, GLOSS_E2E_ENGINE_ORIGIN: engineOrigin, GLOSS_E2E_SESSION: SESSION },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const port = await new Promise<number>((resolve, reject) => {
      bridge?.once("error", reject);
      bridge?.once("exit", (code) => reject(new Error(`The bridge stopped before it was ready (exit ${code})`)));
      createInterface({ input: bridge!.stdout! }).on("line", (line) => {
        const found = /gloss-bridge-port=(\d+)/u.exec(line);
        if (found) resolve(Number(found[1]));
      });
    });
    bridgeUrl = `http://127.0.0.1:${port}`;

    const extension = path.join(folder, "extension");
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      env: { ...process.env, GLOSS_EXTENSION_PACKAGE_OUT: extension },
    });
    await usePort(extension, port);
    // Another extension the learner installed, allowed to read every site.
    const other = path.join(folder, "other-extension");
    await mkdir(other);
    await writeFile(path.join(other, "manifest.json"), JSON.stringify({
      manifest_version: 3, name: "Another extension", version: "1.0",
      host_permissions: ["http://*/*", "https://*/*"], background: { service_worker: "worker.js" },
    }));
    await writeFile(path.join(other, "worker.js"), "");
    context = await chromium.launchPersistentContext(path.join(folder, "profile"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${extension},${other}`, `--load-extension=${extension},${other}`],
    });
    await expect.poll(() => context!.serviceWorkers().length).toBe(2);
    worker = context.serviceWorkers().find((item) => new URL(item.url()).host === EXTENSION_ID)!;
    stranger = context.serviceWorkers().find((item) => item !== worker)!;
    expect(worker, "the packaged extension has its permanent ID").toBeTruthy();
  });

  test.afterAll(async () => {
    await context?.close();
    // The bridge serves until its input closes.
    bridge?.stdin?.end();
    engine?.closeAllConnections();
    engine?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test("the packaged extension connects to the engine through it", async () => {
    const popup = await context!.newPage();
    await popup.goto(new URL("popup.html", worker.url()).href);
    await expect.poll(() => engineRequests.filter((request) => request.url === "/api/me")
      .map((request) => request.headers["x-gloss-session"])).toContain(SESSION);
    await popup.close();
  });

  const ask = (from: Worker, url: string, init: RequestInit) => from.evaluate(async ([target, options]) => {
    try {
      const response = await fetch(target, options);
      return { status: response.status, text: await response.text() };
    } catch {
      return { status: 0, text: "" };
    }
  }, [url, init] as const);

  test("only our extension gets the session, by the Origin Chromium adds to a POST", async () => {
    const connection = `${bridgeUrl}/connection`;
    for (const [from, name] of [[worker, "ours"], [stranger, "stranger"]] as const) {
      await ask(from, `${engineOrigin}/headers-${name}`, CONNECTION_REQUEST);
      expect(engineRequests.find((request) => request.url === `/headers-${name}` && request.method === "POST")?.headers.origin)
        .toBe(`chrome-extension://${new URL(from.url()).host}`);
    }

    const ours = await ask(worker, connection, CONNECTION_REQUEST);
    expect(ours.status).toBe(200);
    expect(JSON.parse(ours.text)).toEqual({ origin: engineOrigin, sessionToken: SESSION });

    // An extension that forges Origin is out of reach of this check: Chromium
    // lets extensions rewrite that header.
    for (const init of [
      CONNECTION_REQUEST,
      { ...CONNECTION_REQUEST, referrerPolicy: "no-referrer" as const },
      { ...CONNECTION_REQUEST, mode: "no-cors" as const },
    ]) {
      const answer = await ask(stranger, connection, init);
      expect(answer.status, JSON.stringify(init)).not.toBe(200);
      expect(answer.text).not.toContain(SESSION);
      expect(answer.text).not.toContain(engineOrigin);
    }
  });

  test("a GET, which carries no Origin, gives nobody the session", async () => {
    for (const from of [worker, stranger]) {
      const answer = await ask(from, `${bridgeUrl}/connection`, { headers: CONNECTION_REQUEST.headers });
      expect([403, 405]).toContain(answer.status);
      expect(answer.text).not.toContain(SESSION);
      expect(answer.text).not.toContain(engineOrigin);
    }
  });

  test("a program that is not a browser gets 403 and no data", async () => {
    // curl can name any Origin, which fetch in Node cannot.
    const claimed = `chrome-extension://${EXTENSION_ID}`;
    for (const origin of [[], ["-H", `Origin: ${claimed}`]]) {
      const { stdout } = await runFile("curl", ["-s", "-i", "-X", "POST", "-H", "X-Gloss-Extension-Client: gloss", ...origin,
        `${bridgeUrl}/connection`]);
      expect(stdout).toMatch(/^HTTP\/1\.1 403 /u);
      expect(stdout).not.toContain(SESSION);
      expect(stdout).not.toContain(engineOrigin);
    }
  });

  test("a web page in the same browser cannot read the session", async () => {
    const page = await context!.newPage();
    await page.goto(`${engineOrigin}/page`);
    const read = (init: RequestInit) => page.evaluate(async ([url, options]) => {
      try {
        return await (await fetch(url, options)).text();
      } catch {
        return "blocked";
      }
    }, [`${bridgeUrl}/connection`, init] as const);
    expect(await read(CONNECTION_REQUEST)).toBe("blocked");
    expect(await read({})).toBe("blocked");
    expect(await read({ mode: "no-cors" })).toBe("");
    await page.close();
  });
});
