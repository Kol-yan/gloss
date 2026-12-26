import type { Page } from "@playwright/test";
import { expect, saveExpression, test } from "./fixtures";

const REASON_BUTTON = "Why this word now?";
const FIXTURE_REASON = "You know this word but have not used it on your own yet. It is a common English word.";

test.use({ hasTouch: true });

async function bubbleBox(page: Page) {
  return page.getByRole("tooltip").boundingBox();
}

test("practice answer card explains why the word is offered now", async ({ page }) => {
  await page.goto("/practice?fixture=correct");
  const session = page.getByRole("region", { name: "Practice session" });
  const control = session.getByRole("button", { name: REASON_BUTTON });
  // The open bubble portals into document.body, outside the session region.
  const bubble = page.getByRole("tooltip");
  await expect(control).toBeVisible();
  await expect(control).toHaveAttribute("aria-expanded", "false");
  // Closed: the bubble is not mounted at all.
  await expect(bubble).toHaveCount(0);

  // Hover reveals the reason; moving away hides it again.
  await control.hover();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await expect(bubble).toBeVisible();
  await expect(bubble).toContainText(FIXTURE_REASON);
  // Geometry alone reports a tooltip behind the full-screen practice as visible.
  // Enable hit testing briefly to check the actual painted layer, then restore it.
  expect(await bubble.evaluate((element) => {
    const previous = element.style.pointerEvents;
    element.style.pointerEvents = "auto";
    const box = element.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    element.style.pointerEvents = previous;
    return top === element || element.contains(top);
  })).toBe(true);
  await page.mouse.move(4, 4);
  await expect(bubble).toHaveCount(0);

  // Focus reveals it too.
  await control.focus();
  await expect(bubble).toBeVisible();

  // A click pins the popover open; a second click closes it.
  await control.click();
  await page.mouse.move(4, 4);
  await expect(bubble).toBeVisible();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await control.click();
  await expect(bubble).toHaveCount(0);

  // Escape closes and keeps focus without reopening: blur first so the next
  // focus is a real focus event, then check the guarded close.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await control.focus();
  await expect(bubble).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bubble).toHaveCount(0);
  await expect(control).toHaveAttribute("aria-expanded", "false");
  await expect(control).toBeFocused();

  // A click outside a pinned popover closes it too.
  await control.click();
  await expect(bubble).toBeVisible();
  await page.locator("body").click({ position: { x: 4, y: 4 } });
  await expect(bubble).toHaveCount(0);

  // Enter on the control toggles the reason and never advances the session.
  await control.focus();
  await page.keyboard.press("Enter");
  await expect(bubble).toBeVisible();
  await expect(session.getByRole("status").filter({ hasText: /^Correct$/ })).toBeVisible();
  await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(bubble).toHaveCount(0);
  await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();
});

test("my words shows the reason sign after the word without opening the row", async ({ editor, page }) => {
  await saveExpression(editor);

  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  const words = page.getByRole("list", { name: "Your words" });
  const row = words.getByRole("listitem").filter({ has: page.getByRole("button", { name: "resolve", exact: true }) });
  const control = row.getByRole("button", { name: REASON_BUTTON });
  // The sign is visible while the row is collapsed, right after the word.
  await expect(control).toBeVisible();
  const wordButton = row.getByRole("button", { name: "resolve", exact: true });
  await expect(wordButton).toHaveAttribute("aria-expanded", "false");
  const wordBox = await wordButton.boundingBox();
  const signBox = await control.boundingBox();
  expect(wordBox && signBox && signBox.x >= wordBox.x + wordBox.width - 1).toBe(true);
  expect(Math.abs((signBox!.y + signBox!.height / 2) - (wordBox!.y + wordBox!.height / 2))).toBeLessThan(wordBox!.height);
  await control.hover();
  const bubble = page.getByRole("tooltip");
  await expect(bubble).toBeVisible();
  await expect(await bubble.innerText()).not.toBe("");
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await control.click();
  await page.mouse.move(4, 4);
  await expect(bubble).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bubble).toHaveCount(0);
});

test("reason popover stays inside a phone viewport at both edges", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto("/practice?fixture=correct");
  const session = page.getByRole("region", { name: "Practice session" });
  const control = session.getByRole("button", { name: REASON_BUTTON });
  await control.tap();
  const bubble = page.getByRole("tooltip");
  await expect(bubble).toBeVisible();
  const box = await bubbleBox(page);
  expect(box, "practice bubble box").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);

  // Shrinking the viewport repositions the open popover inside it.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(bubble).toBeVisible();
  await page.setViewportSize({ width: 360, height: 740 });
  // The bubble repositions on resize through a state update, so poll the
  // geometry until the new placement lands instead of reading it once.
  await expect.poll(async () => {
    const resized = await bubbleBox(page);
    return resized !== null && resized.x >= 0 && resized.x + resized.width <= 360;
  }, { message: "resized bubble should settle inside the 360px viewport" }).toBe(true);
  await page.keyboard.press("Escape");
});

test("reason popover stays inside a phone viewport in my words", async ({ editor, page }) => {
  await saveExpression(editor);
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto("/expressions");
  // The order of the starter words differs from learner to learner.
  const control = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /^resolve\b/ }) }).getByRole("button", { name: REASON_BUTTON });
  await control.tap();
  const bubble = page.getByRole("tooltip");
  await expect(bubble).toBeVisible();
  const box = await bubbleBox(page);
  expect(box, "my words bubble box").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});
