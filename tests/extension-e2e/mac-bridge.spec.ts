import { chromium, expect, test, type BrowserContext, type Worker } from "@playwright/test";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";
import { promisify } from "node:util";
import { turnOnChecks } from "./harness";

// The Mac app gives the engine session to our extension only. Here the real app
// code and the real helper (built from desktop/src-tauri) run from an app
// bundle in a temporary home folder and face a real Chromium with the packaged
// extension, another extension, a web page and other programs. The helper only
// accepts a browser that macOS lists as a running app, so this also proves that
// Chromium itself started it.
const runFile = promisify(execFile);
const CRATE = path.resolve("desktop/src-tauri");
const EXTENSION_ID = "eopbffapghhildghekakcmpejicjnfib";
const HOST = "li.gloss.desktop";
const SESSION = "bridge-e2e-session1";
const SERVE = ["--ignored", "--exact", "--nocapture", "browser_link::tests::serve_link_for_extension_e2e"];

function missingTool(): string | null {
  if (process.platform !== "darwin") return "gloss for Mac runs on macOS only";
  if (spawnSync("cargo", ["--version"]).status !== 0) return "cargo is not installed";
  if (!existsSync(path.resolve("desktop/dist"))) return "the desktop frontend is not built (npm run build in desktop/)";
  return null;
}

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

// Points the packaged copy at the test's port, so an installed app on the real
// port is never asked.
async function usePort(directory: string, port: number): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.m?js$/u.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = await readFile(file, "utf8");
    if (text.includes("47931")) await writeFile(file, text.replaceAll("47931", String(port)));
  }
}

/** The programs Cargo builds: the app's tests, which can serve the link, and the helper. */
async function buildPrograms(): Promise<{ app: string; helper: string }> {
  const executables = async (args: string[]) => {
    const { stdout } = await runFile("cargo", [...args, "--quiet", "--message-format=json"], { cwd: CRATE, maxBuffer: 1 << 28 });
    return stdout.split("\n").filter((line) => line.startsWith("{"))
      .map((line) => (JSON.parse(line) as { executable?: string | null }).executable).filter((file): file is string => Boolean(file));
  };
  const [app] = await executables(["test", "--lib", "--no-run"]);
  const [helper] = await executables(["build", "--bin", "gloss-browser-link"]);
  return { app, helper };
}

