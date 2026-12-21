import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { expect, test as baseTest } from "./fixtures";
import { BASE_URL } from "./env";

const test = baseTest.extend<{ practicePage: Page }>({
  practicePage: async ({}, use) => {
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), "gloss-practice-profile-"));
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        viewport: { width: 1280, height: 800 },
      });
      const page = context.pages()[0] ?? await context.newPage();
      // `use` is Playwright's fixture continuation, not a React Hook.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      await use(page);
    } finally {
      try {
        await context?.close();
      } finally {
        await rm(userDataDir, { recursive: true, force: true });
      }
    }
  },
});

function appUrl(route: string): string {
  return new URL(route, BASE_URL).toString();
}

// Every state the practice screen can show without a model or a live session.
// The test-only `/practice?fixture=` entry point renders each one from fixtures.
const FIXTURES = [
  "cloze",
  "meaning-recognition",
  "definition-match",
  "collocation-fill",
  "meaning-to-word",
  "context-recall",
  "example-completion",
  "define-in-own-words",
  "use-in-sentence",
  "hint-1",
  "hint-2",
  "hint-3",
  "no-hints",
  "one-hint",
  "two-hints",
  "correct",
  "sparse-answer",
  "review",
  "new-word",
  "hidden-word",
  "word-of-day",
  "quota-answer",
  "reactions-open",
  "familiarity",
  "model-feedback",
  "loading",
  "first-ready",
  "end",
  "waiting",
  "round-wait",
] as const;

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;

const STATE_TEXT: Record<(typeof FIXTURES)[number], string> = {
  cloze: "Complete the sentence",
  "meaning-recognition": "Meaning in context",
  "definition-match": "Match the definition",
  "collocation-fill": "Complete the phrase",
  "meaning-to-word": "Recall the expression",
  "context-recall": "Recall from context",
  "example-completion": "Complete the example",
  "define-in-own-words": "Explain the expression",
  "use-in-sentence": "Use the expression",
  "hint-1": "Word structure",
  "hint-2": "Common phrases",
  "hint-3": "Compare with",
  "no-hints": "Complete the sentence",
  "one-hint": "Complete the sentence",
  "two-hints": "Complete the sentence",
  correct: "Correct",
  "sparse-answer": "Correct",
  review: "Not quite",
  "new-word": "Correct",
  "hidden-word": "Hidden from practice.",
  "reactions-open": "Correct",
  familiarity: "How well did you know it before today?",
  "model-feedback": "Your explanation captures the main idea.",
  loading: "Opening your next exercise.",
  "first-ready": "Meaning in context",
  end: "6 of 8 answers correct",
  "word-of-day": "Word of the day",
  "quota-answer": "Not checked",
  waiting: "Your next exercise is getting ready.",
  "round-wait": "Practice complete",
};

// Waits for the document, web fonts and two paint frames, so a screenshot never
// catches a half-applied layout or a font swap.
async function waitForSettled(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForLoadState("networkidle");
}

