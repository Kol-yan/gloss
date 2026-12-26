import type { Page } from "@playwright/test";
import { expect, finishOnboardingSetup, joinAsNewLearner, saveExpression, test } from "./fixtures";

test("saves a selected expression and lists it", async ({ editor, page }) => {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "My words" }).click();
  // A new learner starts with starter words, so the page lists rows instead of the empty state.
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  await page.goto("/editor");

  await saveExpression(editor);
  // Wait for the first exercise, so leaving the page does not cut its preparation short.
  // Its button reads "Check" for a written task and "Check answer" otherwise.
  await expect(page.getByRole("button", { name: /Check answer|^Check$/ })).toBeVisible();

  // The practice session has no site navigation, so go back to the list directly.
  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  // The row button is named "resolve <stage>"; the pronounce control is named "Pronounce resolve".
  const rowButton = /^resolve\b/;
  const item = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: rowButton }) });
  await expect(item).toHaveCount(1);
  // The meaning and the practice history are in the row's details, which open from the row button.
  await item.getByRole("button", { name: rowButton }).click();
  await expect(item.getByRole("button", { name: rowButton })).toHaveAttribute("aria-expanded", "true");
  await expect(item).toContainText("to find a solution to a problem");
  // Saving a selected word is neither help nor production, so its history
  // starts empty: no "Used with help" entry is recorded for it.
  await expect(item).not.toContainText("Used with help");
  // An unused word has no progress line, and the rule waits behind the "?".
  await expect(item).not.toContainText("Used on your own:");
  const activeRule = page.getByText("A word becomes active after you use it on your own twice, at least three days apart.");
  await expect(activeRule).toHaveCount(0);
  await page.getByRole("button", { name: "How do words become active?" }).click();
  await expect(activeRule).toBeVisible();
});

test("practice these words opens a round of the words in Next up", async ({ page }) => {
  await joinAsNewLearner(page);
  await finishOnboardingSetup(page);
  await page.goto("/expressions");
  const nextUp = page.getByRole("region", { name: "Next up" });
  await expect(nextUp.getByRole("listitem").first()).toBeVisible();
  const listed = await nextUp.getByRole("listitem").count();
  const prepared = page.waitForResponse((response) => response.url().endsWith("/api/practice/sessions") && response.request().method() === "POST");
  await nextUp.getByRole("link", { name: /Practice th(ese words|is word)/ }).click();
  await expect(page).toHaveURL(/\/practice\?expressions=/);
  expect((await (await prepared).json()).total).toBe(listed);
});

test("practice now from my words opens the new practice with that word in the round", async ({ editor, page }) => {
  await saveExpression(editor);

  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  const item = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /^resolve\b/ }) });
  await item.getByRole("button", { name: /^resolve\b/ }).click();
  const practiceNow = item.getByRole("link", { name: "Practice now" });
  await expect(practiceNow).toBeVisible();
  await practiceNow.click();

  // The same address opens the new round-based practice, not a separate screen.
  await expect(page).toHaveURL(/\/practice\?expression=/);
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(session).toBeVisible();
  await expect(session.getByRole("button", { name: /^Check/ })
    .or(session.getByRole("button", { name: "Start recording" }))
    .or(session.getByRole("heading", { name: /\d+ of \d+ correct/ }))).toBeVisible();

  // Walk to the round summary without answering: spoken tasks are skipped,
  // every other task gets "I don't know", and the summary lists each word.
  const summaryHeading = page.getByRole("heading", { name: /\d+ of \d+ correct/ });
  for (let step = 0; step < 24; step += 1) {
    if (await summaryHeading.isVisible().catch(() => false)) break;
    const clickIfShown = async (locator: ReturnType<Page["getByRole"]>) => {
      if (!(await locator.isVisible().catch(() => false))) return false;
      try {
        await locator.click({ timeout: 3_000 });
        return true;
      } catch {
        return false;
      }
    };
    if (await clickIfShown(page.getByRole("radio", { name: /New to me/ }))) continue;
    if (await clickIfShown(session.getByRole("button", { name: "Skip" }))) continue;
    const dontKnow = session.getByRole("button", { name: /don.t know/i });
    if (await dontKnow.isVisible().catch(() => false)) {
      try {
        await dontKnow.click({ timeout: 3_000 });
        await expect(session.getByRole("button", { name: "Continue", exact: true })).toBeVisible({ timeout: 5_000 });
      } catch { /* the screen moved on; the loop re-reads it */ }
      continue;
    }
    if (await clickIfShown(session.getByRole("button", { name: "Continue", exact: true }))) continue;
    await page.waitForTimeout(250);
  }
  await expect(summaryHeading).toBeVisible();
  await expect(session).toContainText("resolve");
});

test("the header keeps one line and the word row stays low on a phone", async ({ page }) => {
  await joinAsNewLearner(page);
  await finishOnboardingSetup(page);
  // The starter words differ from learner to learner, and with a wide system font
  // a phrase such as "on second thought" takes a line more than a single word.
  // The measured row holds a word of the test's own, with a meaning longer than
  // the two lines a row shows.
  expect(await page.evaluate(async () => (await fetch("/api/expressions/capture", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "resolve",
      meaning: "to find a solution to a problem or a disagreement, especially one that has gone on for a long time and that nobody else could settle",
      sentence: "We need to resolve the problem soon.",
      familiarity: "known_unused",
    }),
  })).status)).toBe(200);
  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  const row = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /^resolve\b/ }) });
  await expect(row).toHaveCount(1);
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const header = page.getByRole("banner").first();
    expect((await header.boundingBox())!.height, `header at ${width}`).toBeLessThan(60);
    const settings = (await header.getByRole("link", { name: "Settings" }).boundingBox())!;
    expect(settings.x + settings.width, `Settings at ${width}`).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `page at ${width}`).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  // Three parts: the word with its sound, two lines of meaning, the state.
  expect((await row.boundingBox())!.height).toBeLessThan(135);
});

test("each label of the word line starts over its own zone", async ({ page }) => {
  for (const width of [390, 1280, 1680]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const section = page.getByRole("region", { name: "Turn the words you know into words you use." });
    // The streamed landing can replace its fallback. Read all four positions
    // from one rendered section, with both zones present in that layout.
    await expect.poll(() => section.evaluateAll(([section]) => {
      const [active, zone, passive, heading] = [
        ".wl-labels > div:last-child b", ".wl-zone.is-active", ".wl-labels > div:first-child b", "h2",
      ].map((selector) => section?.querySelector(selector)?.getBoundingClientRect());
      if (!active?.width || !zone?.width || !passive?.width || !heading?.width) return null;
      return {
        activeAligned: active.x >= zone.x && active.x - zone.x < 24,
        passiveAligned: Math.abs(passive.x - heading.x) < 2,
      };
    }), { message: `word line label alignment at ${width}px` }).toEqual({ activeAligned: true, passiveAligned: true });
  }
});