test.describe.serial("the Mac app and this browser", () => {
  const skipReason = missingTool();
  test.skip(skipReason !== null, skipReason ?? "");

  let folder = "";
  let home = "";
  let manifestFile = "";
  let programs: { app: string; helper: string };
  let app: { process: ChildProcess; lines: Interface; presence: number } | null = null;
  // One steady port for the packaged extension; it passes on to the running app.
  let port: Server | null = null;
  let portUrl = "";
  let engine: Server | null = null;
  let engineOrigin = "";
  const engineRequests: IncomingMessage[] = [];
  let context: BrowserContext | null = null;
  let ours: Worker;
  let stranger: Worker;

  const programFolder = (bundle: string) => path.join(folder, bundle, "Contents/MacOS");

  async function install(bundle: string): Promise<void> {
    await mkdir(programFolder(bundle), { recursive: true });
    await copyFile(programs.app, path.join(programFolder(bundle), "gloss-desktop"));
    await copyFile(programs.helper, path.join(programFolder(bundle), "gloss-browser-link"));
  }

  async function startApp(bundle = "gloss.app"): Promise<void> {
    const child: ChildProcess = spawn(path.join(programFolder(bundle), "gloss-desktop"), SERVE, {
      env: { ...process.env, HOME: home, GLOSS_E2E_HOME: home, GLOSS_E2E_ENGINE_ORIGIN: engineOrigin, GLOSS_E2E_SESSION: SESSION },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout! });
    const presence = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`The app stopped before it was ready (exit ${code})`)));
      lines.on("line", (line) => {
        const found = /gloss-presence-port=(\d+)/u.exec(line);
        if (found) resolve(Number(found[1]));
      });
    });
    app = { process: child, lines, presence };
  }

  async function quitApp(): Promise<void> {
    if (!app) return;
    const { process: child } = app;
    app = null;
    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await gone;
  }

  /** What the app's writing guard would hear about this browser. */
  async function appStaysOut(): Promise<boolean> {
    const { stdout } = await runFile("ps", ["-axo", "pid=,ppid=,command="]);
    const browser = stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
      .find((row) => row?.[3].includes(`--user-data-dir=${path.dirname(path.dirname(manifestFile))}`) && !row[3].includes("--type="));
    const answer = new Promise<string>((resolve) => app!.lines.once("line", resolve));
    app!.process.stdin!.write(`${browser![1]}\n`);
    return (await answer) === "gloss-owned=true";
  }

  const ask = (from: Worker, url: string, init: RequestInit) => from.evaluate(async ([target, options]) => {
    try {
      const response = await fetch(target, options);
      return { status: response.status, text: await response.text() };
    } catch {
      return { status: 0, text: "" };
    }
  }, [url, init] as const);

  const popupText = async (): Promise<string> => {
    const popup = await context!.newPage();
    try {
      await popup.goto(`chrome-extension://${EXTENSION_ID}/popup.html`);
      await expect(popup.locator("#account")).not.toHaveText(/^(?:Connecting…)?$/u);
      return (await popup.locator("#account").textContent()) ?? "";
    } finally {
      await popup.close();
    }
  };

  test.beforeAll(async () => {
    // The first run compiles the app's crate.
    test.setTimeout(900_000);
    programs = await buildPrograms();
    // Short on purpose: macOS limits the length of a socket's path.
    folder = await realpath(await mkdtemp("/tmp/gloss-link-"));
    home = path.join(folder, "home");
    await mkdir(home);
    await writeFile(path.join(home, "gloss-e2e-home"), "");
    const userData = path.join(home, "Library/Application Support/Chromium");
    manifestFile = path.join(userData, "NativeMessagingHosts", `${HOST}.json`);

    engine = createServer((request, response) => {
      engineRequests.push(request);
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin ?? "*");
      response.setHeader("Access-Control-Allow-Credentials", "true");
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

    port = createServer((request, response) => {
      if (!app) return void request.socket.destroy();
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const headers = Object.entries(request.headers).filter(([name]) => !["host", "connection", "content-length"].includes(name))
          .flatMap(([name, value]) => ["-H", `${name}: ${String(value)}`]);
        // curl, unlike fetch, passes every header on, the forged ones too.
        execFile("curl", ["-s", "-i", "-X", request.method!, ...headers, `http://127.0.0.1:${app?.presence}${request.url}`], (_error, stdout) => {
          response.socket?.end(stdout);
        });
      });
    });
    const portNumber = await listen(port);
    portUrl = `http://127.0.0.1:${portNumber}`;

    const extension = path.join(folder, "extension");
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      env: { ...process.env, GLOSS_EXTENSION_PACKAGE_OUT: extension },
    });
    await usePort(extension, portNumber);
    // Another extension the person installed. It may read every site, talk to
    // Mac apps and rewrite headers, so it can name our extension in Origin.
    const other = path.join(folder, "other-extension");
    await mkdir(other);
    await writeFile(path.join(other, "manifest.json"), JSON.stringify({
      manifest_version: 3, name: "Another extension", version: "1.0",
      permissions: ["nativeMessaging", "declarativeNetRequest"],
      host_permissions: ["http://*/*", "https://*/*"], background: { service_worker: "worker.js" },
    }));
    await writeFile(path.join(other, "worker.js"), "");

    // The browser starts first, with no app on this Mac.
    await mkdir(userData, { recursive: true });
    context = await chromium.launchPersistentContext(userData, {
      channel: "chromium",
      headless: true,
      env: { ...process.env, HOME: home } as Record<string, string>,
      args: [`--disable-extensions-except=${extension},${other}`, `--load-extension=${extension},${other}`],
    });
    await expect.poll(() => context!.serviceWorkers().length).toBe(2);
    ours = context.serviceWorkers().find((item) => new URL(item.url()).host === EXTENSION_ID)!;
    stranger = context.serviceWorkers().find((item) => item !== ours)!;
    expect(ours, "the packaged extension has its permanent ID").toBeTruthy();
    await turnOnChecks(context, ours);
  });

  test.afterAll(async () => {
    await context?.close();
    await quitApp();
    for (const server of [engine, port]) {
      server?.closeAllConnections();
      server?.close();
    }
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test("the extension connects by itself to an app installed while the browser runs", async () => {
    test.setTimeout(90_000);
    expect(existsSync(manifestFile)).toBe(false);
    await install("gloss.app");
    await startApp();
    expect(JSON.parse(await readFile(manifestFile, "utf8"))).toMatchObject({
      name: HOST, path: path.join(programFolder("gloss.app"), "gloss-browser-link"),
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    });
    // Nobody opens the extension: the app hears from it alone.
    await expect.poll(appStaysOut, { timeout: 45_000 }).toBe(true);
    expect(await popupText()).toBe("Connected to gloss for Mac");
    expect(engineRequests.filter((request) => request.url === "/api/me").map((request) => request.headers["x-gloss-session"])).toContain(SESSION);
  });

  test("another extension gets nothing from the port, even with our name in Origin", async () => {
    // Proof that the forgery works: a server sees our extension's address.
    await stranger.evaluate(async (origin) => {
      const api = (globalThis as unknown as { chrome: { declarativeNetRequest: { updateSessionRules(rules: unknown): Promise<void> } } }).chrome;
      await api.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: 1, priority: 1, condition: { urlFilter: "|http://127.0.0.1", resourceTypes: ["xmlhttprequest", "other"] },
          action: { type: "modifyHeaders", requestHeaders: [{ header: "origin", operation: "set", value: origin }] },
        }],
      });
    }, `chrome-extension://${EXTENSION_ID}`);
    await ask(stranger, `${engineOrigin}/forged`, { method: "POST" });
    expect(engineRequests.find((request) => request.url === "/forged" && request.method === "POST")?.headers.origin)
      .toBe(`chrome-extension://${EXTENSION_ID}`);

    const headers = { Accept: "application/json", "X-Gloss-Extension-Client": "gloss" };
    for (const init of [{ method: "POST", headers }, { method: "POST", headers, referrerPolicy: "no-referrer" as const }, { headers }, {}]) {
      for (const page of ["/connection", "/", "/browser-link", "/api/me"]) {
        const answer = await ask(stranger, `${portUrl}${page}`, init);
        expect(answer.text, `${page} ${JSON.stringify(init)}`).not.toContain(SESSION);
        expect(answer.text).not.toContain(engineOrigin);
      }
    }
  });

  test("another extension cannot open the link either: the browser refuses", async () => {
    const connect = (from: Worker) => from.evaluate((host) => new Promise<{ heard: unknown; error: string | null }>((resolve) => {
      type Port = {
        onMessage: { addListener(run: (message: unknown) => void): void };
        onDisconnect: { addListener(run: () => void): void };
        postMessage(message: unknown): void; disconnect(): void;
      };
      const { runtime } = (globalThis as unknown as { chrome: { runtime: { connectNative(name: string): Port; lastError?: { message: string } } } }).chrome;
      const link = runtime.connectNative(host);
      link.onMessage.addListener((message) => { resolve({ heard: message, error: null }); link.disconnect(); });
      link.onDisconnect.addListener(() => resolve({ heard: null, error: runtime.lastError?.message ?? "" }));
      link.postMessage({ type: "engine" });
    }), HOST);
    expect(await connect(stranger)).toEqual({ heard: null, error: "Access to the specified native messaging host is forbidden." });
    expect((await connect(ours)).heard).toEqual({ type: "app", running: true });
  });

  test("a web page and other programs get nothing", async () => {
    const page = await context!.newPage();
    await page.goto(`${engineOrigin}/page`);
    for (const init of [{ method: "POST", headers: { "X-Gloss-Extension-Client": "gloss" } }, {}, { mode: "no-cors" as const }]) {
      const read = await page.evaluate(async ([url, options]) => {
        try {
          return await (await fetch(url, options)).text();
        } catch {
          return "blocked";
        }
      }, [`${portUrl}/connection`, init] as const);
      expect(["blocked", ""]).toContain(read);
    }
    await page.close();

    const { stdout } = await runFile("curl", ["-s", "-i", "-X", "POST", "-H", "X-Gloss-Extension-Client: gloss",
      "-H", `Origin: chrome-extension://${EXTENSION_ID}`, `${portUrl}/connection`]);
    expect(stdout).not.toContain(SESSION);
    expect(stdout).not.toContain(engineOrigin);

    // The real helper, started by a program that is not a browser and that
    // says it speaks for our extension.
    const said = await new Promise<string>((resolve) => {
      const helper = spawn(path.join(programFolder("gloss.app"), "gloss-browser-link"), [`chrome-extension://${EXTENSION_ID}/`], {
        env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "ignore"],
      });
      let output = "";
      helper.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("latin1"); });
      helper.once("exit", (code) => resolve(`${output}exit ${code}`));
      const question = Buffer.from(JSON.stringify({ type: "engine" }));
      const length = Buffer.alloc(4);
      length.writeUInt32LE(question.length);
      helper.stdin.on("error", () => undefined).write(Buffer.concat([length, question]));
    });
    expect(said).toBe("exit 1");
  });

  test("an extension from before the link hears from the port that it must be updated", async () => {
    const connection = await ask(ours, `${portUrl}/connection`, { method: "POST", headers: { "X-Gloss-Extension-Client": "gloss" } });
    expect(connection.status).toBe(200);
    const answer = JSON.parse(connection.text) as { origin: string; sessionToken: string };
    expect(answer.sessionToken).toBe("update-the-gloss-extension");
    const meta = await ask(ours, `${portUrl}/api/meta`, {});
    expect(JSON.parse(meta.text)).toMatchObject({ api: 1_000_000 });
    expect((await ask(ours, `${portUrl}/api/proofread`, { method: "POST", body: "{}" })).status).toBe(426);
  });

  test("the extension follows the browser switch, and the app that quits and comes back", async () => {
    test.setTimeout(90_000);
    const setSwitch = (on: boolean) => ours.evaluate((value) => (globalThis as unknown as {
      chrome: { storage: { local: { set(items: unknown): Promise<void> } } };
    }).chrome.storage.local.set({ checksEnabled: value }), on);
    await setSwitch(false);
    await expect.poll(appStaysOut).toBe(false);
    await setSwitch(true);
    await expect.poll(appStaysOut).toBe(true);

    await quitApp();
    await expect.poll(popupText, { timeout: 15_000 }).toBe("Not connected. Open gloss for Mac.");
    // A popup that stays open notices the app by itself.
    const popup = await context!.newPage();
    await popup.goto(`chrome-extension://${EXTENSION_ID}/popup.html`);
    await expect(popup.locator("#account")).toHaveText("Not connected. Open gloss for Mac.");
    await startApp();
    await expect(popup.locator("#account")).toHaveText("Connected to gloss for Mac", { timeout: 20_000 });
    await popup.close();
    await expect.poll(appStaysOut, { timeout: 20_000 }).toBe(true);
    expect(await popupText()).toBe("Connected to gloss for Mac");
  });

  test("a moved app corrects its address and the extension finds it again", async () => {
    test.setTimeout(90_000);
    await quitApp();
    await rename(path.join(folder, "gloss.app"), path.join(folder, "moved.app"));
    await startApp("moved.app");
    expect((JSON.parse(await readFile(manifestFile, "utf8")) as { path: string }).path)
      .toBe(path.join(programFolder("moved.app"), "gloss-browser-link"));
    await expect.poll(appStaysOut, { timeout: 45_000 }).toBe(true);
    expect(await popupText()).toBe("Connected to gloss for Mac");
  });

  test("a deleted app leaves no program behind", async () => {
    test.setTimeout(60_000);
    const helpers = async () => (await runFile("ps", ["-axo", "command="])).stdout.split("\n").filter((line) => line.includes(`${folder}/`) && line.includes("gloss-browser-link"));
    expect(await helpers()).toHaveLength(1);
    await quitApp();
    await rm(path.join(folder, "moved.app"), { recursive: true });
    await expect.poll(helpers).toEqual([]);
  });
});
