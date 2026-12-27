import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import { BASE_URL } from "./env";
import { Editor, finishOnboardingSetup, joinAsNewLearner, saveExpression } from "./fixtures";

const PROFILE_ROOT = process.env.GLOSS_E2E_PROFILE_ROOT ?? os.tmpdir();
const SHOTS = process.env.GLOSS_E2E_SHOTS_DIR;

const test = base.extend<{ kPage: Page }>({
  kPage: async ({}, use) => {
    await mkdir(PROFILE_ROOT, { recursive: true });
    const profile = await mkdtemp(path.join(PROFILE_ROOT, "gloss-keyboard-profile-"));
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(profile, {
        headless: true,
        viewport: { width: 1280, height: 800 },
        baseURL: BASE_URL,
      });
      const page = context.pages()[0] ?? await context.newPage();
      // `use` is Playwright's fixture continuation, not a React Hook.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      await use(page);
    } finally {
      try {
        await context?.close();
      } finally {
        await rm(profile, { recursive: true, force: true });
      }
    }
  },
});

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `web-${name}.png`), animations: "disabled" });
}

async function tabUntil(page: Page, target: ReturnType<Page["getByRole"]>, limit = 80): Promise<void> {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  for (let index = 0; index < limit; index += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => document.activeElement === element)) return;
  }
  throw new Error("The expected control was not reached with Tab");
}

// Accessible names of the stops between the focused control and the target.
async function tabOrderTo(page: Page, target: ReturnType<Page["getByRole"]>, limit = 30): Promise<string[]> {
  const names: string[] = [];
  for (let index = 0; index < limit; index += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => document.activeElement === element)) return names;
    names.push(await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim() ?? ""));
  }
  throw new Error("The expected control was not reached with Tab");
}

async function expectVisibleFocusRing(target: ReturnType<Page["getByRole"]>): Promise<void> {
  const ring = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor };
  });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBe("2px");
  expect(ring.color).not.toBe("rgba(0, 0, 0, 0)");
}

async function waitForPracticeHydration(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await expect.poll(async () => page.locator('[aria-label="Practice session"]').evaluate((element) =>
    Object.keys(element).some((key) => key.startsWith("__reactFiber$")),
  )).toBe(true);
}

test("Settings keyboard dialog, language controls, and status stay usable", async ({ kPage: page }) => {
  await joinAsNewLearner(page);
  await page.goto("/settings");
  const forget = page.getByRole("button", { name: "Forget my texts", exact: true });
  const dialog = page.getByRole("dialog", { name: "Forget my texts?" });

  for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await tabUntil(page, forget);
      await expectVisibleFocusRing(forget);
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const confirm = dialog.getByRole("button", { name: "Forget my texts", exact: true });
      await expect(cancel).toBeFocused();
      await expectVisibleFocusRing(cancel);
      await page.keyboard.press("Tab");
      await expect(confirm).toBeFocused();
      // The native modal keeps the page behind it inert; Shift+Tab steps back.
      await page.keyboard.press("Shift+Tab");
      await expect(cancel).toBeFocused();
      await shot(page, `settings-forget-dialog-${viewport.name}-${theme}`);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(forget).toBeFocused();
    }
  }

  const languages = page.getByRole("region", { name: "Languages to check" });
  const addLanguage = languages.getByRole("combobox", { name: "Add a language to check" });
  await addLanguage.selectOption("fr");
  await expect(languages.getByRole("button", { name: "Remove French" })).toBeVisible();
  const translation = page.getByRole("region", { name: "Translation language" });
  await translation.getByRole("combobox", { name: "Your language" }).selectOption("none");
  await translation.getByRole("button", { name: "Save language" }).click();
  await expect(translation.getByRole("status")).toHaveText("Your practice language is saved.");
});

test("My words uses one tab stop per active tab and one per word row", async ({ kPage: page }) => {
  await joinAsNewLearner(page);
  await finishOnboardingSetup(page);
  const saved = await page.evaluate(async () => {
    const response = await fetch("/api/expressions/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "keyboardprobe",
        meaning: "a word used to check keyboard access",
        sentence: "The keyboardprobe helped us check the page.",
        familiarity: "known_unused",
      }),
    });
    return response.status;
  });
  expect(saved).toBe(200);
  await page.goto("/expressions");
  const tabs = page.getByRole("tablist", { name: "My words" });
  const words = tabs.getByRole("tab", { name: "Words" });
  const grammar = tabs.getByRole("tab", { name: "Grammar" });
  const search = page.getByRole("searchbox", { name: "Search words" });
  await expect(words).toHaveAttribute("tabindex", "0");
  await expect(grammar).toHaveAttribute("tabindex", "-1");
  await words.focus();
  const order = await tabOrderTo(page, search);
  expect(order).not.toContain("Grammar");
  expect(order).toContain("Practice these words");
  await words.focus();
  await page.keyboard.press("ArrowRight");
  await expect(grammar).toBeFocused();
  await expect(grammar).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(words).toBeFocused();

  const row = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /^keyboardprobe\b/ }) });
  const title = row.getByRole("button", { name: /^keyboardprobe\b/ });
  // The status beside the word is its description, not a second Tab stop.
  await expect(title).toHaveAccessibleDescription(/\S/);
  await expect(row.getByRole("button", { name: /details/i })).toHaveCount(0);
  await tabUntil(page, title);
  await page.keyboard.press("Enter");
  await expect(title).toHaveAttribute("aria-expanded", "true");
  await expect(title).toBeFocused();
  await expect(row.getByRole("region", { name: "keyboardprobe" })).toContainText("a word used to check keyboard access");

  for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await tabUntil(page, title);
      await expectVisibleFocusRing(title);
      await shot(page, `my-words-details-${viewport.name}-${theme}`);
    }
  }
});

