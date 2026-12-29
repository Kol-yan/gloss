import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { expect, joinAsNewLearner, test as baseTest } from "./fixtures";
import { BASE_URL } from "./env";

export { expect, joinAsNewLearner };

export const test = baseTest.extend<{ freshPage: Page }>({
  freshPage: async ({}, use) => {
    const profileDir = await mkdtemp(path.join(os.tmpdir(), "gloss-fresh-profile-"));
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        viewport: { width: 1280, height: 800 },
      });
      const page = context.pages()[0] ?? await context.newPage();
      // Playwright's fixture continuation is not a React Hook.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      await use(page);
    } finally {
      try {
        await context?.close();
      } finally {
        await rm(profileDir, { recursive: true, force: true });
      }
    }
  },
});

export const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;

// Shaped like a key and different from the server's own, which the form refuses.
export const VISITOR_KEY = ["sk", "or", "v1", "visitor-placeholder"].join("-");

export function appUrl(route: string): string {
  return new URL(route, BASE_URL).toString();
}

export async function screenshot(page: Page, testInfo: { outputPath: (name: string) => string }, name: string) {
  const shotsDir = process.env.GLOSS_E2E_SHOTS_DIR;
  const target = shotsDir
    ? path.join(shotsDir, name)
    : testInfo.outputPath(name);
  await mkdir(path.dirname(target), { recursive: true });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await page.screenshot({ path: target, fullPage: true });
}

export async function addAndForgetKey(page: Page) {
  await page.goto(appUrl("/settings"));
  await expect(page.getByRole("textbox", { name: "Provider key" })).toBeVisible();
  await page.getByRole("textbox", { name: "Provider key" }).fill(VISITOR_KEY);
  await page.getByRole("button", { name: "Start with my key" }).click();
  await expect(page.getByText("Your provider key is ready in this browser.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Forget key" }).click();
}

export async function answerWordCheck(page: Page, answer: "new" | "know_unused" | "use") {
  const result = await page.evaluate(async (selectedAnswer) => {
    const roundResponse = await fetch("/api/onboarding/word-check");
    if (!roundResponse.ok) return { ok: false, step: "round" };
    const round = await roundResponse.json() as { entries: Array<{ id: string }> };
    const answerResponse = await fetch("/api/onboarding/word-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answers: round.entries.map((entry) => ({ id: entry.id, answer: selectedAnswer })) }),
    });
    return { ok: answerResponse.ok, step: "answers" };
  }, answer);
  expect(result).toEqual({ ok: true, step: "answers" });
}

export async function createStandaloneWordPractice(page: Page, text: string, meaning: string, familiarity: "new" | "known_unused") {
  await joinAsNewLearner(page);
  const captured = await page.evaluate(async (input) => {
    const response = await fetch("/api/expressions/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() as { expression?: { id?: string } } };
  }, { text, meaning, familiarity });
  expect(captured.status).toBe(200);
  expect(captured.body.expression?.id).toBeTruthy();

  await answerWordCheck(page, "use");

  const prepared = await page.evaluate(async () => {
    const response = await fetch("/api/practice/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), size: 1 }),
    });
    return { status: response.status, body: await response.json() as { total?: number } };
  });
  expect(prepared.status).toBe(200);
  expect(prepared.body.total).toBe(1);

  const completed = await page.evaluate(async () => {
    const response = await fetch("/api/onboarding/complete", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    return { ok: response.ok, status: response.status };
  });
  expect(completed).toMatchObject({ ok: true, status: 200 });

  await page.goto(appUrl("/practice"));
  await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
}

export async function activeExercise(page: Page): Promise<{
  sessionId: string;
  exercise: { exerciseId: string; answerMode: "choice" | "typed" | "output"; taskType: string; sentence: string; options: string[] | null };
}> {
  return page.evaluate(async () => {
    const activeResponse = await fetch("/api/practice/sessions");
    if (!activeResponse.ok) throw new Error("No active practice session");
    const active = await activeResponse.json() as { session: { sessionId: string } | null };
    if (!active.session) throw new Error("No active practice session");
    const nextResponse = await fetch(`/api/practice/sessions/${active.session.sessionId}/next`);
    if (!nextResponse.ok) throw new Error("No active practice exercise");
    const next = await nextResponse.json() as {
      exercise: { exerciseId: string; answerMode: "choice" | "typed" | "output"; taskType: string; sentence: string; options: string[] | null } | null;
    };
    if (!next.exercise) throw new Error("No active practice exercise");
    return { sessionId: active.session.sessionId, exercise: next.exercise };
  });
}

export function savedPracticeItem(sessionId: string, exerciseId: string): { word: string; meaning: string } {
  const dataDir = process.env.GLOSS_E2E_DATA_DIR;
  if (!dataDir) throw new Error("The isolated practice database is unavailable");
  const database = new DatabaseSync(path.join(dataDir, "gloss.db"), { readOnly: true });
  try {
    const row = database.prepare(`SELECT word_text, meaning FROM practice_session_items
      WHERE session_id = ? AND id = ?`).get(sessionId, exerciseId) as { word_text: string; meaning: string } | undefined;
    if (!row) throw new Error("The practice exercise was not saved");
    return { word: row.word_text, meaning: row.meaning };
  } finally {
    database.close();
  }
}

