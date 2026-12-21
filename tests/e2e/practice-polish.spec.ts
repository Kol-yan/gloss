import type { Page } from "@playwright/test";
import { expect, saveExpression, test } from "./fixtures";

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;

interface Box { x: number; y: number; width: number; height: number }

async function boxes(page: Page, selector: string): Promise<Box[]> {
  return page.locator(selector).evaluateAll((elements) => elements.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + window.scrollX, y: y + window.scrollY, width, height };
  }));
}

// The end of a round lists every word: no row is clipped, none overlaps the
// next, the list does not scroll inside itself, and the three columns line up.
for (const viewport of VIEWPORTS) {
  for (const [fixture, count] of [["end", 8], ["end-long", 12]] as const) {
    test(`round end shows all ${count} words without clipping, ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`/practice?fixture=${fixture}`);
      await expect(page.getByLabel("Practice complete")).toBeVisible();
      const list = page.locator(".practice-summary-list");
      await expect(list).toBeVisible();
      await expect(page.locator(".practice-summary-item")).toHaveCount(count);

      // The list never scrolls on its own and never hides a row.
      const metrics = await list.evaluate((element) => ({
        scrollable: element.scrollHeight > element.clientHeight + 1,
        overflowY: getComputedStyle(element).overflowY,
        maxHeight: getComputedStyle(element).maxHeight,
      }));
      expect(metrics.scrollable).toBe(false);
      expect(metrics.overflowY).toBe("visible");
      expect(metrics.maxHeight).toBe("none");

      const rows = await boxes(page, ".practice-summary-item");
      for (const [index, row] of rows.entries()) {
        expect(row.height, `row ${index} has a height`).toBeGreaterThan(16);
        if (index > 0) {
          const previous = rows[index - 1];
          expect(row.y, `row ${index} starts below row ${index - 1}`).toBeGreaterThanOrEqual(previous.y + previous.height - 0.5);
        }
      }
      // Every row lies inside the summary section and the page width.
      const section = (await boxes(page, ".practice-summary"))[0];
      for (const row of rows) {
        expect(row.y).toBeGreaterThanOrEqual(section.y - 0.5);
        expect(row.y + row.height).toBeLessThanOrEqual(section.y + section.height + 0.5);
        expect(row.x + row.width).toBeLessThanOrEqual(viewport.width + 0.5);
      }
      // Normal spacing between "You spent ... minutes" and the first row.
      const spent = (await boxes(page, "p:has-text('You spent')"))[0];
      expect(rows[0].y - (spent.y + spent.height)).toBeGreaterThanOrEqual(12);
      // The last row clears the note under the list.
      const note = (await boxes(page, ".practice-summary-note"))[0];
      const last = rows[rows.length - 1];
      expect(note.y).toBeGreaterThanOrEqual(last.y + last.height - 0.5);

      if (viewport.name === "desktop") {
        // Three aligned columns: word, move, return time.
        for (const selector of [".practice-summary-word", ".practice-summary-state", ".practice-summary-return"]) {
          const lefts = new Set((await boxes(page, selector)).map((box) => Math.round(box.x)));
          expect(lefts.size, `${selector} shares one left edge`).toBe(1);
        }
      }
      // The footer actions stay reachable after scrolling the page.
      await page.getByRole("button", { name: "Start another round" }).scrollIntoViewIfNeeded();
      await expect(page.getByRole("button", { name: "Start another round" })).toBeInViewport();
    });
  }
}

test("hint and I don't know are visible buttons with a 44px tap area on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/practice?fixture=cloze");
  for (const name of [/^Hint/, "I don't know"]) {
    const button = page.getByRole("button", { name });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(await button.evaluate((element) => parseFloat(getComputedStyle(element).borderTopWidth))).toBeGreaterThanOrEqual(1);
  }
  // The keyboard shortcut for a hint still works.
  await page.keyboard.press("h");
  await expect(page.getByRole("list", { name: "Hints shown" })).toBeVisible();
});

test("the familiarity question explains each option", async ({ page }) => {
  await page.goto("/practice?fixture=familiarity");
  const group = page.getByRole("group", { name: "Choose how familiar this expression was" });
  await expect(group.getByRole("button")).toHaveCount(4);
  await expect(group).toContainText("I can follow it when it appears, but it is still passive.");
  await expect(group).toContainText("It already feels available when I speak or write.");
});

test("recall from context gives the meaning beside the situation, meaning recognition says the instruction once", async ({ page }) => {
  await page.goto("/practice?fixture=context-recall");
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(session.getByText("Write the expression that fits this context.")).toBeVisible();
  await expect(session.getByText("Meaning", { exact: true })).toBeVisible();
  await expect(session.getByText("Change to fit a new situation")).toBeVisible();

  await page.goto("/practice?fixture=meaning-recognition");
  await expect(session.getByText(/highlighted expression/)).toHaveCount(1);
});

test("my words shows the frequency label, no empty fields and the row moves with undo", async ({ editor, page }) => {
  await saveExpression(editor);
  await page.goto("/expressions");
  const words = page.getByRole("list", { name: "Your words" });
  const row = words.getByRole("listitem").filter({ hasText: "resolve" });
  // A common word carries no frequency label; only Uncommon and Rare do.
  await expect(row).not.toContainText("Common");
  await expect(row.getByText("Ready to use")).toBeVisible();

  await row.getByRole("button", { name: "resolve", exact: true }).click();
  const details = row.locator("[id^='word-details-']");
  await expect(details).toBeVisible();
  await expect(details).not.toContainText("Not available yet.");
  // A word saved as "known but unused" starts as Ready: it can go back to learning, or be hidden.
  await expect(row.getByText("Ready to use")).toBeVisible();
  await expect(details.getByRole("button", { name: "Mark as known" })).toHaveCount(0);
  await details.getByRole("button", { name: "Move back to learning" }).click();
  await expect(row.getByText("Learning", { exact: true })).toBeVisible();
  const notice = page.getByRole("status").filter({ hasText: "moved back to learning" });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(row.getByText("Ready to use")).toBeVisible();
  await details.getByRole("button", { name: "Move back to learning" }).click();
  await expect(row.getByText("Learning", { exact: true })).toBeVisible();
  await row.locator("[id^='word-details-']").getByRole("button", { name: "Mark as known" }).click();
  await expect(row.getByText("Ready to use")).toBeVisible();

  await row.locator("[id^='word-details-']").getByRole("button", { name: "Hide" }).click();
  await expect(words.getByRole("listitem").filter({ hasText: "resolve" })).toHaveCount(0);
  await page.getByRole("button", { name: "Hidden", exact: true }).click();
  const hiddenRow = words.getByRole("listitem").filter({ hasText: "resolve" });
  await hiddenRow.getByRole("button", { name: "resolve", exact: true }).click();
  await hiddenRow.locator("[id^='word-details-']").getByRole("button", { name: "Move back to learning" }).click();
  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect(words.getByRole("listitem").filter({ hasText: "resolve" })).toBeVisible();
});

async function moveToHiddenWithToast(page: Page) {
  const words = page.getByRole("list", { name: "Your words" });
  const row = words.getByRole("listitem").filter({ hasText: "resolve" });
  await row.getByRole("button", { name: "resolve", exact: true }).click();
  await row.locator("[id^='word-details-']").getByRole("button", { name: "Hide" }).click();
  const notice = page.getByRole("status").filter({ hasText: "hidden from practice" });
  await expect(notice).toBeVisible();
  return { notice, words };
}

test("the move notice leaves by itself and stays while hovered or focused", async ({ editor, page }) => {
  await saveExpression(editor);
  await page.clock.install();
  await page.goto("/expressions");
  const { notice } = await moveToHiddenWithToast(page);
  await notice.hover();
  await page.clock.runFor(15_000);
  await expect(notice).toBeVisible();
  await page.mouse.move(0, 0);
  await page.clock.runFor(7_000);
  await expect(notice).toHaveCount(0);
});

test("a failed Undo says so plainly and Try again puts the word back", async ({ editor, page }) => {
  await saveExpression(editor);
  await page.goto("/expressions");
  const { notice, words } = await moveToHiddenWithToast(page);
  let failing = true;
  await page.route("**/api/words/*/undo", (route) => failing
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "server_error" }) })
    : route.continue());
  await notice.getByRole("button", { name: "Undo" }).click();
  const failed = page.getByRole("status").filter({ hasText: "We couldn't move" });
  await expect(failed).toBeVisible();
  await expect(failed).not.toContainText(/500|error|undefined/i);
  failing = false;
  await failed.getByRole("button", { name: "Try again" }).click();
  await expect(words.getByRole("listitem").filter({ hasText: "resolve" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Hidden", exact: true })).toBeVisible();
  await expect(words.getByText("Ready to use")).toBeVisible();
});

test.describe("keyboard shortcut line", () => {
  test("desktop keeps numbers on the options, not a long help line", async ({ page }) => {
    await page.goto("/practice?fixture=cloze");
    await expect(page.locator(".practice-session-keyboard-help")).toBeHidden();
    await expect(page.getByRole("radio").first()).toBeVisible();
  });

  test.describe("touch screen", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
    test("phone hides it", async ({ page }) => {
      await page.goto("/practice?fixture=cloze");
      await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
      await expect(page.locator(".practice-session-keyboard-help")).toBeHidden();
    });
  });
});

test("round end on a wide screen stays one narrow block", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/practice?fixture=end-long");
  const width = await page.locator(".practice-summary").evaluate((element) => element.getBoundingClientRect().width);
  expect(width).toBeLessThanOrEqual(34 * 16 + 1);
  await expect(page.locator(".practice-summary-return").filter({ hasText: "No schedule change" })).toHaveCount(0);
  await expect(page.locator(".practice-summary-return").filter({ hasText: "same as before" })).toHaveCount(1);
});