test.describe("practice screen states", () => {
  for (const name of FIXTURES) {
    test(`${name} state renders at desktop and phone widths`, async ({ practicePage: page }, testInfo) => {
      // Plan reports point GLOSS_PRACTICE_SHOTS_DIR at their private shots
      // folder; ordinary E2E runs keep the PNGs in Playwright's output folder.
      const shotsDir = process.env.GLOSS_PRACTICE_SHOTS_DIR ?? testInfo.outputPath("practice-states");
      await mkdir(shotsDir, { recursive: true });

      const session = page.getByRole("region", { name: "Practice session" });

      for (const viewport of VIEWPORTS) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto(appUrl(`/practice?fixture=${name}`));

        await expect(session).toBeVisible();
        await waitForSettled(page);
        const stateText = session.getByText(STATE_TEXT[name], { exact: name !== "model-feedback" });
        await expect(name === "quota-answer" ? stateText.first() : stateText).toBeVisible();
        if (name !== "loading" && name !== "end" && name !== "waiting" && name !== "round-wait") {
          await expect(page.getByRole("link", { name: "Exit practice" })).toHaveAttribute("href", "/");
        }
        if (name === "word-of-day") {
          await expect(session.getByText("At work, describe a delay in one sentence.", { exact: true })).toBeVisible();
          await expect(session.getByRole("textbox", { name: "Write a sentence using the expression." })).toBeVisible();
        }
        if (name === "quota-answer") {
          await expect(session.getByText("Not checked", { exact: true }).first()).toBeVisible();
          await expect(session.getByText("The review schedule stays the same.", { exact: true })).toBeVisible();
          await expect(session).not.toContainText("Review");
          await expect(session).not.toContainText("___");
          await expect(session).not.toContainText("frequency");
        }
        if (name === "meaning-to-word") {
          await expect(session.getByText("Change your approach to fit new information.", { exact: true })).toBeVisible();
          await expect(session.getByRole("textbox", { name: "Your answer" })).toBeVisible();
          await expect(session.getByText("adapt", { exact: true })).toHaveCount(0);
        }
        if (name === "context-recall") {
          await expect(session.getByRole("textbox", { name: "Your answer" })).toBeVisible();
          await expect(session.getByText("The weather changed before the hike, so we packed different clothes.", { exact: true })).toBeVisible();
          await expect(session.getByText("adapt", { exact: true })).toHaveCount(0);
        }
        if (name === "example-completion") {
          await expect(session.getByRole("textbox", { name: "Your answer" })).toBeVisible();
          await expect(session.getByText("Please keep your summary ___ and clear.", { exact: true })).toBeVisible();
          await expect(session.getByText("concise", { exact: true })).toHaveCount(0);
          await expect(session.getByRole("button", { name: "distant", exact: true })).toHaveCount(0);
        }
        if (name === "no-hints") {
          await expect(session.getByRole("button", { name: "Hint" })).toHaveCount(0);
        }
        if (name === "one-hint") {
          await expect(session.getByRole("button", { name: "Hint" })).toBeVisible();
        }
        if (name === "two-hints") {
          await expect(session.getByRole("button", { name: "Hint" })).toBeVisible();
        }
        if (name === "first-ready") {
          await expect(session.getByText("The slow approval became a bottleneck for the team.", { exact: true })).toBeVisible();
        }
        if (name === "sparse-answer") {
          await expect(session.getByText("Translation:", { exact: false })).toHaveCount(0);
          await expect(session.getByRole("button", { name: /Pronounce/ }).first()).toBeVisible();
          await expect(session.getByText("Example", { exact: true })).toHaveCount(0);
          await expect(session.getByText("Call me ___ when you arrive.", { exact: true })).toHaveCount(0);
        }
        if (name === "hint-3") {
          const hints = session.getByRole("list", { name: "Hints shown" });
          await expect(hints.getByText("precise; direct", { exact: true })).toBeVisible();
          await expect(hints.getByText("A point that slows progress", { exact: true })).toHaveCount(0);
        }

        await page.screenshot({
          path: path.join(shotsDir, `practice-${name}-${viewport.name}-${viewport.width}x${viewport.height}.png`),
          animations: "disabled",
        });
      }
    });
  }
});

test("starting another round shows the waiting state while its first task prepares", async ({ practicePage: page }) => {
  const session = page.getByRole("region", { name: "Practice session" });
  await page.goto(appUrl("/practice?fixture=round-wait"));
  await expect(session.getByRole("heading", { name: "6 of 8 answers correct" })).toBeVisible();

  await page.getByRole("button", { name: "Start another round" }).click();

  await expect(session.getByRole("progressbar", { name: "0 of 8 exercises ready" })).toBeVisible();
  await expect(session.getByText("Your next exercise is getting ready.", { exact: true })).toBeVisible();
});

test("does not reuse untrusted browser hints after loading the resumed exercise", async ({ practicePage: page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    window.sessionStorage.setItem("gloss.practice-hints:11111111-1111-4111-8111-111111111111", JSON.stringify({
      version: 1,
      exercises: [{
        exerciseId: "22222222-2222-4222-8222-222222222222",
        hints: [
          { level: 1, text: "Word structure: con- (together) + cise (cut)" },
          { level: 2, text: "Common phrases: a ___ summary; ___ writing" },
          { level: 3, text: "Meaning: Using few words while staying clear" },
        ],
      }],
    }));
  });

  await page.goto(appUrl("/practice?fixture=resume-hints"));
  await waitForSettled(page);
  const session = page.getByRole("region", { name: "Practice session" });
  const hints = session.getByRole("list", { name: "Hints shown" });
  await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
  await expect(hints.locator("li")).toHaveCount(0);
  await expect(session).not.toContainText("Word structure: con- (together) + cise (cut)");

  await page.reload();
  await waitForSettled(page);
  await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
  await expect(hints.locator("li")).toHaveCount(0);
  await expect(session).not.toContainText("a ___ summary; ___ writing");
});

