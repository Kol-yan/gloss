import path from "node:path";
import { mkdirSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { joinAsNewLearner, waitForOnboardingHydration } from "./fixtures";

async function shot(page: Page, name: string, size: string) {
  const dir = process.env.GLOSS_ONBOARDING_SHOTS;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${size}-${name}.png`) });
  }
  const fits = await page.locator(".onb-next, .onb-back").last().evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.bottom <= innerHeight && rect.right <= innerWidth;
  });
  expect(fits).toBe(true);
  expect(await page.locator("body").evaluate(el => el.scrollWidth <= innerWidth)).toBe(true);
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`onboarding flows from the word map straight into practice, ${size}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await joinAsNewLearner(page);
    await expect(page.getByRole("heading", { name: "Nice to meet you." })).toHaveCount(0);
    await page.goto("/expressions");
    await expect(page).toHaveURL("/expressions");
    await page.goto("/practice");
    await expect(page).toHaveURL("/onboarding");
    await waitForOnboardingHydration(page);
    await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
    await expect(page.locator(".wl-dot")).toHaveCount(44);
    await expect(page.locator(".wl-word").first()).toBeVisible();
    await shot(page, "01-welcome", size);
    await page.getByRole("button", { name: "Get started" }).click();
    await expect(page.getByRole("heading", { name: "What's your English level?" })).toBeVisible();
    await shot(page, "02-level", size);
    await page.getByRole("radio", { name: "Advanced" }).check();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
    // Choosing an answer submits it immediately and moves to the next card.
    for (let i = 0; i < 24; i++) {
      const response = page.waitForResponse(res => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST");
      if (i === 8) await shot(page, "03-word-check", size);
      await page.getByRole("radio", { name: i < 12 ? "I know it but don't use it" : "I use it", exact: true }).click();
      expect((await response).status()).toBe(200);
    }
    await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
    await expect(page.locator(".wl-chip")).toHaveCount(3);
    await page.locator(".wl-chip").last().evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
    await shot(page, "04-word-map", size);
    // Only the map's own caption layer exists: a caption left frozen half-faded by the
    // welcome screen would show as a pale fragment cut by the band edge.
    await expect(page.locator(".wl-words")).toHaveCount(1);
    if (viewport.width < 520) {
      await page.clock.install();
      // A touch replays a tap as a mouse hover that never ends: it must not pin a caption in the band.
      const touchDot = page.locator(".wl-dot.is-passive").first();
      await touchDot.dispatchEvent("pointerenter", { pointerType: "touch" });
      await touchDot.dispatchEvent("pointerleave", { pointerType: "touch" });
      // A phone has no mouse pointer, and a narrow band floats no ambient captions at all.
      await page.mouse.move(0, 0);
      await page.clock.runFor(2_200);
      for (let i = 0; i < 12; i++) {
        await page.clock.runFor(600);
        await expect(page.locator(".wl-word")).toHaveCount(0);
      }
    }
    // A reload on the map keeps the learner there: nothing starts until the map's action is pressed.
    await page.reload();
    await waitForOnboardingHydration(page);
    await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
    const lineBeforeMorph = await page.locator(".word-line").elementHandle();
    await page.getByRole("button", { name: "Start first practice", exact: true }).click();
    // One click: the word line morphs into the first practice bar, then practice opens without a second confirmation.
    await expect(page.getByRole("heading", { name: "Your first practice is ready" })).toBeVisible();
    expect(await lineBeforeMorph?.evaluate(el => el === document.querySelector(".word-line"))).toBe(true);
    await expect(page.getByRole("link", { name: /Set up your tools/ })).toHaveCount(0);
    await expect(page).toHaveURL("/practice");
    await expect(page.getByRole("region", { name: "Practice session", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL("/practice");
    await page.goto("/onboarding");
    await expect(page).toHaveURL("/practice");
    expect(errors).toEqual([]);
  });
}

test("unsure uses B1, saved answers resume, and failures stay in place", async ({ page }) => {
  await joinAsNewLearner(page);
  await page.goto("/practice");
  await waitForOnboardingHydration(page);
  await page.getByRole("button", { name: "Get started" }).click();
  await page.route("**/api/onboarding/level", route => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"private provider stack"}}' }));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator(".onb-error")).toHaveText("We couldn't save that. Please try again.");
  await expect(page.getByRole("heading", { name: "What's your English level?" })).toBeVisible();
  await page.unroute("**/api/onboarding/level");
  const chosen = page.waitForRequest(request => request.url().endsWith("/api/onboarding/level") && request.method() === "POST");
  await page.getByRole("button", { name: "Not sure? The word check will tell." }).click();
  expect((await chosen).postDataJSON()).toEqual({ level: "unsure", translationLanguage: "none" });
  await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
  await page.keyboard.press("2");
  // The keypress answers immediately; there is no Next button on this step.
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  const resumedWord = await page.locator(".check-word").innerText();
  await page.reload();
  await expect(page.getByRole("progressbar", { name: "Word check progress" })).toHaveAttribute("aria-valuenow", "1");
  await expect(page.locator(".check-word")).toHaveText(resumedWord);
  await page.keyboard.press("3");
  await expect(page.getByRole("progressbar", { name: "Word check progress" })).toHaveAttribute("aria-valuenow", "2");
});

test("reduced motion is static and turning it on stops a living line", async ({ page }) => {
  await joinAsNewLearner(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/practice");
  await waitForOnboardingHydration(page);
  await expect(page.locator(".wl-dot")).toHaveCount(44);
  await expect(page.locator(".wl-arrow path")).toHaveCount(1);
  const position = await page.locator(".wl-dot").first().getAttribute("style");
  await page.waitForTimeout(200);
  expect(await page.locator(".wl-dot").first().getAttribute("style")).toBe(position);
  expect(await page.locator(".word-line").evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(page.locator(".wl-words")).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".wl-arrow path")).toHaveCount(1);
  expect(await page.locator(".word-line").evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
  await page.evaluate(async () => {
    const round = await (await fetch("/api/onboarding/word-check")).json();
    const response = await fetch("/api/onboarding/word-check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ answers: round.entries.map((entry: { id: string }) => ({ id: entry.id, answer: "know_unused" })) }) });
    if (!response.ok) throw new Error("Could not prepare the saved round");
  });
  await page.getByRole("button", { name: "Get started" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
  // Hold the completion request so the reduced-motion morph can be checked before practice opens.
  let releaseCompletion!: () => void;
  const held = new Promise<void>(resolve => { releaseCompletion = resolve; });
  await page.route("**/api/onboarding/complete", async route => { await held; await route.continue(); });
  const completionStarted = page.waitForRequest(request => request.url().endsWith("/api/onboarding/complete") && request.method() === "POST");
  await page.getByRole("button", { name: "Start first practice", exact: true }).click();
  // Reduced motion ends the morph at once: the save starts while the line is in its final, still state.
  await completionStarted;
  await expect(page.locator(".word-line")).toHaveClass(/is-morphed/);
  await expect(page.locator(".morph-bar i")).toHaveCount(8);
  expect(await page.locator(".word-line").evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
  releaseCompletion();
  await expect(page).toHaveURL("/practice");
});

test("the living line drifts, reveals a hovered word and crosses into active use", async ({ page }) => {
  await joinAsNewLearner(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/practice");
  const dot = page.locator(".wl-dot.is-passive").first();
  await expect(dot).toBeVisible();
  const position = await dot.getAttribute("style");
  await expect.poll(() => dot.getAttribute("style")).not.toBe(position);
  await dot.hover({ force: true });
  await expect(page.locator(".wl-word").filter({ hasText: /^meticulous$/ })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator(".wl-trail")).toHaveCount(1);
  await expect(page.locator(".wl-dot.is-active")).toHaveCount(11);
  await expect(page.locator(".wl-dot.is-active")).toHaveCount(10);
  await expect(page.locator(".wl-dot.is-passive")).toHaveCount(34);
  await page.getByRole("button", { name: "Get started" }).click();
  await expect(page.locator(".wl-words")).toHaveCount(0);
});
