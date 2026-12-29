// After shots and geometry checks for the new settings screens.
// Run: npx tsx tests/desktop-settings-shots.ts --out=<dir> [--prefix=S-after-] [--only=<state,...>] [--scheme=dark] [--width=920|390] [--scrollbars] [--webkit]
// --webkit is the engine of the Mac window; with --scrollbars it draws scroll
// bars that take room, which is where a list can scroll sideways.
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createRequire } from "node:module";
import { PROVIDER_CATALOG, providerKinds } from "../src/server/models/catalog";
import { speechLanguageNote } from "../src/server/models/speech-languages";
import { MODEL_CATALOG } from "../src/server/models/catalog";
import { ownServerRetention } from "../src/shared/ai-settings";
import { resolveDictationMode } from "../src/server/dictation/cleanup-guard";
const require = createRequire(import.meta.url);
const REPO = process.cwd();

interface Args { out: string; prefix: string; only: Set<string> | null; scheme: "light" | "dark"; width: number | null; scrollbars: boolean; webkit: boolean }
function parseArgs(): Args {
  const out = { out: "", prefix: "S-after-", only: null as Set<string> | null, scheme: "light" as "light" | "dark", width: null as number | null, scrollbars: false, webkit: false };
  for (const a of process.argv.slice(2)) {
    if (a.startsWith("--out=")) out.out = a.slice(6);
    else if (a.startsWith("--prefix=")) out.prefix = a.slice(9);
    else if (a === "--scheme=dark") out.scheme = "dark";
    else if (a === "--scrollbars") out.scrollbars = true;
    else if (a === "--webkit") out.webkit = true;
    else if (a.startsWith("--width=")) out.width = Number(a.slice(8));
    else if (a.startsWith("--only=")) out.only = new Set(a.slice(7).split(",").filter(Boolean));
  }
  if (!out.out) throw new Error("missing --out=<dir>");
  return out as Args;
}

// Vendor lists follow the approved mockup; every name starts with "Vendor: ".
const OR_VENDORS: Record<string, string[]> = {
  Aleph: ["Aleph Mini 5.5", "Aleph Pro 5.5", "Aleph Max 5.5"],
  Cohere: ["Command A", "Command R+ 08-2026"],
  DeepSeek: ["DeepSeek Flash", "DeepSeek V4", "DeepSeek V4 Pro", "DeepSeek R2"],
  Google: ["Gemini 3.8 Flash", "Gemini 3.8 Flash Lite", "Gemini 4 Hydrogen", "Gemma 4 27B", "Gemma 4 9B"],
  Meta: ["Muse Ember 1.1", "Muse Ember 1.0", "Llama 5 70B"],
  Microsoft: ["MAI-1", "Phi-5 Mini"],
  Mistral: ["Mistral Large 3", "Mistral Medium 3.2", "Mistral Small 4", "Codestral 3"],
  Moonshot: ["Kimi K3", "Kimi K3 Thinking"],
  NVIDIA: ["Nemotron 5 70B", "Nemotron 5 Nano"],
  OpenAI: ["GPT-5.4", "GPT-5.4 Mini", "GPT-5.2 Coder", "GPT-OSS 120B", "GPT-OSS 20B"],
  Qwen: ["Qwen3 Max", "Qwen3 235B A22B", "Qwen3 Coder Next 480B A35B Instruct (high-throughput reasoning preview edition)", "Qwen3 32B", "Qwen3 8B"],
  SpaceXSI: ["Grok 4.5", "Grok 4.7", "Grok 4.7 (batch)", "Grok 4.7 Fast"],
  StepFun: ["Step 3.7 Flash", "Step 5"],
  Tencent: ["Hy-MT2-1.8B", "Hy-MT2-7B", "Hy-MT2-30B-A3B", "Hy3", "Hy4"],
  "Z.ai": ["GLM-5", "GLM-5 Air"],
};
const FILL = ["AI21", "Alibaba", "Allen AI", "Amazon", "Arcee", "Baidu", "ByteDance", "Databricks", "Inflection", "Liquid", "MiniMax", "Nous", "Perplexity", "Reka", "Snowflake", "Upstage", "Xiaomi"];
const FILLM = ["Mini", "Base", "Chat", "Instruct", "Pro", "Lite", "Turbo", "Reasoner"];

// What the windows of the providers say, from the catalog itself.
const POLICY = Object.fromEntries(PROVIDER_CATALOG.map(({ id, screen }) =>
  [id, { data: screen.data, options: screen.options, tooltip: screen.tooltip, keyPage: screen.keyPage }]));

const KINDS = Object.fromEntries(PROVIDER_CATALOG.map(({ id }) => [id, providerKinds(id)]));

// The notes of the speech models once Russian is added to "Languages to check".
const LANGUAGE_NOTES = Object.fromEntries(MODEL_CATALOG.flatMap((item) => {
  const note = speechLanguageNote(item.languages, ["en", "ru"]);
  return note ? [[`${item.provider}|${item.model}`, note]] : [];
}));

