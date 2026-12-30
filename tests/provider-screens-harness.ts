// The settings window in headless Chromium with the real settings routes
// behind it: keys, choices and lists go through the server's own handlers and a
// temporary database. Only the providers' answers are made up. Used by the
// tests of the Models and Providers screens and by their pictures.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { createByokSession } from "@/server/auth/byok";
import {
  handleAddKey, handleGetProviderSettingsModels, handleGetSettings, handleRemoveKey, handleSaveChoice, handleSaveProviderOptions,
  type HandlerOptions,
} from "@/server/models/screen-handlers";
import type { AiModelView, AiSettingsView, AiTask } from "@/shared/ai-settings";
import { BUILTIN_PROVIDER } from "@/shared/ai-settings";
import { macEngine, type MacEngine, type MacSetup } from "./mac-models-fixture";
import { createTempDb } from "./server/helpers/db";

const ROOT = process.cwd();
const TYPES: Record<string, string> = { js: "text/javascript", css: "text/css", svg: "image/svg+xml", html: "text/html" };

/** How many models a provider's own list holds, for text and for dictation. */
const LISTS: Record<string, [number, number]> = {
  openrouter: [318, 45], groq: [3, 2], meta: [7, 1], vercel: [331, 34], openai: [24, 1], "gemini-compatible": [16, 1],
  mistral: [21, 2], cerebras: [1, 0], deepseek: [2, 0], soniox: [0, 2], elevenlabs: [0, 2],
};

export interface Setup {
  /** Provider ids whose key is added before the window opens. */
  keys?: string[];
  choose?: Partial<Record<AiTask, { primary: string; backup?: string }>>;
  /** The list of these providers never arrives, or fails. */
  hold?: string[];
  fail?: string[];
  /** A provider name the app reports a refused key for. */
  refused?: string;
  /** What a key test answers, by provider. */
  tests?: Record<string, string>;
  ownName?: string;
  /** The models on this Mac. Without it the app has none, as on an Intel Mac. */
  mac?: MacSetup;
  firstLaunch?: boolean;
  width?: number;
  height?: number;
  dark?: boolean;
  scale?: number;
  reducedMotion?: boolean;
}

export interface Screen {
  page: Page;
  view(): AiSettingsView;
  mac: MacEngine;
  close(): Promise<void>;
}

const choiceOf = (key: string) => ({ provider: key.slice(0, key.indexOf("|")), model: key.slice(key.indexOf("|") + 1) });

