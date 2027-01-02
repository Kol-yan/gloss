import { chromium, expect as expectBrowser, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GEMMA, macModels, moving, QWEN, ready, type MacSetup } from "./mac-models-fixture";
import { startScreens, type Screen, type Setup } from "./provider-screens-harness";

// The models on this Mac in the settings window: what each click asks of the
// engine, and that no state moves anything on the page.

async function canLaunchChromium(): Promise<boolean> {
  try { await (await chromium.launch()).close(); return true; } catch { return false; }
}

const CLOUD: Setup = { keys: ["openrouter", "groq"], choose: { writing: { primary: "groq|openai/gpt-oss-120b" } } };
const HALF = 1_400_000_000;
const away = { path: "/Studio SSD/gloss models", name: "gloss models", volumeName: "Studio SSD", isDefault: false,
  state: "disconnected" as const, message: "Studio SSD is not connected.", freeBytes: null };
const unavailable = { download: { state: "unavailable" as const, bytes: 0 } };
const at = (state: "downloading" | "checking" | "paused", bytes = HALF): MacSetup => ({ qwen: { download: { state, bytes } } });
const failed = (error: "interrupted" | "integrity" | "storage" | "not-enough-space", bytes = HALF): MacSetup =>
  ({ qwen: { download: { state: "error", error, bytes, message: "The engine says why in one longer sentence." } } });

const STATES: Record<string, MacSetup> = {
  missing: {},
  "just started": at("downloading", 48_300_000),
  downloading: at("downloading"),
  "almost there": at("downloading", 3_000_000_000),
  checking: at("checking"),
  "paused at the start": at("paused", 48_300_000),
  paused: at("paused"),
  "interrupted at the start": failed("interrupted", 999_999_999),
  interrupted: failed("interrupted"),
  "never started": failed("interrupted", 0),
  damaged: failed("integrity", 0),
  "cannot save": failed("storage"),
  "disk full": failed("not-enough-space"),
  "no space": { qwen: { canDownload: false } },
  warning: { qwen: { warning: "May slow down this Mac" } },
  ready: { qwen: ready() },
  chosen: { qwen: { selected: true, ...ready() } },
  slow: { qwen: { selected: true, slowHere: true, ...ready() } },
  stopped: { qwen: { selected: true, stopped: true, ...ready() } },
  "disk away": { qwen: { selected: true, ...unavailable }, gemma: unavailable, folder: away },
  moving: { qwen: { selected: true, ...ready() }, change: { state: "copying", bytes: HALF } },
};