// The fixture script is injected into the page; it builds the same data.
const FIXTURE_SCRIPT = `
const OR_VENDORS = ${JSON.stringify(OR_VENDORS)};
const FILL = ${JSON.stringify(FILL)};
const FILLM = ${JSON.stringify(FILLM)};
const POLICY = ${JSON.stringify(POLICY)};
const KINDS = ${JSON.stringify(KINDS)};
const LANGUAGE_NOTES = ${JSON.stringify(LANGUAGE_NOTES)};
const OWN_SERVER = ${JSON.stringify(ownServerRetention(""))};
const DICTATION_DEFAULTS = ${JSON.stringify(Object.fromEntries((["clean", "grammar", "rephrase"] as const).map((id) => [id, resolveDictationMode(id).defaultText])))};
function buildFixtures(fix) {
  const mk = (provider, providerName, model, name, o) => Object.assign(
    { provider, providerName, model, name, recommended: false, phrase: "", tooltip: "", preview: false, mode: null }, o || {});
  const providers = fix.noKeys ? [
    { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "Fast", tooltip: "t", keyAdded: false, more: false },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: true, serves: "Text \u00b7 Dictation", phrase: "Many", tooltip: "t", keyAdded: false, more: false },
  ] : fix.needsProvider ? [
    { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "Fast and cheap", tooltip: "t", keyAdded: true, more: false },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: true, serves: "Text \u00b7 Dictation", phrase: "One key for text and dictation", tooltip: "t", keyAdded: false, more: false },
  ] : [
    { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "Fast and cheap", tooltip: "Example", keyAdded: true, more: false },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: true, serves: "Text \u00b7 Dictation", phrase: "One key for text and dictation", tooltip: "Example", keyAdded: true, more: false },
    { id: "vercel", name: "Vercel AI Gateway", group: "Text", recommended: false, serves: "Text \u00b7 Dictation", phrase: "Fast", tooltip: "Example", keyAdded: true, more: false },
    { id: "soniox", name: "Soniox", group: "Dictation", recommended: true, serves: "Dictation", phrase: "Live", tooltip: "Example", keyAdded: true, more: false },
    { id: "elevenlabs", name: "ElevenLabs", group: "Dictation", recommended: false, serves: "Dictation", phrase: "Live", tooltip: "Example", keyAdded: false, more: false },
    { id: "meta", name: "Meta", group: "Text", recommended: false, serves: "Text \u00b7 Dictation", phrase: "Muse models", tooltip: "Example", keyAdded: false, more: true },
  ];
  for (const item of providers) item.kinds = KINDS[item.id];
  if (fix.policy) {
    for (const item of providers) {
      const { options, ...facts } = POLICY[item.id];
      Object.assign(item, facts, { keyAdded: !(fix.policy === "add" && ["groq", "openrouter"].includes(item.id)) });
      if (options) item.options = options.map((option) => ({ ...option, on: Boolean(fix.zeroRetention) }));
    }
    const own = { group: "Text", recommended: false, serves: "Text", phrase: "", tooltip: "Example", keyAdded: false, more: false, keyPage: "" };
    providers.push({ ...own, id: "custom", name: "Custom", data: { text: OWN_SERVER, page: "" } });
    providers.push({ ...own, id: "local", name: "Local model", data: { text: OWN_SERVER, page: "" },
      addresses: [{ name: "Ollama", address: "http://127.0.0.1:11434/v1" }, { name: "LM Studio", address: "http://127.0.0.1:1234/v1" }] });
  }
  const overview = {
    os: "macos", version: "0.1.0-alpha.1", build: "12",
    engineVersion: fix.newerData ? null : "0.1.0-alpha.1", engineProblem: fix.newerData || null,
    accessibility: fix.accessibility || "granted",
    accessSection: "System & App Protection Override",
    microphone: fix.microphone || "granted",
    inputMonitoring: "on", extensionLink: fix.extensionLink || "connected", shortcutError: fix.shortcutError || null,
    newVersion: fix.newVersion || null, versionChecked: true,
    problem: fix.refusedKey ? { kind: "key_rejected", provider: fix.refusedKey, target: null } : null, currentProgram: "Notes",
    availablePrograms: fix.typedApps ? [] : ["Calendar", "Figma", "Mail", "Notes", "Slack", "Terminal", "TextEdit"].concat(fix.manyApps ? Array.from({ length: 14 }, (_, i) => "Zebra Studio " + (i + 1)) : []),
    settings: { serverUrl: "http://127.0.0.1:61274", checkShortcut: "Control+Alt+G", dictationShortcut: fix.dictationShortcut || "RightControl",
      dictationMaxDurationMinutes: 15, checkAsYouType: true, checkForUpdates: !fix.updatesOff, appearance: fix.appearance || "system", disabledPrograms: fix.blocked || ["1Password", "Terminal"] },
    account: { signedIn: true, displayName: "Example", accessMode: "byok", aiEnabled: true,
      checks: null, dictationSeconds: null, notice: fix.newerData || fix.notice || null, remembered: true, shortcutPressed: false },
  };
  const short = fix.noKeys ? [] : fix.needsProvider ? [
    mk("groq", "Groq", "openai/gpt-oss-120b", "GPT-OSS 120B", { recommended: true, phrase: "Fast and cheap", checked: true }),
  ] : [
    mk("groq", "Groq", "openai/gpt-oss-120b", "GPT-OSS 120B", { recommended: true, phrase: "Fast and cheap", checked: true }),
    mk("groq", "Groq", "openai/gpt-oss-20b", "GPT-OSS 20B", { checked: true }),
    mk("groq", "Groq", "qwen/qwen3.8-27b", "Qwen 3.8 27B", { preview: true, checked: true }),
  ];
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
  const orVendorId = (v, m) => "openrouter:" + v.toLowerCase().replace(/[^a-z0-9]/g, "") + "/" + slug(m);
  const vercel = [
    ["google/gemini-3.8-flash", "Gemini 3.8 Flash"], ["google/gemini-3.8-flash-lite", "Gemini 3.8 Flash Lite"],
    ["openai/gpt-5.4", "GPT-5.4"], ["openai/gpt-5.4-mini", "GPT-5.4 Mini"],
    ["openai/gpt-5.2-coder-max-preview-reasoning", "GPT-5.2 Coder Max Preview Reasoning"],
    ["openai/gpt-oss-120b", "GPT-OSS 120B"], ["aleph/aleph-pro-5.5", "Aleph Pro 5.5"],
  ].map(([id, n]) => mk("vercel", "Vercel AI Gateway", id, n, { checked: false }));
  const or = [];
  for (const [v, list] of Object.entries(OR_VENDORS)) for (const m of list) or.push(mk("openrouter", "OpenRouter", orVendorId(v, m), v + ": " + m, { checked: false }));
  let n = 0;
  while (or.length < 300) {
    const v = FILL[n % FILL.length], m = FILLM[Math.floor(n / FILL.length) % FILLM.length], sz = [3, 7, 13, 34, 70][(n * 7) % 5];
    n += 1;
    or.push(mk("openrouter", "OpenRouter", "openrouter:" + v.toLowerCase().replace(/[^a-z0-9]/g, "") + "/" + m.toLowerCase() + "-" + sz + "b-" + n, v + ": " + v.split(" ")[0] + " " + m + " " + sz + "B", { checked: false }));
  }
  if (fix.chosenFailed) (fix.noPrivateService ? or[0] : vercel.find((m) => m.model === "openai/gpt-5.4")).checkResult = { ok: false, message: fix.noPrivateService
    ? "OpenRouter has no service with zero data retention for this model. You can turn that off in Providers."
    : "The provider did not answer the check right now" };
  if (fix.fallbackFailed) vercel.find((m) => m.model === "google/gemini-3.8-flash").checkResult = { ok: false, message: "This key cannot access the model" };
  // One model in all: the Fallback has nothing else to offer.
  const all = fix.needsProvider ? [...short] : [...short, ...vercel, ...or];
  const dict = fix.noKeys ? [] : [
    mk("soniox", "Soniox", "stt-rt-v6", "Soniox Real-time", { recommended: true, phrase: "Live", mode: "Live" }),
    mk("soniox", "Soniox", "stt-async-v6", "Soniox Async", { mode: "After you stop" }),
    mk("groq", "Groq", "whisper-large-v3-turbo", "Whisper Large v3 Turbo", { mode: "After you stop" }),
    mk("groq", "Groq", "whisper-large-v3", "Whisper Large v3", { mode: "After you stop" }),
  ];
  if (fix.speechLanguages) {
    dict.push(mk("openrouter", "OpenRouter", "meta/muse-voice-transcribe-1.0", "Muse Voice Transcribe", { recommendedPlace: 1, mode: "After you stop" }),
      mk("meta", "Meta", "muse-voice-transcribe-1.0", "Muse Voice Transcribe", { recommendedPlace: 1, mode: "Live" }));
    for (const item of dict) {
      const note = LANGUAGE_NOTES[item.provider + "|" + item.model];
      if (note) item.languageNote = note;
    }
    providers.find((item) => item.id === "meta").keyAdded = true;
  }
  const speech = fix.speechLanguages ? { provider: "meta", model: "muse-voice-transcribe-1.0" } : { provider: "soniox", model: "stt-rt-v6" };
  const sel = fix.noKeys ? null : fix.needsProvider ? { provider: "groq", model: "openai/gpt-oss-120b" } : { provider: "groq", model: "openai/gpt-oss-120b" };
  const task = (models, all2, s) => ({
    models, allModels: all2,
    fallbackModels: all2.filter((m) => !s || (m.provider + "|" + m.model) !== (s.provider + "|" + s.model)).map((m) => ({ ...m, sameModel: false })),
    selected: s && fix.chosenFailed && !fix.noPrivateService ? { provider: "vercel", model: "openai/gpt-5.4" } : s, backup: fix.fallbackSet ? { provider: "vercel", model: "google/gemini-3.8-flash" } : null,
  });
  const chosen = fix.noPrivateService ? { provider: "openrouter", model: or[0].model } : fix.preset ? { provider: "openrouter", model: "@preset/my-writing" } : sel;
  return { overview, providers,
    tasks: { writing: task(short, all, chosen), practice: task(short, all, sel), answers: task(short, all, sel), dictation: Object.assign(task(dict, dict, fix.noKeys ? null : speech),
      fix.speechLanguages ? { backup: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" } } : {}) } };
}
`;

