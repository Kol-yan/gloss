import { addAndForgetKey, answerWordCheck, appUrl, expect, screenshot, test, VIEWPORTS } from "./fresh-profile";

test.describe("onboarding without a provider key", () => {
  for (const viewport of VIEWPORTS) {
    test(`opens a ready-made first practice (${viewport.name})`, async ({ freshPage: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // Straight from Settings, before the workspace has any words.
      await addAndForgetKey(page);
      await answerWordCheck(page, "know_unused");
      await page.goto(appUrl("/onboarding"));
      await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
      // The map's one action starts the closing morph, which then completes onboarding by itself.
      const completion = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/onboarding/complete");
      await page.getByRole("button", { name: "Start first practice", exact: true }).click();
      const response = await completion;
      expect(response.status()).toBe(200);
      await expect(page).toHaveURL(appUrl("/practice"));
      const session = page.getByRole("region", { name: "Practice session" });
      await expect(session.getByRole("radiogroup", { name: "Choose one answer" })).toBeVisible();
      await expect(page.getByText("Practice needs your provider key.")).toHaveCount(0);
      await screenshot(page, testInfo, `keyless-practice-${viewport.name}.png`);
    });
  }
});