describe.runIf(await canLaunchChromium())("Models on this Mac in headless Chromium", { timeout: 60_000 }, () => {
  let screens: Awaited<ReturnType<typeof startScreens>>;
  const opened: Screen[] = [];
  beforeAll(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    screens = await startScreens();
  }, 60_000);
  afterEach(async () => { for (const screen of opened.splice(0)) await screen.close(); });
  afterAll(async () => { await screens?.stop(); });

  async function open(section: "models" | "step", setup: Setup): Promise<Screen> {
    const screen = await screens.open({ ...setup, ...(section === "step" ? { firstLaunch: true } : {}) });
    opened.push(screen);
    const { page } = screen;
    page.setDefaultTimeout(8000);
    if (section === "models") {
      await page.locator('[data-nav="models"]').click();
      await page.locator('[data-task="writing"]').click();
    }
    await page.locator("[data-mac-model]").first().waitFor();
    await expectBrowser(page.locator(".all.wait")).toHaveCount(0);
    return screen;
  }

  // The window asks the engine again when it becomes active.
  async function become(screen: Screen, setup: MacSetup) {
    const { page } = screen;
    screen.mac.view = macModels(setup);
    const answered = page.evaluate(() => (window as unknown as { __asked: number }).__asked);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction((before) => (window as unknown as { __asked: number }).__asked > before, await answered);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  }

  const asked = (page: Page) => page.evaluate(() => (window as unknown as { __asked: number }).__asked);
  const row = (page: Page, id = QWEN) => page.locator(`[data-mac-model="${id}"]`);

  // Left, top, width and height of everything that has to stay in its place.
  const measure = (page: Page, storageMoves = false) => page.evaluate((moves) => {
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height].map((value) => Math.round(value * 10) / 10).join(" ");
    };
    const found: Record<string, string> = {};
    const add = (name: string, selector: string) => {
      document.querySelectorAll(selector).forEach((element, index) => { found[`${name} ${index + 1}`] = box(element); });
    };
    add("card", ".model-card, .setup-mac");
    add("row", "[data-mac-model]");
    add("name", ".lo-name .mname-text, .setup-mac b");
    add("tag", ".lo-name .rec");
    add("line", ".lo-line");
    if (!moves) add("storage", ".stor");
    add("place of the button", ".lo-act");
    add("below", ".onb > .card:not(.setup-mac), .onb-foot, .fallback-section, .htab");
    for (const item of document.querySelectorAll<HTMLElement>("[data-mac-model]")) {
      const button = item.querySelector(".lo-act .btn");
      // The same measures whichever label it has, and inside its own place.
      if (button && box(button).split(" ")[2] !== box(item.querySelector(".lo-act")!).split(" ")[2]) found[`button of ${item.dataset.macModel}`] = box(button);
      const text = item.getBoundingClientRect();
      const bar = item.querySelector(".load-bar")?.getBoundingClientRect();
      if (bar && (bar.bottom > text.bottom || bar.top < item.querySelector(".lo-line")!.getBoundingClientRect().bottom - 1)) found["bar outside its place"] = "yes";
    }
    return found;
  }, storageMoves);

  // The label may only be cut where the engine's own long sentence stands.
  const cutWords = (page: Page) => page.locator("[data-mac-model] .note").evaluateAll((notes) => notes
    .flatMap((note) => [note, ...note.querySelectorAll(".bad > span")]).filter((item) => item.scrollWidth > item.clientWidth + 1).map((item) => item.textContent));

  for (const [where, setup] of [["models", CLOUD], ["models", {}], ["step", {}]] as const) {
    for (const look of [{ width: 860 }, { width: 860, dark: true }, { width: 640 }]) {
      const name = `${where === "step" ? "the first setup" : setup === CLOUD ? "Models beside providers" : "Models without a key"}, ${look.width} px${"dark" in look ? ", dark" : ""}`;
      it(`moves nothing from state to state: ${name}`, async () => {
        const screen = await open(where, { ...setup, ...look, height: 900, mac: {} });
        const { page } = screen;
        const first = await measure(page);
        const buttons = new Map<string, string>();
        expect(Object.keys(first).filter((key) => key.startsWith("storage"))).toHaveLength(1);
        for (const [state, mac] of Object.entries(STATES)) {
          await become(screen, mac);
          // "Moving… 32%" is longer than "Storage…"; it still stands in its place.
          const now = await measure(page, state === "moving");
          const expected = state === "moving" ? Object.fromEntries(Object.entries(first).filter(([key]) => !key.startsWith("storage"))) : first;
          expect(now, state).toEqual(expected);
          expect(await cutWords(page), state).toEqual([]);
          const button = row(page).locator(".lo-act .btn");
          if (await button.count()) buttons.set(await button.innerText(), JSON.stringify(await button.boundingBox()));
        }
        expect([...buttons.keys()].sort()).toEqual(["Change folder", "Download", "Pause", "Resume", "Try again"]);
        expect(new Set(buttons.values()).size).toBe(1);
      });
    }
  }

  // Where the words of an element stand: a box without height sits on their line.
  const links = (page: Page) => page.locator(".mb").evaluateAll((blocks) => blocks.filter((block) => block.querySelector(".ml")).map((block) => {
    const line = (element: Element) => {
      const probe = document.createElement("span");
      probe.style.display = "inline-block";
      element.append(probe);
      const { bottom } = probe.getBoundingClientRect();
      probe.remove();
      return Math.round(bottom * 10) / 10;
    };
    const link = block.querySelector<HTMLElement>(".ml .all")!;
    const name = block.querySelector<HTMLElement>(".mw b")!;
    const last = [...block.querySelectorAll(".ms .m")].at(-1)!;
    const { fontSize, fontWeight, color, lineHeight } = getComputedStyle(link);
    return {
      models: block.querySelectorAll(".ms .m").length, text: link.textContent, style: [fontSize, fontWeight, color, lineHeight].join(" "),
      aside: Math.round(link.getBoundingClientRect().left - name.getBoundingClientRect().left),
      underName: Math.round(link.getBoundingClientRect().top - name.getBoundingClientRect().bottom),
      belowLink: Math.round(block.querySelector(".ms")!.getBoundingClientRect().top - link.getBoundingClientRect().bottom),
      off: Math.abs(line(link) - line((last.querySelector(".lo-line .note") ?? last.querySelector(".mname-text"))!)),
    };
  }));

  it("puts the link of every block on the line of its last model, or under the name", async () => {
    const screen = await open("models", { ...CLOUD, height: 900, choose: { writing: { primary: "openrouter|openai/gpt-oss-20b" } }, mac: {} });
    const { page } = screen;
    const seen = new Set<number>();
    const styles = new Set<string>();
    for (const tab of ["writing", "dictation", "practice", "answers"]) {
      await page.locator(`[data-task="${tab}"]`).click();
      await expectBrowser(page.locator(".all.wait")).toHaveCount(0);
      const blocks = await links(page);
      expect(blocks.some((block) => block.text === "Storage\u2026"), tab).toBe(tab === "writing");
      for (const block of blocks) {
        const where = `${tab}: ${block.text}`;
        seen.add(block.models);
        styles.add(block.style);
        expect(block.aside, where).toBe(0);
        if (block.models === 1) expect(block.underName, where).toBe(0);
        else expect(block.off, where).toBeLessThanOrEqual(0.5);
      }
    }
    expect([...seen].sort()).toEqual([1, 2, 3]);
    expect(styles.size).toBe(1);
  });

  it("stands a link between the name and the models in a narrow window", async () => {
    const { page } = await open("models", { ...CLOUD, width: 640, height: 900, mac: {} });
    const blocks = await links(page);
    expect(blocks.map((block) => block.models)).toEqual([2, 2, 1]);
    for (const block of blocks) {
      expect(block.aside, block.text!).toBe(0);
      // "No key, works offline" is the one more line of this Mac.
      expect(block.underName, block.text!).toBe(block.text === "Storage\u2026" ? 20 : 0);
      expect(block.belowLink, block.text!).toBe(4);
    }
  });

  it("asks the engine for what each button says, and shows its answer in the row", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: {} });
    await row(page).getByRole("button", { name: "Download" }).click();
    await expectBrowser(row(page).getByRole("button", { name: "Pause" })).toBeVisible();
    await expectBrowser(row(page)).toContainText("0 MB of 3 GB");
    // Only numbers move while it loads.
    mac.view.models[0].download = { state: "downloading", bytes: 1_500_000_000 };
    await expectBrowser(row(page)).toContainText("1.5 GB of 3 GB");
    await expectBrowser(row(page, GEMMA).getByRole("button", { name: "Download" })).toBeDisabled();
    await row(page).getByRole("button", { name: "Pause" }).click();
    await expectBrowser(row(page)).toContainText("Paused at 1.5 GB of 3 GB");
    mac.failure = "gloss cannot reach the internet.";
    await row(page).getByRole("button", { name: "Resume" }).click();
    await expectBrowser(row(page)).toContainText("gloss cannot reach the internet");
    expect(mac.actions).toEqual([
      { action: "download", modelId: QWEN }, { action: "pause", modelId: QWEN }, { action: "download", modelId: QWEN },
    ]);
  });

  it("keeps every card and row in its place, whatever is chosen", async () => {
    const screen = await open("models", { ...CLOUD, mac: { gemma: ready() } });
    const { page, mac } = screen;
    const names = () => page.locator(".mb .mw b").allTextContents();
    const before = await names();
    expect(before[0]).toBe("On this Mac");
    await row(page, GEMMA).click();
    await expectBrowser(row(page, GEMMA)).toHaveAttribute("aria-checked", "true");
    expect(mac.selected()).toBe(GEMMA);
    expect(await names()).toEqual(before);
    expect(await page.locator("[data-mac-model]").evaluateAll((rows) => rows.map((item) => (item as HTMLElement).dataset.macModel))).toEqual([QWEN, GEMMA]);
    await page.locator('[data-nav="providers"]').click();
    await page.locator('[data-nav="models"]').click();
    await page.locator('[data-task="writing"]').click();
    await expectBrowser(row(page, GEMMA)).toHaveAttribute("aria-checked", "true");
    await expectBrowser(page.locator("[data-mac-model]").first()).toHaveAttribute("data-mac-model", QWEN);
    expect(await names()).toEqual(before);
    // Back to a provider, and the list of all models offers both kinds.
    await page.locator('.mrow[data-choice="groq|openai/gpt-oss-120b"]').click();
    await expectBrowser(page.locator('.mrow[data-choice="groq|openai/gpt-oss-120b"]')).toHaveAttribute("aria-checked", "true");
    expect(mac.selected()).toBeNull();
    expect(await names()).toEqual(before);
    await page.locator('[data-action="toggle-models"]').click();
    await expectBrowser(page.locator(".model-list")).toContainText("Download \u00b7 3 GB");
  });

  it("names these models only where they work", async () => {
    const { page } = await open("models", { ...CLOUD, mac: { qwen: { selected: true, ...ready() } } });
    for (const tab of ["dictation", "practice", "answers"]) {
      await page.locator(`[data-task="${tab}"]`).click();
      await expectBrowser(page.locator(`[data-task="${tab}"]`)).toHaveAttribute("aria-selected", "true");
      expect(await page.locator("#ai-root").innerText()).not.toMatch(/On this Mac|Qwen|Storage/);
    }
  });

  it("asks once before it moves models, shows the way and stops when told", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: { qwen: { selected: true, ...ready() } } });
    await page.locator('[data-action="storage"]').click();
    const dialog = page.getByRole("dialog");
    await expectBrowser(dialog).toContainText("Macintosh HD \u203a models");
    expect(await dialog.locator(".logo, .i").count()).toBe(0);
    mac.panel = () => { mac.view.storage!.change = moving({ models: 1, totalBytes: 3_032_091_584 }); };
    await dialog.getByRole("button", { name: "Change" }).click();
    await expectBrowser(dialog).toContainText("Move models to Studio SSD?");
    await expectBrowser(dialog).toContainText("1 model, 3 GB. It keeps working while gloss moves it.");
    await dialog.getByRole("button", { name: "Move" }).click();
    await expectBrowser(dialog).toContainText("Moving to Studio SSD \u00b7 0 MB of 3 GB");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expectBrowser(dialog).toContainText("412 GB free");
    expect(mac.actions.map(({ action }) => action)).toEqual(["move-models", "cancel-move"]);
    // Closing the question is a no.
    await dialog.getByRole("button", { name: "Change" }).click();
    await expectBrowser(dialog).toContainText("Move models to Studio SSD?");
    await page.keyboard.press("Escape");
    await expectBrowser(dialog).toContainText("Macintosh HD \u203a models");
    expect(mac.view.storage!.change).toBeNull();
  });

  it("changes an empty folder at once and offers the way back", async () => {
    const { page, mac } = await open("models", { mac: {} });
    await page.locator('[data-action="storage"]').click();
    const dialog = page.getByRole("dialog");
    mac.panel = () => { Object.assign(mac.view.storage!.folder, { ...away, state: "ready", message: undefined, freeBytes: 900_000_000_000 }); };
    await dialog.getByRole("button", { name: "Change" }).click();
    await expectBrowser(dialog).toContainText("Studio SSD \u203a gloss models");
    expect(await dialog.innerText()).not.toMatch(/Move|Downloaded/);
    await dialog.getByRole("button", { name: "Use the default folder" }).click();
    await expectBrowser(dialog).toContainText("Macintosh HD \u203a models");
  });

  it("says what Writing does after a chosen model is deleted, and waits for a yes", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: { qwen: { selected: true, afterDelete: "Writing will use GPT-OSS 120B from Groq instead.", ...ready() } } });
    const remove = async () => {
      await row(page).locator(".dots").click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
    };
    await remove();
    const dialog = page.getByRole("dialog");
    await expectBrowser(dialog).toContainText("Delete Qwen3.5 4B?");
    await expectBrowser(dialog).toContainText("Writing will use GPT-OSS 120B from Groq instead.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expectBrowser(dialog).toHaveCount(0);
    expect(mac.actions).toEqual([]);
    await expectBrowser(row(page).locator(".dots")).toBeFocused();
    await remove();
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expectBrowser(dialog).toHaveCount(0);
    expect(mac.actions).toEqual([{ action: "delete", modelId: QWEN, confirm: true }]);
    await expectBrowser(row(page).getByRole("button", { name: "Download" })).toBeVisible();
  });

  it("offers the folder in the row while the disk is away, without a window over the page", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: STATES["disk away"] });
    await expectBrowser(row(page)).toContainText("Studio SSD is not connected");
    await expectBrowser(page.getByRole("dialog")).toHaveCount(0);
    await expectBrowser(page.locator('[data-nav="models"] .st-dot')).toBeVisible();
    // The page looks again by itself once the disk is back.
    mac.view = macModels({ qwen: { selected: true, ...ready() } });
    await expectBrowser(row(page)).toContainText("More thorough");
    await expectBrowser(page.locator('[data-nav="models"] .st-dot')).toHaveCount(0);
  });

  it("notices by itself that the disk with the models went away and came back", async () => {
    const chosen: MacSetup = { qwen: { selected: true, ...ready() }, folder: { ...away, state: "ready", message: undefined, freeBytes: 900_000_000_000 } };
    const { page, mac } = await open("models", { ...CLOUD, mac: chosen });
    await expectBrowser(row(page)).toContainText("More thorough");
    // Asking again leaves the page alone while nothing changed.
    await row(page).evaluate((element) => { (element as HTMLElement).dataset.same = "yes"; });
    const before = await asked(page);
    await page.waitForFunction((count) => (window as unknown as { __asked: number }).__asked > count, before);
    await expectBrowser(row(page)).toHaveAttribute("data-same", "yes");
    mac.view = macModels(STATES["disk away"]);
    await expectBrowser(row(page)).toContainText("Studio SSD is not connected");
    await expectBrowser(page.locator('[data-nav="models"] .st-dot')).toBeVisible();
    mac.view = macModels(chosen);
    await expectBrowser(row(page)).toContainText("More thorough");
    await expectBrowser(page.locator('[data-nav="models"] .st-dot')).toHaveCount(0);
  });

  it("leaves the disk alone while the window is closed, and looks once it is seen again", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: { qwen: { selected: true, ...ready() }, folder: { ...away, state: "ready", message: undefined } } });
    const see = (hidden: boolean) => page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await see(true);
    await page.waitForTimeout(500);
    const closed = await asked(page);
    await page.waitForTimeout(7_000);
    expect(await asked(page)).toBe(closed);
    mac.view = macModels(STATES["disk away"]);
    await see(false);
    await expectBrowser(row(page)).toContainText("Studio SSD is not connected", { timeout: 1_500 });
  });

  it("does not ask again and again about the default folder", async () => {
    const { page } = await open("models", { ...CLOUD, mac: { qwen: { selected: true, ...ready() } } });
    const before = await asked(page);
    await page.waitForTimeout(7_000);
    expect(await asked(page)).toBe(before);
  });

  it("keeps the time left in its place while the number before it grows", async () => {
    const { page, mac } = await open("models", { ...CLOUD, mac: at("downloading", 2_000_000) });
    const load = (bytes: number) => { mac.view.models[0].download = { state: "downloading", bytes }; };
    // The speed is known after four seconds of progress.
    await page.waitForTimeout(4_200);
    const places = new Set<string>();
    for (const [bytes, text] of [[5_900_000, "5 MB of 3 GB"], [48_300_000, "48 MB of 3 GB"], [999_999_999, "999 MB of 3 GB"],
      [1_000_000_000, "1.0 GB of 3 GB"], [2_040_000_000, "2.0 GB of 3 GB"], [2_900_000_000, "2.9 GB of 3 GB"]] as const) {
      load(bytes);
      await expectBrowser(row(page).locator(".so-far")).toHaveText(text);
      await expectBrowser(row(page).locator(".note")).toContainText(/ \u00b7 \d+ (min|h) left$/);
      places.add(await row(page).locator(".note").evaluate((note) => {
        const time = document.createRange();
        time.selectNodeContents(note.lastChild!);
        const { left, top } = time.getBoundingClientRect();
        return [left, top, note.getBoundingClientRect().height].map((value) => Math.round(value * 10) / 10).join(" ");
      }));
      expect(await cutWords(page), text).toEqual([]);
    }
    expect([...places]).toHaveLength(1);
  });

  it("goes on with the first launch while the model loads", async () => {
    const { page, mac } = await open("step", { mac: {} });
    await expectBrowser(page.locator(".onb h2")).toContainText("Choose how gloss uses AI");
    await expectBrowser(page.locator('[data-action="onb-done"]')).toHaveText("Not now");
    await row(page).getByRole("button", { name: "Download" }).click();
    await expectBrowser(page.locator('[data-action="onb-done"]')).toHaveText("Done");
    await page.locator('[data-action="onb-done"]').click();
    await expectBrowser(page.locator(".onb")).toBeHidden();
    expect(mac.actions).toEqual([{ action: "download", modelId: QWEN }]);
  });

  it("speaks only about keys on a Mac that cannot run these models", async () => {
    const screen = await screens.open({ firstLaunch: true });
    opened.push(screen);
    await expectBrowser(screen.page.locator(".onb h2")).toContainText("Add your API keys");
    expect(await screen.page.locator(".onb").innerText()).not.toMatch(/On this Mac|model on this Mac|offline|Storage/);
  });
});
