import type { Page } from "@playwright/test";
import { expect, expectNoRawErrorText, test } from "./fixtures";

const RAW = "RAW_RENDER_DETAIL";

// Makes every page component that lists something fail while it is drawn, until
// `repair` is called. No product code knows about it.
async function breakDrawing(page: Page): Promise<void> {
  await page.evaluate((detail) => {
    const state = window as unknown as { repairDrawing?: () => void };
    const { map } = Array.prototype;
    Array.prototype.map = function () { throw new TypeError(detail); };
    state.repairDrawing = () => { Array.prototype.map = map; };
  }, RAW);
}

async function repair(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { repairDrawing: () => void }).repairDrawing());
}

test("an error in the editor offers a retry and keeps the text", async ({ editor }) => {
  const { page, text } = editor;
  await text.fill("I wrote this before it broke.");
  await breakDrawing(page);
  await text.press("End");
  await text.pressSequentially("!");

  const screen = page.getByRole("alert").filter({ hasText: "The editor stopped." });
  await expect(screen).toContainText("Your text is kept in this tab.");
  await expect(screen.getByRole("link", { name: "Go to the start page" })).toHaveAttribute("href", "/");
  expect(await page.content()).not.toContain(RAW);
  await expectNoRawErrorText(page);

  await repair(page);
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect(text).toHaveValue("I wrote this before it broke.!");
});

test("an error in practice offers a retry and the way back to writing", async ({ editor }) => {
  const { page } = editor;
  const menu = page.getByRole("navigation", { name: "Main" });
  const session = page.getByRole("region", { name: "Practice session" });
  // The first visit loads the page's code and prepares a task, so only the
  // drawing fails later.
  await menu.getByRole("link", { name: "Practice" }).click();
  await expect(session.getByRole("button", { name: "I don't know" })).toBeVisible({ timeout: 20_000 });
  await page.goBack();
  await expect(editor.text).toBeEditable();
  await breakDrawing(page);
  await menu.getByRole("link", { name: "Practice" }).click();
  const screen = page.getByRole("alert").filter({ hasText: "Practice stopped." });
  await expect(screen.getByRole("link", { name: "Back to writing" })).toHaveAttribute("href", "/editor");
  await expectNoRawErrorText(page);

  await repair(page);
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect(session).toBeVisible();
});

test("an unknown address says so and links to the start page", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "There is nothing here." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to the start page" })).toBeVisible();
});
