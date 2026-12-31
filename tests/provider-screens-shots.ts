// Pictures of the Models and Providers screens in every state.
// Run: npx tsx tests/provider-screens-shots.ts <dir> [state,state]
// A name that ends in * takes every state that begins so.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { macModels, ready, type MacSetup } from "./mac-models-fixture";
import { startScreens, type Setup } from "./provider-screens-harness";

const FOUR = ["openrouter", "groq", "meta", "vercel"];
const SEVEN = ["openrouter", "groq", "meta", "openai", "gemini-compatible", "mistral", "cerebras"];
const STREAMING = "vercel|microsoft/mai-transcribe-2-streaming";
const dictation: Setup = { keys: FOUR, choose: { dictation: { primary: STREAMING, backup: "groq|whisper-large-v3-turbo" } } };
const writing: Setup = { keys: SEVEN, choose: { writing: { primary: "meta|muse-ember-1.1", backup: "groq|openai/gpt-oss-120b" } } };

const CLOUD: Setup = { keys: FOUR, choose: { writing: { primary: "meta|muse-ember-1.1", backup: "groq|openai/gpt-oss-120b" } } };
const CHOSEN = { qwen: { selected: true, ...ready() } } satisfies MacSetup;
const BOTH = { ...CHOSEN, gemma: ready(3_349_516_256) } satisfies MacSetup;
const SSD = { path: "/Studio SSD/gloss models", name: "gloss models", volumeName: "Studio SSD", isDefault: false };
const AWAY = {
  qwen: { selected: true, download: { state: "unavailable", bytes: 0 } }, gemma: { download: { state: "unavailable", bytes: 0 } },
  folder: { ...SSD, state: "disconnected", message: "Studio SSD is not connected.", freeBytes: null },
} satisfies MacSetup;
const storage = (page: Page) => page.locator('[data-action="storage"]').click();

type State = Setup & { narrow?: boolean; become?: MacSetup; page: "models" | "providers" | "dictation" | "step"; tab?: string; then?: (page: Page) => Promise<unknown>; phone?: boolean };
const more = (page: Page) => page.locator('[data-action="more"]').click();
const add = (page: Page) => page.locator('[data-action="add-provider"]').click();
const browse = (page: Page) => page.locator('[data-action="toggle-models"]').click();
const search = async (page: Page, text: string) => { await browse(page); await page.locator(".model-search").fill(text); };

const key = (...providers: string[]) => async (page: Page) => {
  for (const provider of providers) {
    await page.locator(`[data-action="add-key"][data-provider="${provider}"]`).click();
    await page.locator(".pop input").first().fill("x".repeat(24));
    await page.locator(".pop .btn.pri").click();
    await page.locator(`.onb [data-action="menu"][data-provider="${provider}"]`).waitFor();
  }
};

