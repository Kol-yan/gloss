import { addAndForgetKey, answerWordCheck, appUrl, expect, joinAsNewLearner, screenshot, test, VIEWPORTS } from "./g3/fixtures";

test.describe("G3 onboarding provider guidance", () => {
  for (const viewport of VIEWPORTS) {
    test(`shows the provider setup instruction when first practice has no key (${viewport.name})`, async ({ g3Page: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await joinAsNewLearner(page);
      await addAndForgetKey(page);
      await answerWordCheck(page, "know_unused");
      await page.goto(appUrl("/onboarding"));
      await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
      await page.getByRole("button", { name: "Continue" }).click();
      const start = page.getByRole("button", { name: "Start first practice" });
      await expect(start).toBeVisible();

      const completion = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/onboarding/complete");
      await start.click();
      const response = await completion;
      expect(response.status()).toBe(503);
      await expect(page.locator("p.onb-error[role='alert']")).toHaveText("Add the provider key in gloss Settings, Providers.");
      await screenshot(page, testInfo, `G3-1-provider-guidance-${viewport.name}.png`);
    });
  }
});