export async function startScreens() {
  const env = { GLOSSY_MODEL_MOCK: "true", GLOSS_LOCAL_MODEL_ADDRESSES: "http://127.0.0.1:11434/v1" };
  const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const script = (name: string) => buildSync({ entryPoints: [join(ROOT, `desktop/src/${name}.ts`)], bundle: true, format: "iife",
    write: false, logLevel: "silent" }).outputFiles[0]!.text;
  const built: Record<string, string> = {
    "/": readFileSync(join(ROOT, "desktop/settings.html"), "utf8").replaceAll('type="module"', "defer").replace(/\s*<script [^>]*checker\.ts"><\/script>/, ""),
    "/src/settings.ts": script("settings"), "/src/ai-settings.ts": script("ai-settings"),
  };
  const server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0]!;
    try {
      const body = built[path] ?? (/^\/src\/[\w-]+\.css$/.test(path) ? readFileSync(join(ROOT, "desktop", path))
        : /^\/(?:provider-logos|brand)\/[\w./-]+\.svg$/.test(path) && !path.includes("..") ? readFileSync(join(ROOT, "desktop/public", path)) : null);
      if (body === null) { response.writeHead(404).end(); return; }
      const type = path === "/" ? "html" : path.endsWith(".ts") ? "js" : path.split(".").at(-1)!;
      response.writeHead(200, { "content-type": TYPES[type]! }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const browser = await chromium.launch({ headless: true });

  async function open(setup: Setup = {}): Promise<Screen> {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const options: HandlerOptions = {
      db: temp.db, secret: randomBytes(32), resolver: async () => ["93.184.216.34"],
      fetcher: async () => new Response(JSON.stringify({ data: [{ id: "house-large" }, { id: "house-small" }, { id: "house-tiny" }] }), { status: 200 }),
    };
    const put = (body: unknown) => new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
    const keyOf = (provider: string) => provider === "openrouter" ? `sk-or-v1-${"r".repeat(16)}` : `example-${"z".repeat(14)}`;
    for (const provider of setup.keys ?? []) {
      const own = provider === "custom" ? { name: setup.ownName ?? "Mine", address: "https://llm.example.com/v1" }
        : provider === "local" ? { address: "http://127.0.0.1:11434/v1" } : {};
      const result = await (await handleAddKey(put({ key: provider === "local" ? "" : keyOf(provider), ...own }), learner, provider, options)).json() as { ok: boolean; message?: string };
      if (!result.ok) throw new Error(`${provider}: ${result.message}`);
    }
    const mac = macEngine(setup.mac ?? { supported: false });
    // The routes know a model on this Mac only inside the Mac app, so its choice
    // is put over their answer here. Its rules have their own server tests.
    const withMac = (next: AiSettingsView): AiSettingsView => {
      const model = mac.selected();
      if (!model) return next;
      const { writing } = next.tasks;
      return { ...next, tasks: { ...next.tasks, writing: { ...writing!, selected: { provider: BUILTIN_PROVIDER, model },
        fallbackModels: writing!.models.map((item) => ({ ...item, sameModel: false })) } } };
    };
    const settings = async () => withMac(await handleGetSettings(learner, options).json() as AiSettingsView);
    for (const [task, choice] of Object.entries(setup.choose ?? {})) {
      const saved = await handleSaveChoice(put({ task, primary: choiceOf(choice.primary), backup: choice.backup ? choiceOf(choice.backup) : null }), learner, options);
      if (!saved.ok) throw new Error(`could not choose ${choice.primary}`);
    }
    let latest = await settings();

    const listOf = async (provider: string, task: AiTask): Promise<{ status: string; models: AiModelView[]; nextOffset: null }> => {
      if (setup.hold?.includes(provider)) await new Promise(() => {});
      if (setup.fail?.includes(provider)) return { status: "failed", models: [], nextOffset: null };
      if (provider === "custom" || provider === "local") {
        return await (await handleGetProviderSettingsModels(learner, provider, task, options)).json() as never;
      }
      const entry = latest.providers.find((item) => item.id === provider)!;
      const known = latest.tasks[task]!.models.filter((model) => model.provider === provider);
      const wanted = LISTS[provider]?.[task === "dictation" ? 1 : 0] ?? 0;
      const names = ["Aster", "Birch", "Cedar", "Dahlia", "Elm", "Fern"];
      const extra = Array.from({ length: Math.max(0, wanted - known.length) }, (_, index): AiModelView => {
        const name = index === 3 ? "Fern 480B A35B Instruct (high-throughput reasoning preview edition)"
          : `${names[index % names.length]} ${1 + Math.floor(index / names.length)}`;
        return { provider, providerName: entry.name, model: `example/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name,
          recommended: false, phrase: "", tooltip: "", mode: null, preview: false, checked: false };
      });
      return { status: "loaded", models: extra, nextOffset: null };
    };

    const native = async (command: string, args: Record<string, unknown> | null): Promise<unknown> => {
      if (command === "choose_model_folder") {
        if (!mac.panel) return null;
        mac.panel();
        return JSON.stringify({ storage: mac.view.storage });
      }
      if (command !== "ai_settings_request") return null;
      const { method, path } = args as { method: string; path: string };
      const body: unknown = args!.body ? JSON.parse(args!.body as string) : null;
      const list = /^\/api\/ai-settings\/models\/([^/]+)\/([^/]+)\//.exec(path);
      const key = /^\/api\/ai-settings\/keys\/([^/]+)(\/test)?$/.exec(path);
      const provided = /^\/api\/ai-settings\/provider-options\/([^/]+)$/.exec(path);
      let answer: unknown = {};
      if (path === "/api/ai-settings") answer = latest = await settings();
      else if (list) answer = await listOf(decodeURIComponent(list[1]!), list[2] as AiTask);
      else if (path === "/api/desktop/builtin-models") {
        if (method === "GET") answer = mac.view;
        else mac.act(body as Parameters<MacEngine["act"]>[0]);
      } else if (path === "/api/ai-settings/choice" && (body as { primary: { provider: string } }).primary.provider === BUILTIN_PROVIDER) {
        const { backup } = body as { backup: { provider: string; model: string } | null };
        latest = withMac(latest);
        latest = { ...latest, tasks: { ...latest.tasks, writing: { ...latest.tasks.writing!, backup } } };
        answer = latest;
      } else if (path === "/api/ai-settings/choice") {
        if ((body as { task: AiTask }).task === "writing") for (const model of mac.view.models) model.selected = false;
        answer = latest = await (await handleSaveChoice(put(body), learner, options)).json() as AiSettingsView;
      } else if (path === "/api/ai-settings/check") answer = { ok: true };
      else if (key?.[2]) answer = setup.tests?.[key[1]!] ? { ok: false, message: setup.tests[key[1]!] } : { ok: true };
      else if (key && method === "PUT") answer = await (await handleAddKey(put(body), learner, key[1]!, options)).json();
      else if (key) answer = latest = await (handleRemoveKey(learner, key[1]!, options)).json() as AiSettingsView;
      else if (provided) answer = latest = await (await handleSaveProviderOptions(put(body), learner, provided[1]!, options)).json() as AiSettingsView;
      else if (path.endsWith("/dictation-editing")) answer = { enabled: true, model: null, level: "clean", keepHistory: true, modes: ["clean", "grammar", "rephrase", "custom"]
        .map((id) => ({ id, text: "Example", changed: false, defaultText: id === "custom" ? null : "Example" })) };
      else if (path.endsWith("/check-languages")) answer = { languages: ["en"] };
      else if (path.endsWith("/private-text")) answer = { keepSecrets: true };
      else if (path.endsWith("/dictionary")) answer = { id: "mac", words: [] };
      return JSON.stringify(answer);
    };

    const context: BrowserContext = await browser.newContext({
      viewport: { width: setup.width ?? 860, height: setup.height ?? 680 }, deviceScaleFactor: setup.scale ?? 1,
      colorScheme: setup.dark ? "dark" : "light", reducedMotion: setup.reducedMotion ? "reduce" : "no-preference",
    });
    await context.route("**/*", (route) => route.request().url().startsWith(origin) ? route.continue() : route.abort());
    await context.exposeFunction("__native", native);
    const overview = {
      os: "macos", version: "0.1.0-alpha.1", build: "12", engineVersion: "0.1.0-alpha.1", engineProblem: null, accessibility: "granted",
      accessSection: "Accessibility", microphone: "granted", inputMonitoring: "on", extensionLink: "connected", shortcutError: null, newVersion: null,
      versionChecked: true, problem: setup.refused ? { kind: "key_rejected", provider: setup.refused, target: null } : null, currentProgram: "Notes", availablePrograms: [],
      settings: { serverUrl: "http://127.0.0.1:61274", checkShortcut: "Control+Alt+G", dictationShortcut: "RightCommand", dictationMaxDurationMinutes: 15,
        checkAsYouType: true, checkForUpdates: true, appearance: "system", disabledPrograms: [] },
      account: { signedIn: true, displayName: "Example", accessMode: "byok", aiEnabled: true, checks: null, dictationSeconds: null, notice: null,
        remembered: true, shortcutPressed: false },
    };
    await context.addInitScript({ content: `
      if (!${Boolean(setup.firstLaunch)}) localStorage.setItem("gloss.keys-step-seen", "1");
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        if (command === "take_pending_settings_page") return null;
        if (command === "login_item_state") return "off";
        if (command === "open_key_page") return true;
        if (command === "ai_settings_request" || command === "choose_model_folder") {
          // The app itself rejects with the sentence, not with an Error.
          const answer = await window.__native(command, args).catch((error) => { throw error.message; });
          if (args && args.path === "/api/desktop/builtin-models") window.__asked = (window.__asked ?? 0) + 1;
          return answer;
        }
        return ${JSON.stringify(overview)};
      } }, event: { listen: async () => () => {} } };` });
    const page = await context.newPage();
    await page.goto(origin);
    return { page, mac, view: () => latest, async close() { await context.close(); temp.cleanup(); } };
  }

  return {
    open,
    async stop() {
      for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      await browser.close();
      await new Promise<void>((done) => { server.close(() => done()); });
    },
  };
}