const STATES: Record<string, State> = {
  "1-providers": { page: "providers", keys: FOUR, height: 540, phone: true },
  "2-more-window": { page: "providers", keys: FOUR, height: 640, then: more, phone: true },
  "3-nothing-connected": { page: "providers", height: 500, phone: true },
  "4-key-problem": { page: "providers", keys: [...FOUR, "mistral"], refused: "Groq", height: 590, phone: true },
  "5-models-dictation": { page: "models", ...dictation, height: 590, phone: true },
  "6-models-many": { page: "models", tab: "writing", ...writing, height: 860, phone: true },
  "7-models-dark": { page: "models", ...dictation, dark: true, height: 590 },
  "8-window-dark": { page: "providers", keys: FOUR, dark: true, height: 640, then: more },
  "9-legend": { page: "providers", keys: FOUR, height: 540, then: (page) => page.locator("#ai-root .title .q").hover() },
  "10-add-from-models": { page: "models", ...dictation, height: 740, then: add, phone: true },
  "first-launch": { page: "step", firstLaunch: true, height: 700, phone: true },
  "first-launch-text-key": { page: "step", firstLaunch: true, height: 700, phone: true, then: key("groq") },
  "first-launch-speech-key": { page: "step", firstLaunch: true, height: 700, then: key("soniox") },
  "first-launch-both": { page: "step", firstLaunch: true, height: 700, phone: true, then: key("groq", "soniox") },
  "test-unfinished": { page: "providers", keys: FOUR, tests: { groq: "This provider is unreachable right now." }, phone: true, then: async (page) => {
    await page.locator('[data-action="menu"][data-provider="groq"]').click();
    await page.locator('[data-action="test-key"]').click();
    await page.locator(".pn .st-line").waitFor();
  } },
  "key-menu": { page: "providers", keys: FOUR, then: (page) => page.locator('[data-action="menu"][data-provider="groq"]').click() },
  "key-window": { page: "providers", keys: FOUR, phone: true, then: (page) => page.locator('[data-action="add-key"][data-provider="soniox"]').click() },
  "key-window-replace": { page: "providers", keys: FOUR, refused: "Groq", then: (page) => page.locator('[data-action="replace-key"]').click() },
  "own-server-window": { page: "providers", keys: FOUR, then: async (page) => { await more(page); await page.locator('[data-provider="custom"]').click(); } },
  "own-server-name": { page: "models", tab: "writing", keys: ["groq", "custom"], ownName: "Server of the translation studio, floor", phone: true },
  "browse-all": { page: "models", tab: "writing", ...writing, then: browse, phone: true },
  "browse-one-provider": { page: "models", tab: "writing", ...writing, then: (page) => page.locator('[data-action="provider-models"][data-provider="groq"]').click() },
  "browse-search": { page: "models", tab: "writing", ...writing, then: (page) => search(page, "cedar") },
  "browse-long-names": { page: "models", tab: "writing", ...writing, then: (page) => search(page, "480"), phone: true },
  // The models on this Mac: beside a provider, chosen, loading, and in trouble.
  "mac-beside-cloud": { page: "models", tab: "writing", ...CLOUD, mac: {}, phone: true, narrow: true },
  "mac-chosen": { page: "models", tab: "writing", ...CLOUD, mac: CHOSEN, phone: true, narrow: true },
  "mac-chosen-fallback": { page: "models", tab: "writing", ...CLOUD, mac: CHOSEN, then: (page) => page.locator("#ai-fallback").click() },
  "mac-dark": { page: "models", tab: "writing", ...CLOUD, mac: CHOSEN, dark: true },
  "mac-new-person": { page: "models", tab: "writing", mac: {}, phone: true, narrow: true },
  "mac-two-ready": { page: "models", tab: "writing", mac: { ...CHOSEN, gemma: ready(3_349_516_256) }, then: (page) => page.locator("[data-mac-model] .dots").last().click(), phone: true },
  "mac-downloading": { page: "models", tab: "writing", ...CLOUD, mac: { qwen: { download: { state: "downloading", bytes: 1_400_000_000 } } }, phone: true, narrow: true },
  "mac-download-start": { page: "models", tab: "writing", ...CLOUD, mac: { qwen: { download: { state: "downloading", bytes: 48_000_000 } } }, phone: true, narrow: true },
  "mac-paused-start": { page: "models", tab: "writing", mac: { qwen: { download: { state: "paused", bytes: 48_000_000 } } }, phone: true },
  "mac-storage-paused-start": { page: "models", tab: "writing", mac: { qwen: { download: { state: "paused", bytes: 48_000_000 } } }, then: storage, phone: true },
  "mac-checking": { page: "models", tab: "writing", mac: { qwen: { download: { state: "checking", bytes: 3_032_091_584 } } } },
  "mac-paused": { page: "models", tab: "writing", mac: { qwen: { download: { state: "paused", bytes: 1_400_000_000 } } }, phone: true },
  "mac-download-error": { page: "models", tab: "writing", mac: { qwen: { download: { state: "error", bytes: 1_400_000_000, error: "interrupted", message: "The download stopped. You can resume it." } } }, phone: true },
  "mac-no-space": { page: "models", tab: "writing", mac: { qwen: { canDownload: false }, gemma: { canDownload: false } }, phone: true, narrow: true },
  "mac-8gb": { page: "models", tab: "writing", mac: { recommended: "gemma-4-e2b", qwen: { warning: "May slow down this Mac" } }, phone: true, narrow: true },
  "mac-slow": { page: "models", tab: "writing", mac: { recommended: "gemma-4-e2b", qwen: { selected: true, slowHere: true, ...ready() } }, phone: true },
  "mac-stopped": { page: "models", tab: "writing", ...CLOUD, mac: { qwen: { selected: true, stopped: true, ...ready() } }, phone: true },
  "mac-disk-away": { page: "models", tab: "writing", ...CLOUD, mac: AWAY, phone: true, narrow: true },
  "mac-disk-away-dark": { page: "models", tab: "writing", mac: AWAY, dark: true },
  "mac-moving": { page: "models", tab: "writing", mac: { ...CHOSEN, change: { state: "copying", bytes: 2_100_000_000 } } },
  "mac-browse-all": { page: "models", tab: "writing", ...CLOUD, mac: CHOSEN, then: browse, phone: true },
  "mac-storage": { page: "models", tab: "writing", ...CLOUD, mac: BOTH, then: storage, phone: true, narrow: true },
  "mac-storage-empty": { page: "models", tab: "writing", mac: {}, then: storage },
  "mac-storage-dark": { page: "models", tab: "writing", ...CLOUD, mac: BOTH, dark: true, then: storage },
  "mac-storage-other-disk": { page: "models", tab: "writing", mac: { ...BOTH, folder: SSD }, then: storage, phone: true },
  "mac-storage-away": { page: "models", tab: "writing", mac: AWAY, then: storage, phone: true },
  "mac-move-question": { page: "models", tab: "writing", mac: { ...BOTH, change: {} }, then: storage, phone: true, narrow: true },
  "mac-storage-moving": { page: "models", tab: "writing", mac: { ...BOTH, change: { state: "copying", bytes: 2_100_000_000 } }, then: storage, phone: true },
  "mac-storage-move-failed": { page: "models", tab: "writing", mac: { ...BOTH, change: { state: "failed", error: "not-enough-space", message: "There is not enough free space on Studio SSD." } }, then: storage, phone: true },
  "mac-delete-question": { page: "models", tab: "writing", mac: CHOSEN, phone: true, then: async (page) => {
    await page.locator("[data-mac-model] .dots").first().click();
    await page.locator('.menu [data-action="delete-model"]').click();
  } },
  "mac-step": { page: "step", firstLaunch: true, mac: {}, height: 760, phone: true, narrow: true },
  "mac-step-downloading": { page: "step", firstLaunch: true, height: 760, mac: { qwen: { download: { state: "downloading", bytes: 1_400_000_000 } } }, phone: true, narrow: true },
  "mac-step-ready": { page: "step", firstLaunch: true, height: 760, mac: {}, phone: true, then: async (page) => {
    await page.locator('[data-action="download-model"]').click();
    await page.locator('[data-action="pause-model"]').waitFor();
  }, become: CHOSEN },
  "mac-step-dark": { page: "step", firstLaunch: true, mac: {}, height: 760, dark: true },
  "mac-step-8gb": { page: "step", firstLaunch: true, height: 760, mac: { recommended: "gemma-4-e2b", qwen: { warning: "May slow down this Mac" } } },
  "browse-dark": { page: "models", tab: "writing", ...writing, dark: true, then: browse },
  "fallback-open": { page: "models", ...dictation, then: (page) => page.locator("#ai-fallback").click() },
  "list-loading": { page: "models", tab: "writing", ...writing, hold: ["openrouter", "openai"], phone: true },
  "list-unavailable": { page: "models", tab: "writing", ...writing, fail: ["openrouter"], phone: true },
  "no-provider": { page: "models", tab: "writing", keys: ["soniox"], phone: true },
  "one-provider": { page: "models", tab: "writing", keys: ["groq"] },
  "long-name-chosen": { page: "models", tab: "writing", ...writing, phone: true, then: async (page) => {
    await search(page, "480");
    await page.locator(".model-option").first().click();
    await page.locator(".m.sel", { hasText: "480B" }).waitFor();
  } },
  "dictation-no-text-model": { page: "dictation", keys: ["soniox"], phone: true },
  "dictation-no-text-model-dark": { page: "dictation", keys: ["soniox"], dark: true },
  "dictation-page": { page: "dictation", ...writing, phone: true, then: (page) => page.locator("#ai-model-card").scrollIntoViewIfNeeded() },
};

