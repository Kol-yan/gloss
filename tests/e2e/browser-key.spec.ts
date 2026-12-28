import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { finishOnboardingSetup, SAMPLE_TEXT } from "./fixtures";

// A visitor pastes their own key on the website. The simulated provider answers
// for it, so this proves the path from the field to the model call.
const KEY = ["sk", "or", "v1", "visitor-browser-key-example"].join("-");

// Set GLOSS_E2E_SCREENSHOTS to a folder to keep pictures of every state.
async function shot(page: Page, name: string): Promise<void> {
  const directory = process.env.GLOSS_E2E_SCREENSHOTS?.trim();
  if (!directory) return;
  for (const [label, width, height] of [["desktop", 1280, 800], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(directory, `W-${name}-${label}.png`), fullPage: name.startsWith("settings") });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test("a key pasted on the website runs checks and practice, and is told apart from a bad or missing one", async ({ page }) => {
  test.setTimeout(90_000);
  const keysSent = new Map<string, string | undefined>();
  page.on("request", (request) => keysSent.set(new URL(request.url()).pathname, request.headers()["x-gloss-provider-key"]));

  await page.goto("/settings");
  await page.getByLabel("Provider key").fill(KEY);
  await page.getByRole("button", { name: /my key|this key/ }).click();
  await expect(page.getByText("Your provider key is ready in this browser.")).toBeVisible();
  await shot(page, "settings-key-ready");

  await page.goto("/editor");
  const text = page.getByRole("textbox", { name: "Your text" });
  await text.fill(SAMPLE_TEXT);
  await page.getByRole("button", { name: "Check with AI" }).click();
  await expect(page.getByRole("button", { name: /^Apply: recieve to / }).first()).toBeVisible();
  expect(keysSent.get("/api/proofread")).toBe(KEY);
  expect(keysSent.get("/api/me")).toBeUndefined();
  await shot(page, "editor-checked-with-browser-key");

  await finishOnboardingSetup(page);
  await page.goto("/practice");
  const session = page.getByRole("region", { name: "Practice session" });
  const giveUp = page.getByRole("button", { name: "I don't know" });
  await expect(giveUp).toBeVisible({ timeout: 20_000 });
  await shot(page, "practice-with-browser-key");

  // The provider refuses the key.
  await page.goto("/editor");
  await page.route("**/api/proofread", (route) => route.fulfill({
    status: 503, contentType: "application/json",
    body: JSON.stringify({ error: { code: "provider_key_rejected", message: "Raw." } }),
  }));
  await text.fill("Another sentence with a mistke is here.");
  await page.getByRole("button", { name: /Check with AI|Try again/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Your provider key isn't working." })).toBeVisible();
  await shot(page, "editor-key-not-working");
  await page.getByRole("link", { name: "Update key" }).click();
  await expect(page.getByText("Your provider key isn't working. Paste a new one.")).toBeVisible();
  await shot(page, "settings-key-not-working");

  await page.getByRole("button", { name: "Forget key" }).click();
  await expect(page.getByText("Add a provider key for AI checks and feedback.")).toBeVisible();
  await shot(page, "settings-key-missing");
  await page.goto("/editor");
  await text.fill(SAMPLE_TEXT);
  await expect(page.getByText("AI checking needs your provider key.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Check with AI" })).toBeDisabled();
  await shot(page, "editor-key-missing");

  // The round prepared with the key goes on without it.
  await page.goto("/practice");
  await expect(giveUp).toBeVisible();
  await giveUp.click();
  await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();

  const data = process.env.GLOSS_E2E_DATA_DIR!;
  for (const file of readdirSync(data).filter((name) => name.startsWith("gloss.db"))) {
    expect(readFileSync(path.join(data, file)).includes(KEY), file).toBe(false);
  }
});

test("practice starts a ready-made round when the browser key is removed", async ({ page }) => {
  await page.goto("/settings");
  await page.getByLabel("Provider key").fill(KEY);
  await page.getByRole("button", { name: /my key|this key/ }).click();
  await page.getByRole("button", { name: "Forget key" }).click();
  await finishOnboardingSetup(page);
  await page.goto("/practice");
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(session.getByRole("radiogroup", { name: "Choose one answer" })).toBeVisible();
  await expect(page.getByText("Practice needs your provider key.")).toHaveCount(0);
  await shot(page, "practice-key-missing");
});
