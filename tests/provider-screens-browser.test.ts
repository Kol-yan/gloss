import { chromium, expect as expectBrowser, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startScreens, type Screen, type Setup } from "./provider-screens-harness";

// The Models and Providers screens as one thing: what a person adds, removes or
// chooses in one list shows in every other. The server's own routes answer.

const FOUR = ["openrouter", "groq", "meta", "vercel"];
const STREAMING = "vercel|microsoft/mai-transcribe-2-streaming";

async function canLaunchChromium(): Promise<boolean> {
  try { await (await chromium.launch()).close(); return true; } catch { return false; }
}

describe.runIf(await canLaunchChromium())("Models and Providers in headless Chromium", { timeout: 60_000 }, () => {
  let screens: Awaited<ReturnType<typeof startScreens>>;
  const opened: Screen[] = [];
  beforeAll(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    screens = await startScreens();
  }, 60_000);
  afterEach(async () => { for (const screen of opened.splice(0)) await screen.close(); });
  afterAll(async () => { await screens?.stop(); });

  async function open(section: "models" | "providers" | "step", setup: Setup, tab?: string): Promise<Page> {
    const screen = await screens.open(setup);
    opened.push(screen);
    const { page } = screen;
    page.setDefaultTimeout(8000);
    if (section !== "step") await page.locator(`[data-nav="${section}"]`).click();
    if (tab) await page.locator(`[data-task="${tab}"]`).click();
    return page;
  }
  const names = (page: Page, scope: string) => page.locator(`${scope} .pn b`).allTextContents();
  const section = (page: Page, title: string) => names(page, `h3.sec:text-is("${title}") + .card`);
  const minis = (page: Page) => page.locator(".minis .logo").evaluateAll((items) => items.map((item) => /p-([\w-]+)/.exec(item.className)![1]));
  const groups = (page: Page) => page.locator(".mb .mp b").allTextContents();
  const focused = (page: Page) => page.evaluate(() => ({ ...(document.activeElement as HTMLElement | null)?.dataset }));

  it("moves a provider between the window, the small logos and Connected as its key comes and goes", async () => {
    const page = await open("providers", { keys: FOUR });
    await expectBrowser(page.locator(".pr").first()).toBeVisible();
    expect(await section(page, "Connected")).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway"]);
    expect(await section(page, "Available")).toEqual(["Soniox", "ElevenLabs", "More providers"]);
    expect(await minis(page)).toEqual(["openai", "gemini-compatible", "cerebras", "mistral"]);
    expect(await page.locator("#ai-root").innerText()).not.toMatch(/Key added|Text \u00b7 Dictation/);

    await page.locator('[data-action="more"]').click();
    expect(await names(page, ".morep")).toEqual(["OpenAI", "Google Gemini", "Cerebras", "Mistral AI", "DeepSeek", "Local model", "OpenAI Compatible"]);
    await page.locator('.morep [data-provider="mistral"]').click();
    await page.locator("#ai-key").fill(`example-${"m".repeat(14)}`);
    await page.locator('#ai-key-form [type="submit"]').click();
    await expectBrowser(page.locator(".scrim")).toHaveCount(0);
    expect(await section(page, "Connected")).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway", "Mistral AI"]);
    expect(await minis(page)).toEqual(["openai", "gemini-compatible", "cerebras", "deepseek"]);
    expect(await focused(page)).toMatchObject({ action: "menu", provider: "mistral" });
    await page.locator('[data-action="more"]').click();
    expect(await names(page, ".morep")).not.toContain("Mistral AI");
    await page.keyboard.press("Escape");

    await page.locator('[data-action="menu"][data-provider="mistral"]').click();
    await page.locator('[data-action="remove-key"]').click();
    await expectBrowser(page.locator('[data-row="mistral"]')).toHaveCount(0);
    expect(await minis(page)).toEqual(["openai", "gemini-compatible", "cerebras", "mistral"]);
    expect(await focused(page)).toMatchObject({ action: "more" });
  });

  it("starts with one list, and drops the More row once nothing is behind it", async () => {
    const start = await open("providers", {});
    await expectBrowser(start.locator(".pr").first()).toBeVisible();
    expect(await section(start, "Add a key to start")).toEqual(["OpenRouter", "Groq", "Soniox", "Meta", "Vercel AI Gateway", "ElevenLabs", "More providers"]);
    await expectBrowser(start.locator("h3.sec")).toHaveCount(1);

    const all = [...FOUR, "soniox", "elevenlabs", "openai", "gemini-compatible", "cerebras", "mistral", "deepseek", "local", "custom"];
    const full = await open("providers", { keys: all });
    await expectBrowser(full.locator(".pr")).toHaveCount(all.length);
    await expectBrowser(full.locator('[data-action="more"]')).toHaveCount(0);
    await expectBrowser(full.locator("h3.sec")).toHaveText(["Connected"]);
    await full.locator('[data-nav="models"]').click();
    await expectBrowser(full.locator(".mb").first()).toBeVisible();
    await expectBrowser(full.locator('[data-action="add-provider"]')).toHaveCount(0);
  });

  it("uses the same rows in the first-launch step", async () => {
    const page = await open("step", { firstLaunch: true });
    await expectBrowser(page.locator(".onb .pr").first()).toBeVisible();
    expect(await names(page, ".onb")).toEqual(["OpenRouter", "Groq", "Soniox", "Meta", "Vercel AI Gateway", "ElevenLabs", "More providers"]);
    await page.locator('[data-action="more"]').click();
    expect(await names(page, ".morep")).toContain("OpenAI Compatible");
  });

  it("puts the icons and the action of every row in the same columns, with names for a screen reader", async () => {
    const page = await open("providers", { keys: FOUR });
    await expectBrowser(page.locator(".pr").first()).toBeVisible();
    for (const scope of [".ai-page > .card .pr:not(.go)", ".morep .pr"]) {
      if (scope.startsWith(".morep")) await page.locator('[data-action="more"]').click();
      const columns = await page.locator(scope).evaluateAll((rows) => rows.map((row) => {
        const box = row.getBoundingClientRect();
        return [...row.querySelectorAll(".ks > *")].map((item) => Math.round(box.right - item.getBoundingClientRect().left)).join();
      }));
      expect(new Set(columns).size).toBe(1);
    }
    await expectBrowser(page.getByRole("button", { name: "OpenAI Text models Dictation models" })).toBeVisible();
    await expectBrowser(page.locator('.morep [data-provider="cerebras"] [role="img"]')).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.locator("#ai-root .title .q").focus();
    await expectBrowser(page.locator("#ai-root .title .tb")).toHaveText("Text modelsDictation models");
  });

  it("says a refused key in its row with Replace, and any other failed test in the same place", async () => {
    const page = await open("providers", { keys: FOUR, refused: "Groq", tests: { meta: "This provider is unreachable right now." } });
    const groq = page.locator('[data-row="groq"]');
    await expectBrowser(groq.locator(".st-text")).toHaveText("Key not accepted");
    await expectBrowser(groq.locator(".pa button")).toHaveText("Replace");
    await page.locator('[data-action="menu"][data-provider="meta"]').click();
    await page.locator('[data-action="test-key"]').click();
    const meta = page.locator('[data-row="meta"]');
    await expectBrowser(meta.locator(".pn .st-text")).toHaveText("Test didn't finish");
    await expectBrowser(meta.locator('[data-action="menu"]')).toBeVisible();
    // A key that no longer works can still be removed, from its window.
    await groq.locator('[data-action="replace-key"]').click();
    await page.locator('.pop [data-action="remove-key"]').click();
    await expectBrowser(groq.locator('[data-action="add-key"]')).toBeVisible();
  });

  it("returns from a key window to the list it came from, then to the button that opened it", async () => {
    const page = await open("providers", { keys: FOUR });
    await page.locator('[data-action="more"]').click();
    await page.locator('.morep [data-provider="cerebras"]').click();
    await expectBrowser(page.locator("#ai-key")).toBeFocused();
    await page.keyboard.press("Escape");
    expect(await focused(page)).toMatchObject({ action: "add-key", provider: "cerebras" });
    await page.keyboard.press("Escape");
    await expectBrowser(page.locator(".scrim")).toHaveCount(0);
    expect(await focused(page)).toMatchObject({ action: "more" });
  });

  it("connects an own server by its name and address, and keeps both when the key changes", async () => {
    const page = await open("models", { keys: ["groq"] }, "writing");
    await page.locator('[data-action="add-provider"]').click();
    await page.locator('.morep [data-provider="custom"]').click();
    await page.locator("#ai-name").fill("Studio");
    await page.locator("#ai-address").fill("http://10.0.0.5/v1");
    await page.locator("#ai-key").fill(`example-${"s".repeat(14)}`);
    await page.locator('#ai-key-form [type="submit"]').click();
    await expectBrowser(page.locator("#ai-key-error")).toHaveText("Enter a name and a public https address.");
    await expectBrowser(page.locator("#ai-name")).toHaveValue("Studio");
    await page.locator("#ai-address").fill("https://llm.example.com/v1");
    await page.locator('#ai-key-form [type="submit"]').click();
    const studio = page.locator(".mb", { hasText: "Studio" });
    await expectBrowser(studio.locator(".m")).toHaveText(["house-large", "house-small"]);
    await studio.locator(".m").first().click();
    await expectBrowser(studio.locator(".m.sel")).toContainText("house-large");
    await page.locator('[data-nav="providers"]').click();
    await page.locator('[data-action="menu"][data-provider="custom"]').click();
    await page.locator('[data-action="replace-key"]').click();
    await expectBrowser(page.locator("#ai-name")).toHaveValue("Studio");
    await expectBrowser(page.locator("#ai-address")).toHaveValue("https://llm.example.com/v1");
  });

  it("offers in Add provider first what the open tab needs", async () => {
    const page = await open("models", { keys: FOUR });
    await page.locator('[data-action="add-provider"]').click();
    expect(await names(page, ".morep")).toEqual(["Soniox", "ElevenLabs", "OpenAI", "Google Gemini", "Mistral AI", "Cerebras", "DeepSeek", "Local model", "OpenAI Compatible"]);
    await page.keyboard.press("Escape");
    expect(await focused(page)).toMatchObject({ action: "add-provider" });
    await page.locator('[data-task="writing"]').click();
    await page.locator('[data-action="add-provider"]').click();
    expect((await names(page, ".morep")).slice(5, 7)).toEqual(["Soniox", "ElevenLabs"]);
  });

  it("keeps the providers in one order, whichever model is in use", async () => {
    const page = await open("models", { keys: FOUR, choose: { dictation: { primary: STREAMING } } });
    await expectBrowser(page.locator('[data-action="toggle-models"]')).toHaveText("Browse all 82");
    expect(await groups(page)).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway"]);
    await expectBrowser(page.locator('.mb:has-text("Vercel") .all')).toHaveText("All 34 models");
    // One model in all: there is no longer list to open.
    await expectBrowser(page.locator('.mb:has-text("Meta") .all')).toHaveCount(0);
    // A model from the whole list gets a row, and keeps it when another is chosen.
    await page.locator('[data-action="provider-models"][data-provider="openrouter"]').click();
    await expectBrowser(page.locator(".model-search")).toBeFocused();
    await expectBrowser(page.locator(".ghead .gname")).toHaveText(["OpenRouter"]);
    await page.locator(".model-search").fill("cedar 2");
    await page.keyboard.press("Enter");
    const cedar = page.locator('.mb:has-text("OpenRouter") .m', { hasText: "Cedar 2" });
    await expectBrowser(cedar).toHaveAttribute("aria-checked", "true");
    expect(await focused(page)).toMatchObject({ action: "provider-models", provider: "openrouter" });
    // The test of the chosen model redraws the page once more.
    await expectBrowser(page.locator(".m.sel .st-line")).toContainText("Works");
    const top = () => page.evaluate(() => document.querySelector('.mb[aria-label="Groq"]')!.getBoundingClientRect().top);
    const before = await top();
    await page.locator(".m", { hasText: "Whisper Large v3 Turbo" }).click();
    await expectBrowser(page.locator(".m.sel")).toContainText("Whisper Large v3 Turbo");
    await expectBrowser(cedar).toHaveCount(1);
    expect(await groups(page)).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway"]);
    expect(await top()).toBe(before);
    await expectBrowser(page.locator(".all.wait")).toHaveCount(0);
    await page.locator('[data-nav="providers"]').click();
    await page.locator('[data-nav="models"]').click();
    await expectBrowser(page.locator(".m.sel")).toContainText("Whisper Large v3 Turbo");
    expect(await groups(page)).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway"]);
    await expectBrowser(cedar).toHaveCount(0);
  });

  it("opens the whole list by keyboard, grouped as on the page, and gives the focus back", async () => {
    const page = await open("models", { keys: FOUR }, "writing");
    const browse = page.locator('[data-action="toggle-models"]');
    await expectBrowser(browse).toHaveText("Browse all 659");
    await browse.focus();
    await page.keyboard.press("Enter");
    await expectBrowser(page.locator(".model-search")).toBeFocused();
    expect(await page.locator(".ghead .gname").allTextContents()).toEqual(["OpenRouter", "Groq", "Meta", "Vercel AI Gateway"]);
    await page.keyboard.press("Escape");
    await expectBrowser(browse).toBeFocused();
    await page.locator("#ai-fallback").press("Enter");
    await expectBrowser(page.locator("#ai-fallback-picker .model-search")).toBeFocused();
    await page.keyboard.press("Escape");
    await expectBrowser(page.locator("#ai-fallback")).toBeFocused();
  });

  it("says when a list is loading or missing, without a number that would grow", async () => {
    const page = await open("models", { keys: FOUR, hold: ["openrouter"], fail: ["vercel"] }, "writing");
    await expectBrowser(page.locator('.mb:has-text("OpenRouter") .all')).toHaveText("Loading models\u2026");
    await expectBrowser(page.locator('.mb:has-text("Vercel") .all')).toHaveText(["List unavailable", "Try again"]);
    await expectBrowser(page.locator('[data-action="toggle-models"]')).toHaveText("Browse all");
    await expectBrowser(page.locator('.mb:has-text("OpenRouter") .m')).toHaveCount(2);
  });

  it("leads on from a tab no connected provider serves", async () => {
    const page = await open("models", { keys: ["soniox"] }, "writing");
    await expectBrowser(page.locator(".empty b")).toHaveText("No Writing models yet");
    await page.locator('[data-action="add-provider"]').click();
    expect((await names(page, ".morep"))[0]).toBe("OpenRouter");
  });

  it("keeps still when the person asked for less motion", async () => {
    const page = await open("models", { keys: FOUR, hold: ["openrouter"], reducedMotion: true }, "writing");
    const spinner = page.locator(".all.wait .spin").first();
    await expectBrowser(spinner).toBeVisible();
    expect(await spinner.evaluate((item) => getComputedStyle(item).animationName)).toBe("none");
  });
});
