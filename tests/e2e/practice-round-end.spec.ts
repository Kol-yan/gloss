import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Pictures of every changed screen are written only when a folder is given.
const SHOTS = process.env.GLOSS_ROUND_END_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  // The page scrolls inside itself, so a taller window shows a phone screen whole.
  const size = page.viewportSize()!;
  if (size.width < 600) await page.setViewportSize({ width: size.width, height: 1100 });
  await page.screenshot({ path: path.join(SHOTS, `R-${name}.png`) });
  await page.setViewportSize(size);
}

const VIEWPORTS = [
  { name: "wide", width: 1280, height: 900 },
  { name: "narrow", width: 390, height: 844 },
  { name: "narrowest", width: 320, height: 640 },
] as const;
const THEMES = ["light", "dark"] as const;
const SCREENS = [
  ["end-errors", "3 of 6 correct", "Try an easier task"],
  ["end-clean", "6 of 6 correct", "Show it less often"],
  ["end-mixed", "1 of 2 correct", null],
  ["end-empty", "You can still practice any word from your list.", null],
  ["end-unchecked", "Your answers were not counted.", null],
  ["correct", "Meaning", null],
  ["hidden-word", "Hidden from practice.", null],
] as const;

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test(`round end keeps every button whole and visible, ${viewport.name} ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.emulateMedia({ colorScheme: theme });
      for (const [fixture, content, action] of SCREENS) {
        await page.goto(`/practice?fixture=${fixture}`);
        await expect(page.getByText(content, { exact: true }).first()).toBeVisible();
        await shot(page, `${fixture}-${viewport.name}-${theme}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), fixture).toBeLessThanOrEqual(0);
        if (!action) continue;
        const advice = page.getByRole("button", { name: action });
        const next = page.getByRole("button", { name: "Start another round" });
        const done = page.getByRole("link", { name: "Done" });
        for (const button of [advice, next, done]) {
          await button.scrollIntoViewIfNeeded();
          await expect(button).toBeInViewport({ ratio: 1 });
          const box = (await button.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(await button.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
        }
        // The advice is one line of words and one line of action, not a squeezed column.
        expect((await advice.boundingBox())!.height).toBeLessThan(56);
        const adviceBox = (await advice.boundingBox())!;
        expect((await next.boundingBox())!.y).toBeGreaterThanOrEqual(adviceBox.y + adviceBox.height);
      }
    });
  }
}

test("less often works in place and Undo brings the offer back", async ({ page }) => {
  await page.goto("/practice?fixture=end-clean");
  await page.getByRole("button", { name: "Show it less often" }).click();
  await expect(page.getByText("You will see take in less often.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toBeFocused();
  await expect(page.getByText("6 of 6 correct")).toBeVisible();
  for (const viewport of VIEWPORTS.slice(0, 2)) {
    for (const theme of THEMES) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.emulateMedia({ colorScheme: theme });
      await shot(page, `less-often-done-${viewport.name}-${theme}`);
    }
  }
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Show it less often" })).toBeVisible();
});

test("an easier task opens at once", async ({ page }) => {
  await page.goto("/practice?fixture=end-errors");
  await page.getByRole("button", { name: "Try an easier task" }).click();
  await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
  await expect(page.getByText("3 of 6 correct")).toBeHidden();
});

test("a word in My words opens its own practice and shows no date", async ({ editor }) => {
  const { page } = editor;
  await page.goto("/expressions");
  await page.getByRole("list", { name: "Your words" }).getByRole("listitem").first().getByRole("button").first().click();
  const practice = page.getByRole("link", { name: "Practice now" });
  await expect(practice).toHaveAttribute("href", /\/practice\?expression=[0-9a-f-]{36}$/);
  await expect(page.getByText("Next practice")).toHaveCount(0);
  for (const viewport of VIEWPORTS.slice(0, 2)) {
    for (const theme of THEMES) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.emulateMedia({ colorScheme: theme });
      await shot(page, `my-words-${viewport.name}-${theme}`);
    }
  }
});

test("three misses in a row lead to an easier task with the same word on a real round", async ({ editor }) => {
  const { page } = editor;
  // Two missed rounds of one word, then a third one that waits for the learner.
  const word = await page.evaluate(async () => {
    const call = async (url: string, body?: unknown) => {
      const response = await fetch(url, body === undefined ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return response.json();
    };
    const { words } = await call("/api/words");
    const chosen = words[0].expression as { id: string; text: string };
    for (let round = 0; round < 3; round += 1) {
      const { sessionId } = await call("/api/practice/sessions", { requestId: crypto.randomUUID(), size: 8, expressionId: chosen.id, easier: true });
      if (round === 2) break;
      const base = `/api/practice/sessions/${sessionId}`;
      const next = await call(`${base}/next`);
      const exerciseId = next.exercise.exerciseId as string;
      await call(`${base}/answers`, { exerciseId, answer: "", usedHint: false, dontKnow: true });
      if (next.exercise.familiarityQuestion) await call(`${base}/familiarity`, { exerciseId, rating: "unknown" });
      await call(`${base}/finish`, {});
    }
    return chosen.text;
  });
  await page.goto("/practice");
  await page.getByRole("button", { name: /don.t know/i }).click();
  await page.getByRole("button", { name: /^Continue/ }).click();
  await expect(page.getByText(`You missed ${word} three times in a row.`)).toBeVisible();
  await page.getByRole("button", { name: "Try an easier task" }).click();
  await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
  await page.getByRole("button", { name: /don.t know/i }).click();
  await expect(page.locator(".practice-session-word-name")).toContainText(word);
});
