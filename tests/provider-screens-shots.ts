// Pictures of the Models and Providers screens in every state.
// Run: npx tsx tests/provider-screens-shots.ts <dir> [state,state]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { startScreens, type Setup } from "./provider-screens-harness";

const FOUR = ["openrouter", "groq", "meta", "vercel"];
const SEVEN = ["openrouter", "groq", "meta", "openai", "gemini-compatible", "mistral", "cerebras"];
const STREAMING = "vercel|microsoft/mai-transcribe-2-streaming";
const dictation: Setup = { keys: FOUR, choose: { dictation: { primary: STREAMING, backup: "groq|whisper-large-v3-turbo" } } };
const writing: Setup = { keys: SEVEN, choose: { writing: { primary: "meta|muse-ember-1.1", backup: "groq|openai/gpt-oss-120b" } } };

type State = Setup & { page: "models" | "providers" | "dictation" | "step"; tab?: string; then?: (page: Page) => Promise<unknown>; phone?: boolean };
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
    for (const [name, { page: section, tab, then, phone, ...setup }] of Object.entries(STATES)) {
      if (only && !only.split(",").includes(name)) continue;
      for (const width of phone ? [860, 390] : [860]) {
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
          await page.waitForTimeout(150);
          const sideways = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".content, .pop, .model-list")]
            .some((item) => item.scrollWidth > item.clientWidth + 1));
          const place = await page.locator(".model-picker").getAttribute("data-placement", { timeout: 50 }).catch(() => null);
          if (process.env.SHOW_PLACE) console.log("place", place);
          await page.screenshot({ path: join(out, `U-${name}-${width}.png`) });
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