async function main() {
  const [out, only] = process.argv.slice(2);
  if (!out) throw new Error("Name the folder for the pictures.");
  mkdirSync(out, { recursive: true });
  const screens = await startScreens();
  try {
    for (const [name, { page: section, tab, then, phone, narrow, become, ...setup }] of Object.entries(STATES)) {
      if (only && !only.split(",").some((item) => item.endsWith("*") ? name.startsWith(item.slice(0, -1)) : item === name)) continue;
      for (const width of [860, ...(narrow ? [640] : []), ...(phone ? [390] : [])]) {
        const screen = await screens.open({ ...setup, width, scale: 2, ...(width === 390 ? { height: 844 } : {}) });
        try {
          const { page } = screen;
          page.setDefaultTimeout(8000);
          if (section === "step") await page.locator(".onb").waitFor();
          else await page.locator(`[data-nav="${section}"]`).click();
          if (section === "models") {
            if (tab) await page.locator(`[data-task="${tab}"]`).click();
            await page.locator("#ai-model-card").waitFor();
          }
          if (!setup.hold) await page.locator(".all.wait").first().waitFor({ state: "detached" });
          await page.mouse.move(0, 0);
          await then?.(page);
          if (become) {
            screen.mac.view = macModels(become);
            await page.waitForTimeout(1_300);
          }
          await page.waitForTimeout(150);
          const sideways = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".content, .pop, .model-list")]
            .some((item) => item.scrollWidth > item.clientWidth + 1));
          const place = await page.locator(".model-picker").getAttribute("data-placement", { timeout: 50 }).catch(() => null);
          if (process.env.SHOW_PLACE) console.log("place", place);
          await page.screenshot({ path: join(out, `${process.env.SHOT_PREFIX ?? "U-"}${name}-${width}.png`) });
          console.log(`${sideways ? "SIDEWAYS " : "ok "}${name}-${width}`);
        } catch (error) {
          process.exitCode = 1;
          console.log(`FAILED ${name}-${width}: ${String(error).slice(0, 200)}`);
        } finally { await screen.close(); }
      }
    }
  } finally { await screens.stop(); }
}

void main();