async function main(): Promise<void> {
  const args = parseArgs();
  await fs.mkdir(args.out, { recursive: true });
  const { build } = require(path.join(REPO, "node_modules/esbuild"));
  const playwright = require(path.join(REPO, "node_modules/playwright"));
  const engine = args.webkit ? playwright.webkit : playwright.chromium;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "gloss-settings-shots-"));
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "gloss-settings-shots-profile-"));
  let context: import("playwright").BrowserContext | undefined;
  let server: http.Server | undefined;
  try {
    for (const name of ["settings", "ai-settings"]) {
      await build({
        entryPoints: [path.join(REPO, "desktop/src/" + name + ".ts")],
        bundle: true, format: "iife", platform: "browser",
        outfile: path.join(temp, name + ".js"), logLevel: "error",
      });
    }
    let html = await fs.readFile(path.join(REPO, "desktop/settings.html"), "utf8");
    html = html
      .replaceAll(/<link rel="stylesheet" href="\/src\/([^"]+)" \/>/g, '<link rel="stylesheet" href="/$1" />')
      .replaceAll('type="module" src="/src/', 'defer src="/')
      .replaceAll('.ts"></script>', '.js"></script>');
    await fs.writeFile(path.join(temp, "index.html"), html);
    for (const css of ["suggestion-ui.css", "styles.css", "general.css"]) {
      try { await fs.copyFile(path.join(REPO, "desktop/src/" + css), path.join(temp, css)); } catch { /* optional */ }
    }
    server = http.createServer(async (req, res) => {
      try {
        const u = (req.url ?? "/").split("?")[0];
        let file = u === "/" ? "index.html" : u.slice(1);
        if (file.startsWith("provider-logos/") || file.startsWith("brand/")) file = path.join(REPO, "desktop/public", file);
        else file = path.join(temp, file);
        const data = await fs.readFile(file);
        res.setHeader("Content-Type",
          file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css"
            : file.endsWith(".svg") ? "image/svg+xml" : "text/html");
        res.end(data);
      } catch { res.writeHead(404); res.end(); }
    });
    let port = 0;
    for (let i = 0; i < 20; i += 1) {
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const p = (server!.address() as import("node:net").AddressInfo).port;
      if (p > 3600) { port = p; break; }
      await new Promise<void>((r) => server!.close(() => r()));
      if (i === 19) throw new Error("no port above 3600 after 20 tries");
    }
    const base = "http://127.0.0.1:" + port + "/";
    context = await engine.launchPersistentContext(profile, {
      headless: true, colorScheme: args.scheme, ignoreDefaultArgs: args.scrollbars && !args.webkit ? ["--hide-scrollbars"] : [], viewport: { width: 920, height: 680 }, deviceScaleFactor: 1,
    });
    await context!.route("**/*", (route) =>
      route.request().url().startsWith(base) ? route.continue() : route.abort());
    // Plain string: tsx compiles closures with a __name helper that does not
    // survive serialization into the page, so the checks ship as source.
    await context!.addInitScript({ content: `
      window.__shotChecks = (state) => {
        const out = {};
        const rectOf = (el) => el ? el.getBoundingClientRect() : null;
        out.noHOverflow = document.documentElement.scrollWidth <= window.innerWidth;
        const names = Array.from(document.querySelectorAll(".mname-text")).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        out.namesUncut = names.every((el) => el.scrollWidth <= el.clientWidth + 1);
        out.namesChecked = names.length;
        const pickerStates = new Set(["picker-open", "picker-scrolled", "picker-search", "picker-search-empty",
          "picker-long-name", "picker-loading", "picker-failed", "picker-preset-row", "picker-preset-field",
          "picker-preset-error", "picker-dictation", "models-chosen-failed", "fallback-open"]);
        if (pickerStates.has(state)) {
          const card = rectOf(document.querySelector("#ai-model-card"));
          const main = rectOf(document.querySelector("#ai-model-picker"));
          const fb = rectOf(document.querySelector("#ai-fallback-picker"));
          const shown = main || fb;
          if (card && shown) {
            out.pickerWidth = Math.abs(shown.width - card.width) <= 1 ? Math.round(shown.width) : "fail:" + shown.width + "/" + card.width;
            out.pickerLeft = Math.abs(shown.left - card.left) <= 1 ? Math.round(shown.left) : "fail:" + shown.left + "/" + card.left;
          }
          if (main && fb) out.sameWidth = Math.abs(main.width - fb.width) <= 1 ? Math.round(main.width) : "fail";
          const head = rectOf(document.querySelector(".models-head"));
          if (head && shown) out.pickerBelowHead = shown.top >= head.bottom - 1 ? Math.round(shown.top - head.bottom) : "fail:" + shown.top + "/" + head.bottom;
          const tab = document.querySelector(".htab.on");
          if (tab) {
            const r = tab.getBoundingClientRect();
            const inVp = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
            const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            out.tabVisible = inVp && (el === tab || (el && tab.contains(el))) ? true : "fail";
          }
          if (shown) out.pickerInViewport = shown.bottom <= window.innerHeight + 1 ? true : "fail:" + Math.round(shown.bottom - window.innerHeight);
          if (state === "fallback-open") {
            const trig = document.querySelector("#ai-fallback");
            const r = rectOf(trig);
            if (!trig || !r) { out.fallbackTriggerVisible = "fail:-1"; }
            else {
              const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
              const inVp = r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1;
              const el = document.elementFromPoint(cx, cy);
              const hit = el === trig || (el && trig.contains(el));
              out.fallbackTriggerVisible = inVp && hit ? true : "fail:" + Math.round(cx) + "/" + Math.round(cy);
            }
          }
        }
        // Visible at capture time: inside the window, inside its scrolling
        // list when it has one, and not covered by anything else.
        const seen = (el, box) => {
          if (!el) return "fail:-1";
          const r = el.getBoundingClientRect();
          const b = box ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
          const inside = r.height > 0 && r.top >= Math.max(0, b.top) - 1 && r.bottom <= Math.min(window.innerHeight, b.bottom) + 1
            && r.left >= 0 && r.right <= window.innerWidth + 1;
          const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 24), r.top + r.height / 2);
          return inside && hit && (hit === el || el.contains(hit)) ? true : "fail:" + Math.round(r.top) + "/" + Math.round(r.bottom);
        };
        if (state === "picker-loading" || state === "picker-failed") {
          const status = document.querySelector('#ai-model-picker .model-provider-status[data-provider="openrouter"]');
          const list = document.querySelector("#ai-model-picker .model-list");
          out.providerStatusVisible = seen(status, list);
          const text = status ? status.textContent || "" : "";
          if (state === "picker-loading") {
            out.providerStatus = status && !status.classList.contains("bad") && /Loading more/.test(text) ? "loading" : "fail:" + text.slice(0, 40);
          } else {
            out.providerStatus = status && status.classList.contains("bad") ? "failed" : "fail:" + text.slice(0, 40);
            out.retryVisible = seen(status && status.querySelector('[data-action="retry-provider"]'), list);
          }
        }
        if (state === "fallback-needs-provider") {
          // Several fallback paragraphs share the class; the one carrying
          // the second-model message is the one with the Add provider button.
          const paragraphs = Array.from(document.querySelectorAll("#ai-fallback-field .fallback-empty"));
          const empty = paragraphs.find((el) => el.querySelector('[data-action="add-provider"]') && /Needs a second model/.test(el.textContent || "")) || null;
          out.needsSecondModel = empty && /Needs a second model/.test(empty.textContent || "") ? true : "fail:" + (empty ? (empty.textContent || "").slice(0, 40) : "-1");
          out.addProviderVisible = seen(empty && empty.querySelector('[data-action="add-provider"]'), null);
          out.fallbackPickerAbsent = document.querySelector("#ai-fallback") ? "fail" : true;
        }
        if (state === "models-chosen-failed" || state === "models-failed-long-name") {
          const row = document.querySelector('.mrow[aria-checked="true"]');
          const line = row && row.querySelector(".st-line");
          out.saidInItsRow = line && /Did not answer/.test(line.textContent || "") ? true : "fail";
          out.saidOnce = document.querySelectorAll("#ai-root .st-line").length === 1 ? true : "fail";
          out.lineVisible = seen(line, null);
          const h = line ? line.getBoundingClientRect().height : -1;
          out.lineOneLine = h > 0 && h <= 28 ? Math.round(h) : "fail:" + Math.round(h);
          out.retryVisible = seen(line && line.querySelector(".st-action"), null);
        }
        if (/^general/.test(state)) {
          const vis = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          if (state === "general-microphone-off" || state.startsWith("general-both-off")) {
            out.microphone = vis("#microphone-problem") && !vis("#microphone-allowed") ? "off" : "fail:off";
            out.allowVisible = seen(document.querySelector("#microphone-problem .st-action"), null);
          } else if (state === "general-microphone-not-asked") {
            out.microphone = vis("#microphone-not-asked") && !vis("#microphone-problem") && !vis("#microphone-allowed") ? "notAsked" : "fail:notAsked";
          } else if (state.startsWith("general-dictation-")) {
            out.microphone = vis("#microphone-row") ? "fail:shown" : "hidden";
          } else {
            out.microphone = vis("#microphone-allowed") && !vis("#microphone-problem") && !vis("#microphone") ? "allowed" : "fail:allowed";
          }
        }
        // No list of models scrolls sideways.
        out.noSideScroll = Array.from(document.querySelectorAll(".model-list, .model-picker, .content"))
          .every((el) => el.scrollWidth <= el.clientWidth + 1) ? true : "fail";
        // A default prompt shows whole when the window allows it.
        if (/^dictation-prompt/.test(state) && window.innerHeight >= 680 && window.innerWidth >= 900) {
          const field = document.querySelector("#dictation-prompt-text");
          out.promptWhole = field.scrollHeight <= field.clientHeight + 1 ? true : "fail:" + field.scrollHeight + "/" + field.clientHeight;
        }
        // An open explanation shows all of its words; a problem never covers
        // the words beside it.
        out.tipsUncut = Array.from(document.querySelectorAll(".q .tb")).every((el) => el.scrollWidth <= el.clientWidth + 1);
        out.linesClear = Array.from(document.querySelectorAll(".st-line")).every((line) => {
          const a = line.getBoundingClientRect();
          const near = line.closest(".pr, .mrow, .setting-row, .fallback-picker");
          return !a.width || !near || Array.from(near.querySelectorAll(".pn b, .mname-text, .setting-title")).every((el) => {
            const b = el.getBoundingClientRect();
            return a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1;
          });
        });
        const dots = Array.from(document.querySelectorAll(".nav")).filter((el) => el.querySelector(".st-dot")).map((el) => el.dataset.nav);
        const wantDots = { "models-chosen-failed": "models", "models-no-private-service": "models", "models-failed-long-name": "models", "models-other-tab-failed": "models",
          "models-fallback-failed": "models", "general-models-failed": "models", "providers-key-refused": "providers",
          "shortcuts-taken": "shortcuts", "shortcuts-taken-both": "shortcuts", "general-microphone-off": "general",
          "general-accessibility-off": "general", "general-both-off": "general", "general-both-off-new": "general",
          "shortcuts-access-off": "general" };
        out.sectionDots = dots.join() === (wantDots[state] || "") ? dots.join() || "none" : "fail:" + dots.join();
        const bottom = document.querySelector("#window-status");
        const bottomShown = Boolean(bottom && bottom.getBoundingClientRect().height > 0);
        out.bottomLine = bottomShown === (state === "general-update" || state === "general-new-version" || state === "general-both-off-new" || state === "general-newer-data") ? (bottomShown ? "shown" : "none") : "fail:" + bottomShown;
        if (state.endsWith("-newer-data")) {
          const text = state.startsWith("general") ? "#window-status" : "#ai-root .error";
          out.saysWhy = /newer version of gloss/.test(document.querySelector(text)?.textContent || "") ? true : "fail";
        } else if (/^(models-|picker-)/.test(state)) {
          const browse = document.querySelector('[data-action="toggle-models"]');
          if (!browse) {
            // The empty card offers "Add provider" instead of a browse row.
            out.browseCount = state === "models-empty" ? "none" : "fail:-1";
          } else {
            const text = browse ? browse.textContent : "";
            const m = /Browse all ([\\d,]+)/.exec(text);
            out.browseCount = m ? m[1] : "fail:" + text.slice(0, 60);
          }
        }
        if (/tip$/.test(state) || state === "models-chosen-failed" || state === "models-failed-long-name") {
          const open = Array.from(document.querySelectorAll(".q")).filter((q) => {
            const tb = q.querySelector(".tb");
            if (!tb) return false;
            const r = tb.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          out.tipOpen = open.length;
          out.tipInViewport = open.every((q) => {
            const r = q.querySelector(".tb").getBoundingClientRect();
            const page = q.closest(".content")?.getBoundingClientRect().left ?? 0;
            return r.top >= 0 && r.left >= page && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1;
          });
        }
        if (state === "general" || state.indexOf("general") === 0) {
          const adv = document.querySelector("#advanced");
          if (state === "general") out.advancedClosed = adv && adv.hasAttribute("open") ? "fail" : true;
          out.noKeysHere = document.querySelectorAll('main[data-page="general"] .keycap').length === 0;
          const order = Array.from(document.querySelectorAll('main[data-page="general"] > .card')).map((el) => el.id || "rest").join();
          const missing = ["general-microphone-off", "general-accessibility-off", "general-both-off", "general-both-off-new"].includes(state);
          out.accessPlace = order === (missing ? "permissions,general-main,rest" : "general-main,permissions,rest") ? order : "fail:" + order;
          // Nothing on the page needs scrolling at the window's own size.
          if (window.innerWidth === 920 && /^general(-both-off|-both-off-new|-new-version)?$/.test(state)) {
            const page = document.querySelector(".content");
            const last = document.querySelector("#advanced summary").getBoundingClientRect();
            out.fitsWindow = last.bottom <= page.getBoundingClientRect().bottom ? true : "fail:" + Math.round(last.bottom - page.getBoundingClientRect().bottom);
          }
          if (state === "general-advanced") {
            const addr = document.querySelector("#server");
            out.addressUncut = addr && addr.scrollWidth <= addr.clientWidth + 1 ? true : "fail:" + (addr ? addr.scrollWidth + "/" + addr.clientWidth : "-1");
            const cards = Array.from(document.querySelectorAll('main[data-page="general"] .card'));
            const first = cards.find((el) => !el.closest("#advanced"));
            const advCard = document.querySelector("#advanced .card");
            const rf = rectOf(first), ra = rectOf(advCard);
            out.advancedAligned = rf && ra && Math.abs(rf.left - ra.left) <= 1 && Math.abs(rf.width - ra.width) <= 1
              ? true : "fail:" + (rf && ra ? Math.round(rf.left) + "/" + Math.round(ra.left) + "/" + Math.round(rf.width) + "/" + Math.round(ra.width) : "-1");
          }
        }
        // The menu lies over the page, inside the window, with its last row in sight.
        if (/^blocklist-(menu|many)/.test(state)) {
          const items = Array.from(document.querySelectorAll(".app-menu-item"));
          out.menuFirst = (items[0].textContent || "") === "NotesLast used" ? true : "fail:" + items[0].textContent;
          out.menuLastVisible = seen(items[items.length - 1], null);
        }
        if (/^(models-|picker-|fallback-|general|usage|shortcuts|dictionary|blocklist)/.test(state) && state !== "models-newer-data") {
          let col = null;
          if (/^(models-|picker-|fallback-)/.test(state)) col = document.querySelector("#ai-model-card");
          else if (/^general/.test(state)) {
            const cards = Array.from(document.querySelectorAll('main[data-page="general"] .card'));
            col = cards.find((el) => !el.closest("#advanced")) || null;
          } else if (/^usage/.test(state)) col = document.querySelector(".usage-card");
          else col = document.querySelector('main:not([hidden]) > ' + (state.startsWith("dictionary") ? ".add-row" : ".card"));
          out.columnWidth = col ? Math.round(col.getBoundingClientRect().width) : "fail:-1";
        }
        return out;
      };
    ` });
    await context!.addInitScript(
      new Function(FIXTURE_SCRIPT + `
      const raw = localStorage.getItem("shot-fix") || "{}";
      const fix = JSON.parse(raw);
      const data = buildFixtures(fix);
      const spentOn = (task, costMicros, requests, unpricedRequests) =>
        ({ task, costMicros, requests, priceUnknown: unpricedRequests > 0, unpricedRequests });
      const spentAt = (provider, providerName, tasks, costMicros, requests, unpricedRequests) =>
        ({ provider, providerName, tasks, costMicros, requests, priceUnknown: unpricedRequests > 0, unpricedRequests });
      const month = (tasks, rows) => ({ month: "2026-12", answeredFromMemory: 238, tasks, rows, operations: [] });
      const oldEngine = month(undefined, [spentAt("groq", "Groq", undefined, 310000, 508, 0), spentAt("vercel", "Vercel AI Gateway", undefined, 1230000, 182, 3)]);
      delete oldEngine.answeredFromMemory;
      const usageMonths = {
        "usage": month([spentOn("dictation", 4000, 152, 97), spentOn("writing", 1380000, 3371, 560), spentOn("practice", 20000, 53, 0)],
          [spentAt("groq", "Groq", ["practice", "writing"], 1130000, 2500, 0), spentAt("openrouter", "OpenRouter", ["writing"], 270000, 924, 560),
            spentAt("unknown", "Unknown provider", ["dictation"], 0, 97, 97), spentAt("vercel", "Vercel AI Gateway", ["dictation"], 4000, 55, 0)]),
        "usage-all-priced": month([spentOn("dictation", 420000, 96, 0), spentOn("writing", 310000, 513, 0), spentOn("practice", 1230000, 182, 0)],
          [spentAt("groq", "Groq", ["writing"], 310000, 513, 0), spentAt("soniox", "Soniox", ["dictation"], 420000, 96, 0),
            spentAt("vercel", "Vercel AI Gateway", ["practice"], 1230000, 182, 0)]),
        "usage-no-price": month([spentOn("dictation", 0, 41, 41), spentOn("writing", 0, 508, 508)],
          [spentAt("meta", "Meta", ["writing"], 0, 508, 508), spentAt("unknown", "Unknown provider", ["dictation"], 0, 41, 41)]),
        "usage-empty": { month: "2026-12", answeredFromMemory: 0, tasks: [], rows: [], operations: [] },
        "usage-one-provider": month([spentOn("writing", 730000, 1204, 0)], [spentAt("groq", "Groq", ["writing"], 730000, 1204, 0)]),
        "usage-own-server": month([spentOn("writing", 270000, 611, 87), spentOn("practice", 0, 12, 0)],
          [spentAt("custom", "Inference server of the translation studio, second floor, behind the printer room", ["writing"], 0, 87, 87),
            spentAt("openrouter", "OpenRouter", ["writing"], 270000, 524, 0), spentAt("local", "Local model", ["practice"], 0, 12, 0)]),
        "usage-large-sums": month([spentOn("dictation", 900, 1, 0), spentOn("writing", 1234000000, 1203371, 0), spentOn("practice", 87650000, 40053, 0)],
          [spentAt("groq", "Groq", ["practice", "writing"], 1321650000, 1243424, 0), spentAt("vercel", "Vercel AI Gateway", ["dictation"], 900, 1, 0)]),
        "usage-old-engine": oldEngine,
      };
      window.__TAURI__ = { core: { invoke: async (command, a) => {
        if (command === "get_overview" || command === "refresh_account") return data.overview;
        if (command === "take_pending_settings_page") return null;
        if (command === "set_dictation_enabled") throw "That shortcut is already used by another app. Choose a different one.";
        if (command === "choose_app") throw "That is not an app. Choose one from Applications.";
        if (command === "login_item_state" || command === "set_open_at_login") return fix.login || "off";
        if (command === "open_app_link") throw "That could not be opened. Try again.";
        if (command === "open_key_page") return true;
        if (command === "suspend_shortcuts" || command === "resume_shortcuts") return data.overview;
        if (command === "save_disabled_programs") {
          data.overview.settings.disabledPrograms = a.programs;
          return data.overview;
        }
        if (command === "save_dictation_settings" || command === "save_shortcuts") return data.overview;
        if (command === "ai_settings_request") {
          if (fix.newerData) throw fix.newerData;
          const method = a.method, reqPath = a.path, body = a.body ? JSON.parse(a.body) : null;
          if (reqPath === "/api/ai-settings/dictation-editing") {
            const modes = ["clean", "grammar", "rephrase"].map((id) => ({ id, text: DICTATION_DEFAULTS[id], changed: false, defaultText: DICTATION_DEFAULTS[id] }));
            if (method === "PUT" && body.level) fix.level = body.level;
            return JSON.stringify({ enabled: true, model: null, level: fix.level || "clean", keepHistory: true,
              modes: modes.concat({ id: "custom", text: "", changed: false, defaultText: null }) });
          }
          if (reqPath === "/api/ai-settings/check-languages") {
            if (method === "PUT") fix.languages = body.languages;
            return JSON.stringify({ languages: fix.languages || ["en"] });
          }
          if (reqPath === "/api/ai-settings/private-text") {
            if (method === "PUT") fix.secretsAllowed = !body.keepSecrets;
            return JSON.stringify({ keepSecrets: !fix.secretsAllowed });
          }
          if (reqPath === "/api/ai-settings/dictionary") {
            if (method === "POST" && fix.dictionaryDown) throw "gloss did not answer.";
            const words = (fix.words || []).filter((word) => !(body && body.remove || []).includes(word)).concat(body && body.add || []);
            fix.words = words;
            return JSON.stringify({ id: "mac", words });
          }
          if (method === "GET" && reqPath === "/api/ai-settings") return JSON.stringify({ providers: data.providers, tasks: data.tasks });
          if (method === "GET" && reqPath === "/api/ai-settings/usage") return JSON.stringify(usageMonths[fix.usage] || usageMonths.usage);
          if (method === "GET" && reqPath.startsWith("/api/ai-settings/models/")) {
            const parts = reqPath.split("/");
            const provider = decodeURIComponent(parts[4]);
            if (fix.holdProvider && provider === fix.holdProvider) {
              // Hold every matching request until the page closes. Holding
              // only the first let a duplicate catalog request answer
              // "loaded" and clear the provider's loading status.
              await new Promise(() => {});
            }
            if (fix.failProvider && provider === fix.failProvider)
              return JSON.stringify({ status: "failed", models: [], nextOffset: null });
            return JSON.stringify({ status: "loaded", models: [], nextOffset: null });
          }
          if (method === "PUT" && reqPath === "/api/ai-settings/choice") {
            data.tasks[body.task].selected = body.primary; data.tasks[body.task].backup = body.backup;
            return JSON.stringify({ providers: data.providers, tasks: data.tasks });
          }
          // The long name gets the app's longest stock reason (the C2 word limit case).
          if (method === "POST" && reqPath === "/api/ai-settings/check")
            return JSON.stringify({ ok: false, message: /qwen3-coder-next/.test(body.model || "")
              ? "The provider did not answer the check right now"
              : "This key cannot access the model" });
          if (method === "POST" && reqPath.includes("/keys/") && reqPath.endsWith("/test")) return JSON.stringify({ ok: true });
          if (method === "PUT" && reqPath.includes("/keys/")) return JSON.stringify({ ok: true });
          if (method === "DELETE" && reqPath.includes("/keys/")) return JSON.stringify({ providers: data.providers, tasks: data.tasks });
          if (method === "POST" && reqPath === "/api/ai-settings/check") return JSON.stringify({ ok: false });
        }
        throw new Error("Unexpected native command: " + command + " " + JSON.stringify(a));
      } }, event: { listen: async () => () => {} } };`) as () => void,
    );

    const states = [
      "models-writing", "models-practice", "models-dictation", "models-tab-tip", "models-chosen-failed", "models-failed-long-name",
      "models-other-tab-failed", "models-fallback-failed", "general-models-failed", "general-both-off", "general-both-off-new", "general-update", "general-dictation-refused",
      "providers-key-refused", "shortcuts", "shortcuts-off", "shortcuts-custom", "shortcuts-recording", "shortcuts-access-off", "shortcuts-tip",
      "blocklist", "blocklist-menu", "blocklist-many-apps", "blocklist-empty", "blocklist-typed", "blocklist-problem", "blocklist-tip", "general-dictation-off", "general-appearance-dark", "general-appearance-tip",
      "dictionary", "dictionary-empty", "dictionary-not-a-word", "dictionary-not-saved", "dictionary-tip", "shortcuts-taken", "shortcuts-taken-both",
      "picker-open", "picker-scrolled", "picker-search", "picker-search-empty", "picker-long-name",
      "picker-loading", "picker-failed", "picker-preset-row", "picker-preset-field", "picker-preset-error",
      "picker-dictation", "models-languages", "picker-languages", "fallback-languages", "fallback-set", "fallback-open", "fallback-tip", "fallback-needs-provider", "models-empty", "models-tab-keyboard-focus",
      "general", "general-languages", "general-languages-all", "general-languages-tip", "general-language-focused", "general-advanced-bottom", "general-accessibility-off", "general-access-some", "general-access-tip", "general-microphone-off", "general-microphone-not-asked", "general-advanced", "general-forget", "general-forget-confirm", "general-extension-reconnecting", "general-extension-none", "general-advanced-tip", "general-tip",
      "general-newer-data", "models-newer-data",
      "dictation-page", "dictation-editing-picker", "dictation-editing-picker-long", "dictation-prompt-clean", "dictation-prompt-grammar", "dictation-prompt-rephrase",
      "general-new-version", "general-updates-off", "general-updates-tip", "general-help-failed", "general-login-on", "general-login-blocked", "general-login-refused", "general-login-unavailable", "general-logs-tip",
      "usage", "usage-all-priced", "usage-no-price", "usage-empty", "usage-one-provider", "usage-own-server", "usage-large-sums",
      "usage-old-engine", "usage-copied", "providers",
      "providers-add-groq", "providers-add-openrouter", "providers-edit-openrouter", "providers-edit-openrouter-preset", "providers-zero-retention-tip", "providers-more-dialog-focus", "blocklist-focus-next",
      "providers-edit-menu", "providers-local", "providers-local-elsewhere", "providers-custom", "models-no-private-service", "general-secrets-off", "general-secrets-tip",
    ].filter((s) => !args.only || args.only.has(s));

    const viewports = [{ w: 920, h: 680 }, { w: 390, h: 844 }].filter((vp) => args.width === null || vp.w === args.width);
    const widths: Record<string, number[]> = { "920": [], "390": [] };
    let shots = 0;
    let failed = 0;
    for (const vp of viewports) {
      for (const state of states) {
        const fix: Record<string, unknown> = {};
        if (state.endsWith("-languages") && state !== "general-languages") fix.speechLanguages = true;
        if (state === "general-languages") fix.languages = ["en", "de", "es"];
        if (state === "general-languages-all") fix.languages = ["en", "fr", "de", "it", "pt", "ru", "es"];
        if (state === "general-accessibility-off") fix.accessibility = "missing";
        if (state === "general-access-some") fix.accessibility = "partial";
        if (state === "general-extension-reconnecting") fix.extensionLink = "reconnecting";
        if (state === "general-extension-none") fix.extensionLink = "none";
        if (state === "general-microphone-off") fix.microphone = "missing";
        if (state === "general-microphone-not-asked") fix.microphone = "notAsked";
        if (state === "shortcuts-access-off") fix.accessibility = "missing";
        if (state === "shortcuts-custom") fix.dictationShortcut = "Control+Shift+K";
        if (state === "blocklist-empty") fix.blocked = [];
        if (state === "blocklist-typed") fix.typedApps = true;
        if (state === "blocklist-many-apps") fix.manyApps = true;
        if (/^providers-(?:add|edit|zero|policy|local|custom)/.test(state)) fix.policy = state.startsWith("providers-add") ? "add" : "added";
        if (state.startsWith("providers-edit-openrouter")) fix.zeroRetention = true;
        if (state === "providers-edit-openrouter-preset") fix.preset = true;
        if (state === "models-no-private-service") { fix.chosenFailed = true; fix.noPrivateService = true; }
        if (state === "general-secrets-off") fix.secretsAllowed = true;
        if (state === "general-both-off-new") fix.newVersion = "0.1.0-alpha.2";
        if (state.startsWith("general-both-off")) { fix.microphone = "missing"; fix.accessibility = "missing"; }
        if (state === "general-new-version") fix.newVersion = "0.1.0-alpha.2";
        if (state === "general-updates-off") fix.updatesOff = true;
        if (state === "general-login-on") fix.login = "on";
        if (state === "general-login-blocked") fix.login = "blocked";
        if (state === "general-login-unavailable") fix.login = "unavailable";
        if (state === "general-update") fix.notice = "Update gloss for Mac.";
        if (state === "general-models-failed" || state === "models-other-tab-failed") fix.chosenFailed = true;
        if (state === "models-fallback-failed") { fix.fallbackSet = true; fix.fallbackFailed = true; }
        if (state === "providers-key-refused") fix.refusedKey = "Groq";
        if (state.startsWith("shortcuts-taken")) fix.shortcutError = "That shortcut is already used by another app. Choose a different one.";
        if (state === "shortcuts-taken-both") fix.dictationShortcut = "Control+Alt+D";
        if (state === "shortcuts-off" || state === "general-dictation-off" || state === "general-dictation-refused") { fix.dictationShortcut = "Off"; fix.microphone = "missing"; }
        if (state === "general-appearance-dark") fix.appearance = "dark";
        if (state.startsWith("dictionary") && state !== "dictionary-empty") fix.words = ["Figma", "Kubernetes", "Vercel"];
        if (state === "dictionary-not-saved") fix.dictionaryDown = true;
        if (state === "models-empty") fix.noKeys = true;
        if (state.endsWith("-newer-data")) {
          fix.newerData = "A newer version of gloss created your saved data. Install the latest gloss to open it. Nothing was changed.";
        }
        if (state === "fallback-needs-provider") fix.needsProvider = true;
        if (state === "fallback-set" || state === "fallback-open") fix.fallbackSet = true;
        if (state === "picker-loading") fix.holdProvider = "openrouter";
        if (state === "picker-failed") fix.failProvider = "openrouter";
        if (state.startsWith("usage")) fix.usage = state;
        const page = await context!.newPage();
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(String(e.message ?? e)));
        try {
          await page.setViewportSize({ width: vp.w, height: vp.h });
          await page.goto(base);
          await page.evaluate((f) => { localStorage.setItem("shot-fix", JSON.stringify(f)); }, fix);
          await page.reload();
          // The sidebar foot (with #version) hides at narrow widths; attach is enough.
          await page.locator("#version").waitFor({ state: "attached", timeout: 15000 });
          if (args.webkit && args.scrollbars) await page.addStyleTag({ content: "::-webkit-scrollbar{width:15px;height:15px}::-webkit-scrollbar-thumb{background:#888}" });
          await interact(page, state);
          await page.waitForTimeout(250);
          const checks = await page.evaluate((s) => (window as unknown as { __shotChecks: (st: string) => Record<string, unknown> }).__shotChecks(s), state);
          const bad = (v: unknown) => v === false || v === "fail" || (typeof v === "string" && v.indexOf("fail:") === 0);
          const pass = errors.length === 0 && Object.values(checks).every((v) => !bad(v));
          if (!pass) failed += 1;
          if (typeof checks.columnWidth === "number") widths[String(vp.w)].push(checks.columnWidth);
          console.log(JSON.stringify({ state, viewport: vp.w, pass, checks }));
          await page.screenshot({ path: path.join(args.out, args.prefix + state + "-" + vp.w + ".png") });
          shots += 1;
        } catch (e) {
          failed += 1;
          console.log(JSON.stringify({ state, viewport: vp.w, pass: false, error: String(e).slice(0, 300) }));
        } finally {
          if (errors.length) console.log(JSON.stringify({ state, viewport: vp.w, pageerrors: errors.slice(0, 3) }));
          await page.close();
        }
      }
    }
    const uniq: Record<string, number[]> = {};
    for (const k of Object.keys(widths)) uniq[k] = Array.from(new Set(widths[k])).sort((a, b) => a - b);
    console.log(JSON.stringify({ columnWidths: uniq }));
    if (Object.values(uniq).some((a) => a.length > 1)) failed += 1;
    console.log(JSON.stringify({ result: failed ? "FAIL" : "PASS", shots }));
    if (failed) process.exitCode = 1;
  } finally {
    if (context) await context.close();
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    await fs.rm(profile, { recursive: true, force: true });
    await fs.rm(temp, { recursive: true, force: true });
  }
}

