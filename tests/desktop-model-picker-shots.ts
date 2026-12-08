// Headless shots and observable controller checks for the model picker.
// Opens the real settings page at --url (served headlessly with its real
// links), drives the real Models UI and writes viewport screenshots
// (fullPage false) at real window heights. The Tauri bridge is a fixture
// stub: provider answers come only from the in-script fixtures, never from a
// live call. Every state asserts geometry (no page scrollbar, popover inside
// the viewport) and the controller behavior it shows.
// Run: npx tsx tests/desktop-model-picker-shots.ts --url <settings-url> --out <dir>
// List: npx tsx tests/desktop-model-picker-shots.ts --list
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

function arg(name: string, required = true): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value && required) throw new Error(`missing required ${name}=<value>`);
  return value ?? "";
}

export const SHOT_STATES = ["greyed-one-model", "picker-open-search", "dictation-fallback-up",
  "openrouter-300-scrolled", "chosen-not-checked", "fallback-works", "fallback-format", "preset-field", "preset-invalid", "preset-fallback-field"];
export const SHOT_VIEWPORTS = [{ width: 920, height: 680 }, { width: 640, height: 680 }];

export function shotPlan(): string[] {
  return SHOT_VIEWPORTS.flatMap((viewport) =>
    SHOT_STATES.map((state) => `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`));
}

const LIST_ONLY = process.argv.includes("--list");
const URL = arg("--url", !LIST_ONLY);
const OUT = arg("--out", !LIST_ONLY);

const GROQ = { id: "groq", name: "Groq", group: "Text", recommended: true, phrase: "",
  tooltip: "", keyAdded: true, more: false, keyPage: "" };
const OPENROUTER = { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false,
  phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" };
const SONIOX = { id: "soniox", name: "Soniox", group: "Dictation", recommended: true, phrase: "",
  tooltip: "", keyAdded: true, more: false, keyPage: "" };

function textModel(provider: string, providerName: string, model: string, name: string, extra = {}) {
  return { provider, providerName, model, name, recommended: false, phrase: "",
    tooltip: "", preview: false, mode: null, ...extra };
}

function speechModel(provider: string, providerName: string, model: string, name: string, mode: string) {
  return { provider, providerName, model, name, recommended: false, phrase: "",
    tooltip: "", preview: false, mode, checked: true };
}

function viewFor(state: string): object {
  if (state === "greyed-one-model") {
    const only = [textModel("groq", "Groq", "openai/gpt-oss-120b", "GPT-OSS 120B",
      { recommended: true, phrase: "Fast", checked: true })];
    const tasks = {
      dictation: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null },
      writing: { models: only, allModels: only, fallbackModels: [], selected: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
      practice: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null } };
    return { providers: [GROQ], tasks };
  }
  if (state === "dictation-fallback-up") {
    const pair = [
      speechModel("soniox", "Soniox", "stt-async", "Soniox Async", "After you stop"),
      speechModel("soniox", "Soniox", "stt-rt", "Soniox Real-time", "Live"),
      speechModel("elevenlabs", "ElevenLabs", "scribe_v1", "Scribe v3", "After you stop"),
      speechModel("elevenlabs", "ElevenLabs", "scribe_v2_live", "Scribe v3 Live", "Live"),
      speechModel("vercel", "Vercel AI Gateway", "microsoft/mai-transcribe-2", "MAI-Transcribe 2", "After you stop"),
      speechModel("vercel", "Vercel AI Gateway", "microsoft/mai-transcribe-2-streaming", "MAI-Transcribe 2 Streaming", "Live"),
      speechModel("groq", "Groq", "whisper-large-v3-turbo", "Whisper Large v3 Turbo", "After you stop"),
    ];
    const tasks = {
      dictation: { models: pair, allModels: pair, fallbackModels: [], selected: { provider: "soniox", model: "stt-async" }, backup: null },
      writing: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null },
      practice: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null } };
    return { providers: [SONIOX,
      { ...GROQ, id: "elevenlabs", name: "ElevenLabs", group: "Dictation", recommended: false },
      { ...GROQ, id: "vercel", name: "Vercel AI Gateway", group: "Dictation", recommended: false },
      GROQ], tasks };
  }
  if (state === "openrouter-300-scrolled" || state === "chosen-not-checked") {
    const many = Array.from({ length: 300 }, (_, index) =>
      textModel("openrouter", "OpenRouter", `vendor/model-${index}`, `Model ${index}`, { checked: false }));
    const catalog = [
      textModel("groq", "Groq", "openai/gpt-oss-120b", "GPT-OSS 120B", { recommended: true, phrase: "Fast", checked: true }),
      textModel("groq", "Groq", "openai/gpt-oss-20b", "GPT-OSS 20B", { checked: true }),
    ];
    const all = [...catalog, ...many];
    const tasks = {
      dictation: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null },
      writing: { models: catalog, allModels: all, fallbackModels: [],
        selected: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
      practice: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null } };
    return { providers: [GROQ, OPENROUTER], tasks };
  }
  const catalog = [
    textModel("groq", "Groq", "openai/gpt-oss-120b", "GPT-OSS 120B", { recommended: true, phrase: "Fast", checked: true }),
    textModel("groq", "Groq", "openai/gpt-oss-20b", "GPT-OSS 20B", { checked: true }),
  ];
  const extra = [
    textModel("groq", "Groq", "llama-3.3-70b", "Llama 3.3 70B", { checked: false }),
    textModel("openrouter", "OpenRouter", "openai/gpt-oss-120b", "GPT-OSS 120B", { checked: false }),
  ];
  return { providers: [GROQ, OPENROUTER], tasks: {
    dictation: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null },
    writing: { models: catalog, allModels: [...catalog, ...extra],
      fallbackModels: [], selected: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
    practice: { models: [], allModels: [], fallbackModels: [], selected: null, backup: null } } };
}