test("Practice roving radios and delayed answer respect keyboard focus ownership", async ({ kPage: page }) => {
  await page.goto(new URL("/practice?fixture=familiarity", BASE_URL).toString());
  await waitForPracticeHydration(page);
  const session = page.getByRole("region", { name: "Practice session" });
  const group = session.getByRole("radiogroup", { name: "How well did you know it" });
  const radios = group.getByRole("radio");
  await expect(radios.first()).toHaveAttribute("tabindex", "0");
  await expect(radios.nth(1)).toHaveAttribute("tabindex", "-1");
  await radios.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(radios.nth(1)).toBeFocused();
  await expect(radios.nth(1)).toBeChecked();
  for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expectVisibleFocusRing(radios.nth(1));
      await shot(page, `practice-familiarity-radio-${viewport.name}-${theme}`);
    }
  }
  await page.keyboard.press("Tab");
  await expect(radios.nth(1)).not.toBeFocused();

  await page.goto(new URL("/practice?fixture=cloze", BASE_URL).toString());
  await waitForPracticeHydration(page);
  const choices = session.getByRole("radio");
  await page.keyboard.press("1");
  await expect(choices.first()).toBeChecked();
  await page.keyboard.press("Enter");
  const continueButton = session.getByRole("button", { name: "Continue", exact: true });
  await expect(continueButton).toBeFocused();
  for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expectVisibleFocusRing(continueButton);
      await shot(page, `practice-answer-continue-${viewport.name}-${theme}`);
    }
  }

  // The answer keys still work from another control of the task.
  await page.goto(new URL("/practice?fixture=cloze", BASE_URL).toString());
  await waitForPracticeHydration(page);
  await session.getByRole("button", { name: "I don't know" }).focus();
  await page.keyboard.press("2");
  await expect(choices.nth(1)).toBeFocused();
  // Enter held down stops at the review instead of running past it.
  await page.keyboard.down("Enter");
  await expect(continueButton).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await expect(continueButton).toBeFocused();
  await page.keyboard.up("Enter");

  // On arrival a written answer has the caret at once.
  await page.goto(new URL("/practice?fixture=context-recall", BASE_URL).toString());
  await expect(session.getByRole("textbox").first()).toBeFocused();

  await joinAsNewLearner(page);
  await finishOnboardingSetup(page);
  await saveExpression(new Editor(page));
  const check = page.getByRole("button", { name: /^Check answer$|^Check$/ });
  const answerRadios = session.getByRole("radio");
  if (await answerRadios.count()) await answerRadios.first().click();
  else {
    const answerField = session.getByRole("textbox").first();
    await answerField.fill("a clear answer");
  }

  let replyArrived!: () => void;
  const waiting = new Promise<void>((resolve) => { replyArrived = resolve; });
  let releaseReply!: () => void;
  const replyGate = new Promise<void>((resolve) => { releaseReply = resolve; });
  await page.route("**/api/practice/sessions/*/answers", async (route) => {
    const response = await route.fetch();
    replyArrived();
    await replyGate;
    await route.fulfill({ response });
  });
  try {
    await check.click();
    await waiting;
    const exit = page.getByRole("link", { name: "Exit practice" });
    await exit.focus();
    await expect(exit).toBeFocused();
    releaseReply();
    await expect(session.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
    await expect(exit).toBeFocused();
  } finally {
    releaseReply();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("Editor suggestion sheet traps only on phone and returns focus on Escape", async ({ kPage: page }) => {
  await joinAsNewLearner(page);
  const editor = new Editor(page);
  await editor.write("somthing");
  const suggestionsButton = page.getByRole("button", { name: /^\d+ suggestions?$/ });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(suggestionsButton).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    if (!(await suggestionsButton.evaluate((element) => document.activeElement === element))) {
      await tabUntil(page, suggestionsButton);
    }
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Suggestions" });
    const close = dialog.getByRole("button", { name: "Close suggestions" });
    await expect(dialog).toBeVisible();
    await expect(close).toBeFocused();
    await expectVisibleFocusRing(close);
    await close.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Control+Escape");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Apply: somthing to something" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[role="dialog"][aria-label="Suggestions"]') !== null)).toBe(true);
    await shot(page, `editor-suggestions-sheet-phone-${theme}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(suggestionsButton).toBeFocused();
  }

  // Widening the window turns an open sheet into the plain column beside the
  // text, and the keyboard is no longer held in it.
  await suggestionsButton.click();
  await expect(page.getByRole("dialog", { name: "Suggestions" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  const column = page.getByRole("complementary", { name: "Suggestions" });
  await expect(column).toBeVisible();
  const close = column.getByRole("button", { name: "Close suggestions" });
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  expect(await column.evaluate((element) => element.contains(document.activeElement))).toBe(false);
  await close.click();

  for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await editor.text.click();
      await editor.text.press("ArrowLeft");
      await editor.text.press("Alt+Enter");
      const popover = page.getByRole("dialog", { name: "Review suggestion" });
      const apply = popover.getByRole("button", { name: /^Apply:/ });
      await expect(apply).toBeFocused();
      await expectVisibleFocusRing(apply);
      await shot(page, `editor-inline-suggestion-${viewport.name}-${theme}`);
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await expect(editor.text).toBeFocused();
    }
  }
});