test("Exit practice returns home and leaves the session unfinished", async ({ practicePage: page }) => {
  await page.goto(appUrl("/practice?fixture=meaning-recognition"));
  await waitForSettled(page);
  await page.getByRole("link", { name: "Exit practice" }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("practice keyboard shortcuts select, check, continue, hint and submit free answers", async ({ practicePage: page }) => {
  const session = page.getByRole("region", { name: "Practice session" });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto(appUrl("/practice?fixture=cloze"));
  await waitForSettled(page);
  const choices = session.getByRole("radio");
  for (const [index, key] of ["1", "2", "3", "4"].entries()) {
    await page.keyboard.press(key);
    await expect(choices.nth(index)).toBeChecked();
  }
  await page.keyboard.press("3");
  await expect(choices.nth(2)).toBeChecked();
  await page.keyboard.press("Enter");
  await expect(session.getByText("Correct", { exact: true })).toBeVisible();
  await expect(session.getByRole("button", { name: "Continue" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(session.getByText("Recall the expression", { exact: true })).toBeVisible();

  await page.goto(appUrl("/practice?fixture=cloze"));
  await waitForSettled(page);
  await page.keyboard.press("h");
  await expect(session.getByText("Word structure", { exact: true })).toBeVisible();
  await page.keyboard.press("?");
  await expect(session.getByText("Common phrases", { exact: true })).toBeVisible();
  await page.keyboard.press("h");
  await expect(session.getByText("Compare with", { exact: true })).toBeVisible();

  await page.goto(appUrl("/practice?fixture=correct"));
  await waitForSettled(page);
  await page.keyboard.press("ArrowRight");
  await expect(session.getByText("Complete the phrase", { exact: true })).toBeVisible();

  await page.goto(appUrl("/practice?fixture=define-in-own-words"));
  await waitForSettled(page);
  await session.getByRole("textbox", { name: "Explain this expression in your own words." }).fill("A bottleneck slows the work down");
  await page.keyboard.press("Shift+Enter");
  await expect(session.getByRole("textbox", { name: "Explain this expression in your own words." })).toHaveValue(/A bottleneck slows the work down\n/);
  await page.keyboard.press("Enter");
  await expect(session.getByText("Correct", { exact: true })).toBeVisible();

  await page.goto(appUrl("/practice?fixture=define-in-own-words"));
  await waitForSettled(page);
  await session.getByRole("textbox", { name: "Explain this expression in your own words." }).fill("A bottleneck slows the work down");
  await page.keyboard.press("Meta+Enter");
  await expect(session.getByText("Correct", { exact: true })).toBeVisible();

  await page.goto(appUrl("/practice?fixture=cloze"));
  await waitForSettled(page);
  await session.getByRole("button", { name: "I don't know" }).click();
  await expect(session.getByText("Here’s the answer", { exact: true })).toBeVisible();
  await expect(session.getByText("Not quite", { exact: true })).toBeHidden();
  await expect(session.getByRole("button", { name: "Continue" })).toBeFocused();

  await page.goto(appUrl("/practice?fixture=familiarity"));
  await waitForSettled(page);
  await page.keyboard.press("2");
  await expect(session.getByText("Complete the phrase", { exact: true })).toBeVisible();
});

test("Escape in the review menu returns focus to the menu button, not Exit practice", async ({ practicePage: page }) => {
  const session = page.getByRole("region", { name: "Practice session" });
  await page.goto(appUrl("/practice?fixture=correct"));
  await waitForSettled(page);
  const menuButton = session.getByRole("button", { name: "More actions" });
  await menuButton.click();
  await expect(session.getByRole("menu", { name: "More actions" })).toBeVisible();
  // Immediately after opening, focus is still on the trigger (no ArrowDown yet):
  // Escape must close + keep focus there, not jump to Exit practice.
  await expect(menuButton).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(session.getByRole("menu", { name: "More actions" })).toBeHidden();
  await expect(menuButton).toBeFocused();
  await expect(page.getByRole("link", { name: "Exit practice" })).not.toBeFocused();
  // Reopen and Escape from inside the menu items as well.
  await menuButton.click();
  await expect(session.getByRole("menu", { name: "More actions" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(session.getByRole("menu", { name: "More actions" })).toBeHidden();
  await expect(menuButton).toBeFocused();
  await expect(page.getByRole("link", { name: "Exit practice" })).not.toBeFocused();
});

test("highlighted expressions stay readable in light and dark themes", async ({ practicePage: page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto(appUrl("/practice?fixture=meaning-recognition"));
    const mark = page.locator(".practice-session-hero mark");
    await expect(mark).toHaveText("bottleneck");
    const contrast = await mark.evaluate((element) => {
      const style = getComputedStyle(element);
      const luminance = (color: string) => {
        const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map((value) => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      };
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    expect(contrast, `${colorScheme} highlighted expression contrast`).toBeGreaterThanOrEqual(4.5);
  }
});