const OVERVIEW = {
  settings: { serverUrl: "http://127.0.0.1:47931", checkShortcut: "Control+Alt+G",
    dictationShortcut: "RightCommand", dictationMaxDurationMinutes: 5,
    checkAsYouType: true, disabledPrograms: [] },
  currentProgram: null,
  account: { signedIn: false, displayName: null, accessMode: null, aiEnabled: null,
    checks: null, dictationSeconds: null, notice: null, remembered: true, shortcutPressed: false },
  os: "macos", accessibility: "granted", shortcutError: null, inputMonitoring: "off", version: "Harness",
};

// The stub keeps one stored view per state, applies choice saves to it and
// attaches probe results to the probed model, like the server does.
const STUB = `window.__glossViews=${JSON.stringify(Object.fromEntries(SHOT_STATES.map((s) => [s, viewFor(s)])))};
window.__invokes=[];window.__listeners={};
function glossStoredView(){const k=(location.hash||"").replace(/^#/,"")||"picker-open-search";return window.__glossViews[k];}
function glossAttachCheck(task,provider,model,result){const data=glossStoredView().tasks[task];
const lists=[data.models,data.allModels||[]];let known=false;
for(const list of lists){for(const m of list){if(m.provider===provider&&m.model===model){m.checkResult=result;known=true;}}}
if(!known){(data.allModels=data.allModels||[]).push({provider:provider,providerName:provider==="openrouter"?"OpenRouter":provider,model:model,name:model,recommended:false,phrase:"",tooltip:"",preview:false,mode:null,checked:false,checkResult:result});}}
window.__TAURI__={core:{invoke:(c,a)=>{
window.__invokes.push({command:c,args:a||null});
if(c==="ai_settings_request"){
const view=glossStoredView();
const body=a&&a.body?JSON.parse(a.body):null;
if(a&&a.method==="PUT"&&a.path==="/api/ai-settings/choice"){view.tasks[body.task].selected=body.primary;view.tasks[body.task].backup=body.backup;return Promise.resolve(JSON.stringify(view));}
if(a&&a.method==="POST"&&a.path==="/api/ai-settings/check"){const result=location.hash.includes("fallback-format")?{ok:false,message:"Did not answer in the format gloss needs"}:{ok:true,message:"Works"};glossAttachCheck(body.task,body.provider,body.model,result);return Promise.resolve(JSON.stringify(result));}
if(a&&a.method==="POST"&&String(a.path||"").endsWith("/test")){return Promise.resolve(JSON.stringify({ok:true,message:"Key works"}));}
if(a&&a.method==="GET"&&String(a.path||"").startsWith("/api/ai-settings/models/")){const parts=a.path.split("/");const provider=decodeURIComponent(parts[4]||"");const task=parts[5]||"writing";const models=(view.tasks[task]?.allModels||view.tasks[task]?.models||[]).filter(m=>m.provider===provider);return Promise.resolve(JSON.stringify({status:"loaded",models}));}
return Promise.resolve(JSON.stringify(view));}
if(c==="get_overview"||c==="refresh_account")return Promise.resolve(${JSON.stringify(OVERVIEW)});
if(c==="take_pending_settings_page")return Promise.resolve(null);
return Promise.resolve(0);}},event:{listen:(e,h)=>{(window.__listeners[e]=window.__listeners[e]||[]).push(h);return Promise.resolve(()=>{});}}};`;