// Per-state interactions; called after the page is ready.
async function interact(page: import("playwright").Page, state: string): Promise<void> {
  const models = async (task: string) => {
    await page.locator('[data-nav="models"]').click();
    await page.locator(".models-head").waitFor();
    const on = await page.locator('[data-action="task"].htab.on').getAttribute("data-task").catch(() => null);
    if (on !== task) await page.locator(`[data-action="task"][data-task="${task}"]`).click();
    await page.locator("#ai-model-card").waitFor();
    await page.waitForTimeout(150);
  };
  switch (state) {
    case "providers":
      await page.locator('[data-nav="providers"]').click();
      await page.locator(".pr").first().waitFor();
      break;
    case "dictation-page":
      await page.locator('[data-nav="dictation"]').click();
      await page.locator("#dictation-editing-details").waitFor();
      await page.locator("#ai-model-card").waitFor();
      break;
    case "dictation-editing-picker":
    case "dictation-editing-picker-long":
      await page.locator('[data-nav="dictation"]').click();
      await page.locator("#ai-model-card .fallback-trigger").click();
      await page.locator("#ai-model-picker").waitFor();
      if (state.endsWith("long")) await page.locator("#ai-model-picker .model-search").fill("qwen3");
      await page.waitForTimeout(150);
      break;
    case "dictation-prompt-clean":
    case "dictation-prompt-grammar":
    case "dictation-prompt-rephrase": {
      const level = state.split("-").at(-1)!;
      await page.locator('[data-nav="dictation"]').click();
      await page.locator("#dictation-editing-details").waitFor();
      if (level !== "clean") await page.locator(`.dictation-levels label:has(input[value="${level}"])`).click();
      await page.locator("#dictation-edit-prompt").click();
      await page.locator("#dictation-prompt-text").waitFor();
      break;
    }
    case "providers-more-dialog-focus":
      await page.locator('[data-nav="providers"]').click();
      await page.locator('[data-action="more"]').click();
      await page.locator('.scrim [role="dialog"]').waitFor();
      await page.keyboard.press("Tab");
      break;
    case "providers-add-groq":
    case "providers-add-openrouter":
    case "providers-custom":
      await page.locator('[data-nav="providers"]').click();
      await page.locator(`[data-action="add-key"][data-provider="${state.split("-").at(-1)}"]`).click();
      await page.locator("#ai-key").waitFor();
      break;
    case "providers-local":
    case "providers-local-elsewhere":
      await page.locator('[data-nav="providers"]').click();
      await page.locator('[data-action="add-key"][data-provider="local"]').click();
      await page.locator("#ai-address").waitFor();
      if (state.endsWith("elsewhere")) await page.locator("#ai-address").fill("http://192.168.1.20:11434/v1");
      break;
    case "providers-edit-menu":
    case "providers-edit-openrouter":
    case "providers-edit-openrouter-preset":
    case "providers-zero-retention-tip":
      await page.locator('[data-nav="providers"]').click();
      await page.locator('.pr:has-text("OpenRouter") [aria-haspopup="menu"]').click();
      if (state === "providers-edit-menu") break;
      await page.locator('[data-action="replace-key"][data-provider="openrouter"]').click();
      await page.locator("#ai-key").waitFor();
      if (state === "providers-zero-retention-tip") await page.locator(".opt-row .q").focus();
      break;
    case "models-no-private-service":
      await models("writing");
      await page.locator(".mrow .st-line .q").first().focus();
      break;
    case "providers-key-refused":
      await page.locator('[data-nav="providers"]').click();
      await page.locator(".pr .st-line").first().waitFor();
      break;
    case "shortcuts":
    case "shortcuts-off":
    case "shortcuts-taken":
    case "shortcuts-taken-both":
    case "shortcuts-custom":
    case "shortcuts-recording":
    case "shortcuts-access-off":
    case "shortcuts-tip":
      await page.locator('[data-nav="shortcuts"]').click();
      await page.locator("#check-key").waitFor();
      if (state === "shortcuts-recording") await page.locator("#change-check-key").click();
      if (state === "shortcuts-tip") await page.locator('[data-page="shortcuts"] .q').first().focus();
      break;
    case "blocklist":
    case "blocklist-empty":
    case "blocklist-typed":
    case "blocklist-tip":
    case "blocklist-menu":
    case "blocklist-many-apps":
    case "blocklist-problem":
    case "blocklist-focus-next":
      await page.locator('[data-nav="blocklist"]').click();
      if (state === "blocklist-tip") await page.locator('[data-page="blocklist"] .q').first().focus();
      if (/menu|many|problem/.test(state)) await page.locator(".app-add").click();
      if (state === "blocklist-problem") await page.locator(".app-menu-item", { hasText: "Choose another app" }).click();
      if (state === "blocklist-focus-next") {
        await page.locator('[aria-label="Remove 1Password"]').focus();
        await page.keyboard.press("Enter");
        await page.locator('[aria-label="Remove 1Password"]').waitFor({ state: "detached" });
        const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
        if (focused !== "Remove Terminal") throw new Error(`expected next removal to keep focus, got ${focused}`);
      }
      break;
    case "general-advanced-bottom":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#advanced summary").click();
      await page.locator("#show-logs").scrollIntoViewIfNeeded();
      break;
    case "general-language-focused":
      await page.locator('[data-nav="general"]').click();
      await page.locator('[aria-label="Add a language to check"]').focus();
      break;
    case "models-tab-keyboard-focus":
      await models("dictation");
      await page.locator('[role="tab"][data-task="dictation"]').focus();
      await page.keyboard.press("ArrowRight");
      break;
    case "general-dictation-refused":
      await page.locator('.switch:has(#dictation-enabled)').click();
      await page.locator("#dictation-switch-problem .st-line").waitFor();
      break;
    case "general-dictation-off":
    case "general-appearance-dark": break;
    case "general-appearance-tip":
      await page.locator("#appearance").scrollIntoViewIfNeeded();
      await page.locator('.setting-row:has(#appearance) .q').focus();
      break;
    case "dictionary":
    case "dictionary-empty":
    case "dictionary-not-a-word":
    case "dictionary-not-saved":
    case "dictionary-tip":
      await page.locator('[data-nav="dictionary"]').click();
      await page.locator(state === "dictionary-empty" ? "#dictionary-empty" : "#dictionary-words li").first().waitFor();
      if (state === "dictionary-tip") await page.locator('[data-page="dictionary"] .q').first().focus();
      if (state === "dictionary-not-a-word" || state === "dictionary-not-saved") {
        await page.locator("#dictionary-word").fill(state === "dictionary-not-saved" ? "Notion" : "two words");
        await page.locator("#dictionary-word").press("Enter");
        await page.locator("#dictionary-problem .st-line").waitFor();
      }
      break;
    case "models-other-tab-failed": await models("dictation"); break;
    case "models-fallback-failed": await models("writing"); break;
    case "models-writing": await models("writing"); break;
    case "models-newer-data":
      await page.locator('[data-nav="models"]').click();
      await page.locator("#ai-root .error").waitFor();
      break;
    case "models-practice": await models("practice"); break;
    case "models-dictation": await models("dictation"); break;
    case "models-tab-tip":
      await models("writing");
      await page.locator("#ai-root .title .q").focus();
      break;
    case "models-chosen-failed": {
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .model-search").fill("gpt-5.4");
      await page.waitForTimeout(300);
      await page.locator('#ai-model-picker .model-option[data-choice="vercel|openai/gpt-5.4"]').click();
      await page.locator(".mrow .st-line", { hasText: "Did not answer" }).waitFor({ timeout: 10000 });
      await page.locator(".mrow .st-line .q").first().focus();
      break;
    }
    case "models-failed-long-name": {
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .model-search").fill("high-throughput");
      await page.waitForTimeout(300);
      await page.locator("#ai-model-picker .model-option", { hasText: "high-throughput" }).first().click();
      await page.locator(".mrow .st-line", { hasText: "Did not answer" }).waitFor({ timeout: 10000 });
      await page.locator(".mrow .st-line .q").first().focus();
      break;
    }
    case "picker-open":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker").waitFor();
      break;
    case "picker-scrolled": {
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker").waitFor();
      await page.evaluate(() => {
        const list = document.querySelector("#ai-model-picker .model-list");
        if (list) list.scrollTop = list.scrollHeight / 2;
      });
      break;
    }
    case "picker-search":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .model-search").fill("gem");
      await page.waitForTimeout(200);
      break;
    case "picker-search-empty":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .model-search").fill("zzq");
      await page.waitForTimeout(200);
      break;
    case "picker-long-name":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .model-search").fill("high-throughput");
      await page.waitForTimeout(200);
      break;
    case "picker-loading":
    case "picker-failed": {
      // The provider's answer is held (loading) or failed; the shot is taken
      // with its status row scrolled into the list's visible part.
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      const status = page.locator('#ai-model-picker .model-provider-status[data-provider="openrouter"]');
      await status.waitFor({ timeout: 10000 });
      await page.evaluate(() => {
        const row = document.querySelector('#ai-model-picker .model-provider-status[data-provider="openrouter"]');
        const list = document.querySelector("#ai-model-picker .model-list");
        if (row && list) list.scrollTop += row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 8;
      });
      break;
    }
    case "picker-preset-row": {
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker").waitFor();
      await page.evaluate(() => {
        const list = document.querySelector("#ai-model-picker .model-list");
        if (list) list.scrollTop = list.scrollHeight;
      });
      await page.locator("#ai-model-picker .preset-row").waitFor({ timeout: 10000 });
      break;
    }
    case "picker-preset-field":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .preset-row").waitFor({ timeout: 10000 });
      await page.locator("#ai-model-picker .preset-row").click();
      await page.locator("#ai-model-picker .preset-input").waitFor();
      break;
    case "picker-preset-error":
      await models("writing");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker .preset-row").waitFor({ timeout: 10000 });
      await page.locator("#ai-model-picker .preset-row").click();
      await page.locator("#ai-model-picker .preset-input").fill("proofreader");
      await page.locator('#ai-model-picker [data-action="apply-preset"]').click();
      await page.locator("#ai-model-picker .preset-error").waitFor({ timeout: 10000 });
      break;
    case "models-languages": await models("dictation"); break;
    case "fallback-languages":
      await models("dictation");
      await page.locator("#ai-fallback").click();
      await page.locator("#ai-fallback-picker").waitFor();
      break;
    case "picker-languages":
    case "picker-dictation":
      await models("dictation");
      await page.locator('[data-action="toggle-models"]').click();
      await page.locator("#ai-model-picker").waitFor();
      break;
    case "fallback-set":
      await models("writing");
      await page.locator("#ai-fallback-field").scrollIntoViewIfNeeded();
      break;
    case "fallback-open":
      await models("writing");
      await page.locator("#ai-fallback").scrollIntoViewIfNeeded();
      await page.locator("#ai-fallback").click();
      await page.locator("#ai-fallback-picker").waitFor();
      break;
    case "fallback-needs-provider":
      await models("writing");
      await page.locator("#ai-fallback-field").scrollIntoViewIfNeeded();
      break;
    case "fallback-tip":
      await models("writing");
      await page.locator(".fallback-title .q").first().focus();
      break;
    case "models-empty":
      await page.locator('[data-nav="models"]').click();
      await page.locator("#ai-model-card").waitFor();
      break;
    case "general":
    case "general-both-off":
    case "general-both-off-new":
    case "general-update":
    case "general-models-failed":
    case "general-languages":
    case "general-languages-all":
      await page.locator('[data-nav="general"]').click();
      await page.locator("main[data-page=\"general\"]").waitFor();
      break;
    case "general-new-version":
    case "general-updates-off":
    case "general-login-on":
    case "general-login-unavailable":
      await page.locator('[data-nav="general"]').click();
      break;
    case "general-login-blocked":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#login-problem .st-line").waitFor();
      break;
    case "general-login-refused":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#login-toggle").click();
      await page.locator("#login-problem .st-line").waitFor();
      break;
    case "general-updates-tip":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#updates-row .q").hover();
      break;
    case "general-help-failed":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#open-help").click();
      await page.locator("#help-error", { hasText: "could not be opened" }).waitFor();
      break;
    case "general-logs-tip":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#advanced summary").click();
      await page.locator("#show-logs").scrollIntoViewIfNeeded();
      await page.locator(".setting-row", { has: page.locator("#show-logs") }).locator(".q").hover();
      break;
    case "general-access-tip":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#accessibility-about").hover();
      break;
    case "general-access-some":
    case "general-accessibility-off":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#accessibility-problem .st-line").waitFor();
      break;
    case "general-microphone-off":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#microphone-problem .st-line").waitFor();
      break;
    case "general-microphone-not-asked":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#microphone-not-asked").waitFor();
      break;
    case "general-advanced":
    case "general-secrets-off":
    case "general-extension-reconnecting":
    case "general-extension-none":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#advanced summary").click();
      await page.locator("#advanced[open]").waitFor();
      if (state === "general-secrets-off") await page.locator("#show-logs").scrollIntoViewIfNeeded();
      break;
    case "general-forget":
    case "general-forget-confirm":
      await page.locator("#advanced summary").click();
      await page.locator("#show-logs").scrollIntoViewIfNeeded();
      if (state === "general-forget-confirm") await page.locator("#forget-texts").click();
      break;
    case "general-advanced-tip":
    case "general-secrets-tip":
      await page.locator('[data-nav="general"]').click();
      await page.locator("#advanced summary").click();
      await page.locator("#advanced[open]").waitFor();
      await page.locator("#advanced .q").first().focus();
      break;
    case "general-languages-tip":
      await page.locator('[data-nav="general"]').click();
      await page.locator(".setting-row", { hasText: "Languages to check" }).locator(".q").hover();
      return;
    case "general-tip":
      await page.locator('[data-nav="general"]').click();
      await page.evaluate(() => {
        const vis = Array.from(document.querySelectorAll('main[data-page="general"] .q')).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (vis) (vis as HTMLElement).focus();
      });
      break;
    case "usage":
    case "usage-all-priced":
    case "usage-no-price":
    case "usage-empty":
    case "usage-one-provider":
    case "usage-own-server":
    case "usage-large-sums":
    case "usage-old-engine":
    case "usage-copied":
      await page.locator('[data-nav="usage"]').click();
      await page.locator(".usage-card").first().waitFor();
      if (state === "usage-copied") {
        await page.evaluate('Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.resolve() } })');
        await page.locator('[data-action="copy-usage"]').focus();
        await page.keyboard.press("Enter");
      }
      break;
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