async function checkCalls(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(() =>
    (window as unknown as { __invokes: Array<{ args: { path?: string; body?: string } | null }> }).__invokes
      .filter((call) => call.args?.path === "/api/ai-settings/check")
      .map((call) => call.args?.body || ""));
}

async function assertGeometry(page: import("@playwright/test").Page, viewport: { width: number; height: number }): Promise<void> {
  const geometry = await page.evaluate(() => {
    const popovers = [...document.querySelectorAll(".model-picker")].map((el) => {
      const box = el.getBoundingClientRect();
      return { box: { top: box.top, left: box.left, bottom: box.bottom, right: box.right },
        up: (el as HTMLElement).dataset.up };
    });
    return { scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth, innerHeight: window.innerHeight, popovers };
  });
  if (geometry.scrollWidth > viewport.width) {
    throw new Error(`page scrollbar at ${viewport.width}px: scrollWidth ${geometry.scrollWidth}`);
  }
  for (const popover of geometry.popovers) {
    const b = popover.box;
    if (b.left < -1 || b.top < -1 || b.right > geometry.innerWidth + 1 || b.bottom > geometry.innerHeight + 1) {
      throw new Error(`picker outside the viewport: ${JSON.stringify(b)}`);
    }
  }
}

async function capture(page: import("@playwright/test").Page, options: { path: string; fullPage: false }) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => undefined)));
  });
  if (/chosen-not-checked|fallback-works|fallback-format/.test(options.path)) {
    await page.evaluate(() => { window.scrollTo(0, 0); });
    await page.waitForFunction(() => window.scrollY === 0);
  }
  await page.screenshot(options);
}

async function main(): Promise<void> {
  if (LIST_ONLY) {
    for (const shot of shotPlan()) console.log(shot);
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), "gloss-picker-shots-"));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.addInitScript(STUB);
    for (const viewport of SHOT_VIEWPORTS) {
      for (const state of SHOT_STATES) {
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          await page.setViewportSize(viewport);
          await page.goto(`${URL}#${state}`);
          await page.getByRole("button", { name: "Models" }).click();
          const tab = state === "dictation-fallback-up" ? "Dictation" : "Writing";
          await page.getByRole("tab", { name: tab }).click();

          if (state === "greyed-one-model") {
            const link = page.getByRole("button", { name: "Providers ›" });
            await link.waitFor();
            if (!(await link.isEnabled())) throw new Error("disabled Fallback must keep a clickable Providers link");
          }

          if (state === "picker-open-search") {
            await page.getByRole("button", { name: /Choose another model/ }).click();
            const search = page.locator("#ai-model-picker .model-search");
            await search.waitFor();
            if ((await page.evaluate(() => (document.activeElement as Element | null)?.className)) !== "model-search") {
              throw new Error("search field has no focus after opening the picker");
            }
            const typed = "llama";
            const start = Date.now();
            await search.pressSequentially(typed, { delay: 20 });
            await page.waitForFunction((word: string) => {
              const options = [...document.querySelectorAll('#ai-model-picker .model-option[data-choice]:not([data-choice=""])')];
              return options.length > 0 && options.every((o) => (o.textContent || "").toLowerCase().includes(word));
            }, typed);
            const elapsed = Date.now() - start;
            console.log(`search response ${elapsed}ms`);
            if (elapsed > 500) throw new Error(`search response ${elapsed}ms exceeds 500ms`);
            if ((await page.evaluate(() => (document.activeElement as Element | null)?.className)) !== "model-search") {
              throw new Error("typing moved the focus away from the search field");
            }
            await assertGeometry(page, viewport);
            await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
            // Arrow keys move through the rendered options; Enter picks the
            // highlighted row and focus returns to the trigger.
            await page.keyboard.press("ArrowDown");
            await page.keyboard.press("Enter");
            await page.waitForFunction(() => document.querySelectorAll(".mrow.sel").length === 1);
            const focused = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.action);
            if (focused !== "toggle-models") throw new Error("focus did not return to the picker trigger");
            // Escape closes an open picker and refocuses the same trigger.
            await page.getByRole("button", { name: /Choose another model/ }).click();
            await page.keyboard.press("Escape");
            await page.waitForFunction(() => !document.querySelector("#ai-model-picker"));
            const afterEscape = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.action);
            if (afterEscape !== "toggle-models") throw new Error("Escape did not refocus the picker trigger");
          }

          if (state === "dictation-fallback-up") {
            // Bring the fallback trigger near the bottom through the actual
            // scroll container, like a person scrolling to the section end.
            const scroller = await page.evaluate(() => {
              const trigger = document.querySelector("#ai-root") as HTMLElement;
              const candidates = [document.scrollingElement, document.querySelector(".settings .content"),
                document.querySelector("main"), trigger?.parentElement].filter(Boolean) as Element[];
              const box = candidates.find((el) => el.scrollHeight > el.clientHeight + 1) || document.scrollingElement!;
              const button = document.querySelector("#ai-fallback") as HTMLElement | null;
              if (button) {
                const top = button.getBoundingClientRect().top + box.scrollTop;
                box.scrollTop = top - window.innerHeight + 120;
              } else {
                box.scrollTop = box.scrollHeight;
              }
              return box === document.scrollingElement ? "viewport" : ((box as HTMLElement).className || box.tagName);
            });
            console.log(`dictation scroller: ${scroller}`);
            await page.locator("#ai-fallback").click();
            await page.locator("#ai-fallback-picker").waitFor();
            const up = await page.locator("#ai-fallback-picker").getAttribute("data-up");
            if (up !== "true") throw new Error("dictation fallback picker did not open upward");
            await assertGeometry(page, viewport);
            await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
          }

          if (state === "openrouter-300-scrolled") {
              await page.getByRole("button", { name: /Choose another model/ }).click();
            const list = page.locator("#ai-model-picker .model-list");
            await list.waitFor();
            // Mid-list: the scrolled list moves inside itself while the
            // pinned preset row stays visible below it.
            await list.evaluate((el) => { el.scrollTop = 2000; });
            const scrolled = await list.evaluate((el) => el.scrollTop);
            if (!(scrolled > 0)) throw new Error("300-model list did not scroll inside itself");
            const presetRow = page.locator('#ai-model-picker .preset-row');
            await presetRow.waitFor();
            if (!(await presetRow.isVisible())) throw new Error("Use a preset is not visible in the 300-list shot");
            const presetGroup = page.locator('#ai-model-picker [role="group"][aria-label="OpenRouter"]');
            if (!((await presetGroup.textContent()) || "").includes("Use a preset")) {
              throw new Error("Use a preset is missing from the OpenRouter group");
            }
            if (await page.locator('#ai-model-picker .model-foot, #ai-model-picker a[href]').count()) {
              throw new Error("preset help must be a button in the picker, not a separate footer or link");
            }
            await assertGeometry(page, viewport);
            await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
            // Search across the full 300-model list, timed like the short one.
            const search300 = page.locator("#ai-model-picker .model-search");
            const start300 = Date.now();
            await search300.pressSequentially("model-29", { delay: 20 });
            await page.waitForFunction(() => {
              const options = [...document.querySelectorAll('#ai-model-picker .model-option[data-choice]:not([data-choice=""])')];
              return options.length > 0 && options.length < 300;
            });
            const elapsed300 = Date.now() - start300;
            console.log(`300-list search response ${elapsed300}ms`);
            if (elapsed300 > 500) throw new Error(`300-list search response ${elapsed300}ms exceeds 500ms`);
            if ((await page.evaluate(() => (document.activeElement as Element | null)?.className)) !== "model-search") {
              throw new Error("300-list typing moved the focus away from the search field");
            }
          }

          if (state === "chosen-not-checked") {
            // Same-provider fallback first: keep Groq 20B beside the Groq main.
            await page.locator("#ai-fallback").click();
            await page.locator('#ai-fallback-picker .model-option[data-choice="groq|openai/gpt-oss-20b"]').click();
            await page.waitForFunction(() => (document.querySelector("#ai-fallback span")?.textContent || "").includes("GPT-OSS 20B"));
            if ((await checkCalls(page)).length !== 0) {
              throw new Error("saving a checked fallback must not probe");
            }
            // Switch the main model to an unchecked OpenRouter row: the fallback stays.
            await page.getByRole("button", { name: /Choose another model/ }).click();
            await page.locator('#ai-model-picker .model-search').fill("model-7");
            await page.locator('#ai-model-picker .model-option[data-choice="openrouter|vendor/model-7"]').click();
            await page.waitForFunction(() => (document.querySelector("#ai-fallback span")?.textContent || "").includes("GPT-OSS 20B"));
            const primaryChecks = await checkCalls(page);
            if (primaryChecks.length !== 1) throw new Error(`expected one probe, saw ${primaryChecks.length}`);
            if (!primaryChecks[0]!.includes("vendor/model-7")) throw new Error("probe did not target the changed primary");
            await page.waitForFunction(() => (document.body.textContent || "").includes("Works"), null, { timeout: 10000 });
            await page.evaluate(() => window.scrollTo(0, 0));
            await assertGeometry(page, viewport);
            await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
            // Fallback through a pasted preset: one more probe, for the fallback.
            await page.locator("#ai-fallback").click();
            const fallbackList = page.locator("#ai-fallback-picker .model-list");
            await fallbackList.waitFor();
            await fallbackList.evaluate((el) => { el.scrollTop = el.scrollHeight; });
            await page.locator("#ai-fallback-picker .preset-row").click();
            await page.locator("#ai-fallback-picker .preset-input").fill("@preset/fallback");
            await page.keyboard.press("Enter");
            await page.waitForFunction(() => (document.querySelector("#ai-fallback span")?.textContent || "").includes("@preset/fallback"));
            const allChecks = await checkCalls(page);
            if (allChecks.length !== 2) throw new Error(`expected two probes, saw ${allChecks.length}`);
            if (!allChecks[1]!.includes("@preset/fallback")) throw new Error("second probe did not target the preset fallback");
          }

          if (state === "preset-field" || state === "preset-invalid" || state === "preset-fallback-field") {
            await page.getByRole("button", { name: /Choose another model/ }).click();
            const mainList = page.locator("#ai-model-picker .model-list");
            await mainList.waitFor();
            await mainList.evaluate((el) => { el.scrollTop = el.scrollHeight; });
            await page.locator("#ai-model-picker .preset-row").click();
            const presetInput = page.locator("#ai-model-picker .preset-input");
            await presetInput.waitFor();
            if ((await page.evaluate(() => (document.activeElement as Element | null)?.id)) !== "preset-input") {
              throw new Error("preset field has no focus after opening");
            }
            const helpHref = await page.locator("#ai-model-picker .preset-help a").getAttribute("href");
            if (helpHref !== "https://openrouter.ai/settings/presets") throw new Error("preset help link is wrong");
            await presetInput.fill("nope");
            await page.keyboard.press("Enter");
            await page.locator("#ai-model-picker .preset-error").waitFor();
            if ((await checkCalls(page)).length !== 0) {
              throw new Error("an invalid preset must not probe");
            }
            if (state === "preset-invalid") {
              await assertGeometry(page, viewport);
              await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
            }
            await presetInput.fill("@preset/demo");
            await assertGeometry(page, viewport);
            if (state === "preset-field") {
              await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
            }
            await page.keyboard.press("Enter");
            await page.waitForFunction(() => document.querySelectorAll(".mrow.sel").length === 1);
            const presetChecks = await checkCalls(page);
            if (presetChecks.length !== 1 || !presetChecks[0]!.includes("@preset/demo")) {
              throw new Error("preset primary probe target/count is wrong");
            }
            await page.waitForFunction(() => (document.body.textContent || "").includes("Works"), null, { timeout: 10000 });
            await page.waitForFunction(() => (document.body.textContent || "").includes("@preset/demo"));
            if (state === "preset-fallback-field") {
              await page.locator("#ai-fallback").click();
              await page.locator("#ai-fallback-picker .preset-row").click();
              await page.locator("#ai-fallback-picker .preset-input").fill("@preset/backup");
              await assertGeometry(page, viewport);
              await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
              await page.getByRole("button", { name: "Use preset", exact: true }).click();
              await page.waitForFunction(() => (document.querySelector("#ai-fallback span")?.textContent || "").includes("@preset/backup"));
              const calls = await checkCalls(page);
              if (calls.length !== 2 || !calls[1]!.includes("@preset/backup")) throw new Error("mouse-applied preset fallback must probe once");
            }
            if (state === "preset-field") {
              await page.getByRole("button", { name: /Choose another model/ }).click();
              await page.locator("#ai-model-picker .preset-row").click();
              await page.keyboard.press("Escape");
              if (!(await page.locator("#ai-model-picker .preset-row").evaluate((el) => el === document.activeElement))) throw new Error("Escape must return focus to preset row");
              await page.keyboard.press("Escape");
              if (await page.locator("#ai-model-picker").count()) throw new Error("second Escape must close picker");
              if (!(await page.getByRole("button", { name: /Choose another model/ }).evaluate((el) => el === document.activeElement))) throw new Error("Escape must return to main trigger");
            }
          }

          if (state === "fallback-works" || state === "fallback-format") {
            await page.locator("#ai-fallback").click();
            await page.locator('#ai-fallback-picker .model-option[data-choice="groq|llama-3.3-70b"]').click();
            const expected = state === "fallback-works" ? "Works" : "Did not answer in the format gloss needs";
            await page.waitForFunction((word) => document.querySelector(".ai-note")?.textContent?.includes(word), expected);
            const checks = await checkCalls(page);
            if (checks.length !== 1 || !checks[0]!.includes("llama-3.3-70b")) throw new Error("fallback probe target/count is wrong");
          }

          if (state !== "picker-open-search" && state !== "dictation-fallback-up" &&
            state !== "openrouter-300-scrolled" && state !== "chosen-not-checked" && state !== "preset-field" && state !== "preset-invalid" && state !== "preset-fallback-field") {
            await capture(page, { path: join(OUT, `A-model-picker-${state}-${viewport.width}x${viewport.height}.png`), fullPage: false });
          }

          // Final geometry on every state: no page scrollbar, popover inside the viewport.
          const geometry = await page.evaluate(() => {
            const popovers = [...document.querySelectorAll(".model-picker")].map((el) => {
              const box = el.getBoundingClientRect();
              return { box: { top: box.top, left: box.left, bottom: box.bottom, right: box.right },
                up: (el as HTMLElement).dataset.up };
            });
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              popovers,
            };
          });
          if (geometry.scrollWidth > viewport.width) {
            throw new Error(`page scrollbar at ${viewport.width}px: scrollWidth ${geometry.scrollWidth}`);
          }
          for (const popover of geometry.popovers) {
            const b = popover.box;
            if (b.left < -1 || b.top < -1 || b.right > geometry.innerWidth + 1 || b.bottom > geometry.innerHeight + 1) {
              throw new Error(`picker outside the viewport: ${JSON.stringify(b)}`);
            }
          }
          if (pageErrors.length) throw new Error(`page errors: ${pageErrors.join("; ")}`);
          console.log(`shot A-model-picker-${state} ${viewport.width}x${viewport.height}`);
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    if (context) await context.close().catch(() => undefined);
    const { rmSync } = await import("node:fs");
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
