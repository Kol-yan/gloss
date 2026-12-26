import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { chromium, expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { expectNoRawErrorText, waitForOnboardingHydration } from "./fixtures";
import { BASE_URL, inviteUrl } from "./env";
import { MOCK_DEFAULT_DELAY_MS } from "@/server/models/mock-provider";

// The full newcomer path on the real stack: production build and mock providers.
// The journey uses loopback-only guest access; separate tests cover the own-key
// path and the configured Turnstile copy.
//
// Two widths, each in its own fresh persistent profile outside the repository
// (closed and deleted in finally). Screenshots only land in GLOSS_JOURNEY_SHOTS
// when it is set, and never with a filled key.

// A visitor key in the shape the server accepts. Synthetic, generated at
// runtime; it is not a credential and never leaves the test process.
const VISITOR_KEY = `sk-or-v1-${"journey".repeat(8)}`;

// After a restart the new page can be visible before it reacts to a click: the
// history marker of the earlier page is still there.
async function openLevelStep(page: Page): Promise<void> {
  const level = page.getByRole("radio", { name: /Intermediate/ });
  await expect(async () => {
    const start = page.getByRole("button", { name: "Get started" });
    if (await start.isVisible()) await start.click({ timeout: 1_000 });
    await expect(level).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];
const PREPARING_STATUS = /Preparing your practice|Your next exercise is getting ready|Getting your next word/i;

// The same as FIRST_TASK_WAIT_MS in src/server/practice/sessions.ts, which
// opens the database when it is imported.
const FIRST_TASK_WAIT_MS = 6_000;

async function launchJourney(viewport: { width: number; height: number }): Promise<{
  context: BrowserContext;
  profileDir: string;
  page: Page;
  errors: string[];
}> {
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "gloss-journey-"));
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      baseURL: BASE_URL,
      viewport,
      acceptDownloads: false,
    });
  } catch (error) {
    rmSync(profileDir, { recursive: true, force: true });
    throw error;
  }
  // No real provider or third-party traffic: only the app origin may load.
  const origin = new URL(BASE_URL).origin;
  await context.route(/.*/, async (route) => {
    const url = new URL(route.request().url());
    if (!/^https?:$/.test(url.protocol) || url.origin === origin) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, profileDir, page, errors };
}

async function closeJourney(context: BrowserContext, profileDir: string): Promise<void> {
  try {
    await context.close();
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

// Primary controls are visible, inside the viewport and not covered by another
// element; the page never overflows horizontally (vertical scroll is fine).
async function assertControlsFit(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const settledBox = async (locator: Locator, label: string) => {
    type Box = NonNullable<Awaited<ReturnType<Locator["boundingBox"]>>>;
    let previous: Box | null = null;
    let stable: Box | null = null;
    await expect.poll(async () => {
      const box = await locator.boundingBox();
      if (!box) { previous = null; return false; }
      const same = previous !== null
        && Math.abs(box.x - previous.x) < 0.5
        && Math.abs(box.y - previous.y) < 0.5
        && Math.abs(box.width - previous.width) < 0.5
        && Math.abs(box.height - previous.height) < 0.5;
      previous = box;
      if (!same) return false;
      stable = box;
      return true;
    }, { message: `${label} should have a settled layout`, timeout: 10_000 }).toBe(true);
    expect(stable, label).toBeTruthy();
    return stable!;
  };
  for (const name of [/^Start (?:first practice|another round)$/, /^Get gloss for Mac$/, /^Continue$/, /^Check answer$/, /^Get started$/, /^Back$/, /^Set up your tools$/, /^Back to writing$/]) {
    const control = page.getByRole("button", { name }).or(page.getByRole("link", { name }));
    if (!(await control.first().isVisible().catch(() => false))) continue;
    // The round end lists every word, so its actions can sit below the first screen of a phone:
    // each one must be reachable by scrolling and then fit the screen.
    // The page may replace the control while it takes over the server's markup.
    await expect(() => control.first().scrollIntoViewIfNeeded({ timeout: 1_000 })).toPass({ timeout: 10_000 });
    const box = await settledBox(control.first(), String(name));
    expect(box, String(name)).toBeTruthy();
    if (!box) continue;
    const viewport = page.viewportSize();
    expect(box.x, String(name)).toBeGreaterThanOrEqual(0);
    expect(box.y, String(name)).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, String(name)).toBeLessThanOrEqual((viewport?.width ?? 0) + 1);
    expect(box.y + box.height, String(name)).toBeLessThanOrEqual((viewport?.height ?? 0) + 1);
    const top = await control.first().evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit === null || element.contains(hit) || hit.contains(element);
    });
    expect(top, String(name)).toBe(true);
  }
  const lastAnswer = page.locator(".onb-list .onb-row").last();
  if (await lastAnswer.isVisible().catch(() => false)) {
    const box = await settledBox(lastAnswer, "last Word check answer");
    expect(box).toBeTruthy();
    expect(box!.y + box!.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  }
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.GLOSS_JOURNEY_SHOTS;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    const viewport = page.viewportSize();
    await page.screenshot({ path: path.join(dir, `N-${viewport?.width ?? 0}x${viewport?.height ?? 0}-${name}.png`) });
  }
  await assertControlsFit(page);
}

async function waitForGuestStartHydration(page: Page): Promise<void> {
  await expect(page.locator(".onboarding-window")).toHaveAttribute("data-hydrated", "true");
}

function clickCounter() {
  const counts = { total: 0 };
  const tap = async (locator: Locator): Promise<void> => {
    await locator.click({ timeout: 15_000 });
    counts.total += 1;
  };
  return { counts, tap };
}

function emitMetrics(size: string, metrics: Record<string, number>): void {
  const dir = process.env.GLOSS_JOURNEY_SHOTS;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `metrics-${size}.json`), `${JSON.stringify(metrics, null, 2)}\n`);
  }
}

async function activeSessionId(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const response = await fetch("/api/practice/sessions");
    if (!response.ok) throw new Error("No active practice session");
    const body = (await response.json()) as { session: { sessionId: string } | null };
    if (!body.session) throw new Error("No active practice session");
    return body.session.sessionId;
  });
}

async function activeLearnerId(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const response = await fetch("/api/me");
    if (!response.ok) throw new Error("No active learner session");
    const body = (await response.json()) as { learner: { id: string } };
    return body.learner.id;
  });
}

async function nextExercise(page: Page, sessionId: string): Promise<{
  exerciseId: string;
  sentence: string;
  prompt: string;
  options: string[] | null;
  answerMode: "choice" | "typed" | "output";
}> {
  return page.evaluate(async (id: string) => {
    const response = await fetch(`/api/practice/sessions/${id}/next`);
    if (!response.ok) throw new Error("No practice exercise");
    const body = (await response.json()) as {
      exercise: { exerciseId: string; sentence: string; prompt: string; options: string[] | null; answerMode: "choice" | "typed" | "output" } | null;
    };
    if (!body.exercise) throw new Error("No practice exercise yet");
    return body.exercise;
  }, sessionId);
}

function exerciseCue(exercise: Awaited<ReturnType<typeof nextExercise>>): string {
  const cue = exercise.sentence || exercise.prompt;
  if (!cue) throw new Error("The exercise should show its sentence or prompt");
  return cue.slice(0, 40);
}

function savedExercise(sessionId: string, exerciseId: string): { answer: string; taskType: string; meaning: string; word: string } {
  const dataDir = process.env.GLOSS_E2E_DATA_DIR;
  if (!dataDir) throw new Error("The isolated journey database is unavailable");
  const database = new DatabaseSync(path.join(dataDir, "gloss.db"), { readOnly: true });
  try {
    const row = database.prepare(`SELECT exercise_json, meaning, word_text FROM practice_session_items
      WHERE session_id = ? AND id = ?`).get(sessionId, exerciseId) as {
        exercise_json: string; meaning: string; word_text: string;
      } | undefined;
    if (!row) throw new Error("The practice item was not saved");
    const exercise = JSON.parse(row.exercise_json) as { answer?: unknown; taskType?: unknown };
    if (typeof exercise.answer !== "string" || typeof exercise.taskType !== "string") {
      throw new Error("The saved practice item is incomplete");
    }
    return { answer: exercise.answer, taskType: exercise.taskType, meaning: row.meaning, word: row.word_text };
  } finally {
    database.close();
  }
}

function savedAnswerEventCount(exerciseId: string): number {
  const dataDir = process.env.GLOSS_E2E_DATA_DIR;
  if (!dataDir) throw new Error("The isolated journey database is unavailable");
  const database = new DatabaseSync(path.join(dataDir, "gloss.db"), { readOnly: true });
  try {
    const row = database.prepare("SELECT COUNT(*) AS count FROM word_practice_events WHERE id = ?")
      .get(exerciseId) as { count: number };
    return Number(row.count);
  } finally {
    database.close();
  }
}

function correctAnswerValue(sessionId: string, exercise: Awaited<ReturnType<typeof nextExercise>>): string {
  const saved = savedExercise(sessionId, exercise.exerciseId);
  if (exercise.answerMode === "output") {
    return saved.taskType === "define_in_own_words"
      ? saved.meaning
      : `I can ${saved.word} the issue today.`;
  }
  return saved.answer;
}

async function selectCorrectAnswer(
  page: Page,
  tap: (locator: Locator) => Promise<void>,
  session: Locator,
  sessionId: string,
  exercise: Awaited<ReturnType<typeof nextExercise>>,
): Promise<void> {
  const answer = correctAnswerValue(sessionId, exercise);
  if (exercise.answerMode === "choice") {
    await tap(session.getByRole("radio", { name: answer, exact: true }));
  } else {
    // Typed tasks label the field "Your answer"; output tasks use the voice
    // answer field, whose textarea is named by its placeholder instead.
    const named = session.getByRole("textbox", { name: "Your answer" });
    const field = await named.isVisible().catch(() => false)
      ? named
      : session.getByPlaceholder("Type your answer in English");
    await tap(field);
    await page.keyboard.type(answer);
  }
}

async function answerCorrectly(
  page: Page,
  tap: (locator: Locator) => Promise<void>,
  session: Locator,
  sessionId: string,
  exercise: Awaited<ReturnType<typeof nextExercise>>,
): Promise<void> {
  await selectCorrectAnswer(page, tap, session, sessionId, exercise);
  await tap(session.getByRole("button", { name: /^Check/ }));
}

async function continuePastAnswer(page: Page, tap: (locator: Locator) => Promise<void>): Promise<void> {
  await tap(page.getByRole("button", { name: "Continue", exact: true }));
  const familiarity = page.getByRole("radio", { name: /New to me/ });
  const nextAnswer = page.getByRole("button", { name: /^Check/ });
  // The eighth task of this journey is spoken: its next control is recording, not a typed answer.
  const nextSpoken = page.getByRole("button", { name: "Start recording" });
  const complete = page.getByRole("heading", { name: /\d+ of \d+ correct/ });
  await expect(familiarity.or(nextAnswer).or(nextSpoken).or(complete)).toBeVisible();
  if (await familiarity.isVisible().catch(() => false)) {
    await tap(familiarity);
    await expect(nextAnswer.or(nextSpoken).or(complete)).toBeVisible();
  }
}

async function prepareGuestForPractice(page: Page): Promise<void> {
  let guestSignInStatus: number | null = null;
  page.on("response", (response) => {
    if (response.url().endsWith("/api/access/guest") && response.request().method() === "POST") {
      guestSignInStatus = response.status();
    }
  });
  await page.goto("/onboarding");
  await waitForGuestStartHydration(page);
  await expect(page.getByRole("button", { name: "Start over as a guest" })).toBeVisible();
  await page.getByRole("button", { name: "Start over as a guest" }).click();
  await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
  expect(guestSignInStatus).toBe(200);
  await page.evaluate(async () => {
    const roundResponse = await fetch("/api/onboarding/word-check");
    if (!roundResponse.ok) throw new Error("Could not prepare onboarding");
    const round = (await roundResponse.json()) as { entries: { id: string }[] };
    const answersResponse = await fetch("/api/onboarding/word-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answers: round.entries.map(({ id }) => ({ id, answer: "use" })) }),
    });
    if (!answersResponse.ok) throw new Error("Could not answer onboarding");
    const completeResponse = await fetch("/api/onboarding/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!completeResponse.ok) throw new Error("Could not complete onboarding");
  });
}

// Five words to learn, the rest already used: one session of eight, followed by
// a dedicated result screen and the first tools invitation.

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;

  test(`visitor with a configured own-key connection reaches practice, ${size}`, async () => {
    test.setTimeout(180_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    try {
      await page.route("**/api/access/guest", async (route) => route.fulfill({
        status: route.request().method() === "GET" ? 200 : 503,
        contentType: "application/json",
        body: JSON.stringify(route.request().method() === "GET"
          ? { available: false, siteKey: null }
          : { error: { code: "ai_disabled", message: "Free guest access is unavailable right now." } }),
      }));
      // The public landing is a front door to the downloads, not an entry into
      // the app: anonymous visitors start guest access on the onboarding page.
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Write it right. Then make the words your own." })).toBeVisible();
      // A phone gets the source code there; it cannot run the Mac app.
      const heroAction = viewport.width <= 640 ? "See the code on GitHub" : "Get gloss for Mac";
      await expect(page.getByRole("link", { name: heroAction })).toBeVisible();
      await shot(page, "landing");
      await page.goto("/onboarding");
      await expect(page).toHaveURL("/onboarding");
      await waitForGuestStartHydration(page);
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      await expect(page.getByRole("heading", { name: "Continue with your own provider key" })).toBeVisible();
      await page.goto("/practice");
      await expect(page.getByRole("heading", { name: "Continue with your own provider key" })).toBeVisible();
      await shot(page, "practice-gate");
      await page.goto("/words");
      await expect(page.getByRole("heading", { name: "Continue with your own provider key" })).toBeVisible();
      await shot(page, "words-gate");
      await page.goto("/expressions");
      await expect(page.getByRole("heading", { name: "Continue with your own provider key" })).toBeVisible();

      // Back to onboarding for the real own-key entry (screenshot precedes fill).
      await page.goto("/onboarding");
      await waitForGuestStartHydration(page);
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      await expect(page.getByLabel("Provider key")).toBeEditable();
      await shot(page, "key-form");
      await page.getByLabel("Provider key").fill(VISITOR_KEY);
      await page.getByRole("button", { name: "Start with my key" }).click();
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await shot(page, "welcome");

      // The BYOK session is real. This test proves practice once a server-side
      // connection exists: the connection is stored through the Settings route,
      // then onboarding is seeded through the real APIs. Known gap, not covered
      // here: the gate keeps its key in the browser only, so completing onboarding
      // straight after the gate fails with provider_key_missing (tracked outside L).
      await page.evaluate(async (providerKey: string) => {
        const roundResponse = await fetch("/api/onboarding/word-check");
        if (!roundResponse.ok) throw new Error("Could not prepare onboarding");
        const round = (await roundResponse.json()) as { entries: { id: string }[] };
        const answers = round.entries.map((entry, i) => ({
          id: entry.id,
          answer: i < 5 ? "know_unused" : "use",
        }));
        const answersResponse = await fetch("/api/onboarding/word-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answers }),
        });
        if (!answersResponse.ok) throw new Error("Could not answer onboarding");
        const keyResponse = await fetch("/api/ai-settings/keys/openrouter", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: providerKey }),
        });
        // Settings reports a refused key as a 200 with ok false.
        const stored = (await keyResponse.json()) as { ok?: boolean };
        if (!keyResponse.ok || stored.ok !== true) throw new Error("Could not store the provider key");
        const completeResponse = await fetch("/api/onboarding/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (!completeResponse.ok) throw new Error("Could not complete onboarding");
      }, VISITOR_KEY);
      await page.goto("/practice");
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      // The first task can be a written define task, whose button reads "Check".
      await expect(page.getByRole("button", { name: /^Check/ })).toBeVisible();
      await shot(page, "practice-task");
      await expectNoRawErrorText(page);
      expect(errors).toEqual([]);
    } finally {
      await closeJourney(context, profileDir);
    }
  });

  test(`@N-journey guest newcomer reaches the first practice task, ${size}`, async () => {
    test.setTimeout(300_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    const { counts, tap } = clickCounter();
    try {
      let guestSignInStatus: number | null = null;
      page.on("response", (response) => {
        if (response.url().endsWith("/api/access/guest") && response.request().method() === "POST") {
          guestSignInStatus = response.status();
        }
      });
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Write it right. Then make the words your own." })).toBeVisible();
      // A phone gets the source code there; it cannot run the Mac app.
      const heroAction = viewport.width <= 640 ? "See the code on GitHub" : "Get gloss for Mac";
      await expect(page.getByRole("link", { name: heroAction })).toBeVisible();
      await shot(page, "landing");
      await page.reload();
      await expect(page.getByRole("heading", { name: "Write it right. Then make the words your own." })).toBeVisible();
      await shot(page, "landing-reloaded");
      // The landing no longer starts a guest session; onboarding does.
      await page.goto("/onboarding");
      await expect(page).toHaveURL("/onboarding");
      await waitForGuestStartHydration(page);
      await tap(page.getByRole("button", { name: "Start over as a guest" }));
      await waitForOnboardingHydration(page);
      expect(guestSignInStatus).toBe(200);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await shot(page, "guest-welcome");
      await page.reload();
      await waitForOnboardingHydration(page);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await shot(page, "guest-welcome-reloaded");
      await tap(page.getByRole("button", { name: "Get started" }));
      await expect(page.getByRole("heading", { name: "What's your English level?" })).toBeVisible();
      await shot(page, "level");
      await tap(page.getByRole("radio", { name: /Intermediate/ }));
      const language = page.getByLabel("Your language");
      await language.selectOption("es");
      await expect(language).toHaveValue("es");
      counts.total += 1;
      await page.reload();
      await expect(page.getByRole("heading", { name: "What's your English level?" })).toBeVisible();
      await expect(page.getByRole("radio", { name: /Intermediate/ })).toBeChecked();
      await expect(page.getByLabel("Your language")).toHaveValue("es");
      await shot(page, "level-reloaded");
      await tap(page.getByRole("button", { name: "Continue", exact: true }));
      await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
      let firstCheckedWord = "";
      for (let i = 0; i < 24; i += 1) {
        const answer = i < 5 ? "I know it but don't use it" : "I use it";
        const response = page.waitForResponse(
          (res) => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST",
        );
        if (i === 0) firstCheckedWord = (await page.locator(".check-word").innerText()).trim();
        if (i === 1) {
          const currentWord = (await page.locator(".check-word").innerText()).trim();
          await page.goBack();
          counts.total += 1;
          await expect(page).toHaveURL("/onboarding");
          await expect(page.locator(".check-word")).toHaveText(currentWord);
          await shot(page, "wordcheck-browser-back");
          await page.goForward();
          counts.total += 1;
          await expect(page).toHaveURL("/onboarding");
          await expect(page.locator(".check-word")).toHaveText(currentWord);
          await shot(page, "wordcheck-browser-forward");
        }
        if (i === 2) {
          const currentWord = (await page.locator(".check-word").innerText()).trim();
          await page.reload();
          await expect(page.getByRole("progressbar", { name: "Word check progress" })).toHaveAttribute("aria-valuenow", "2");
          await expect(page.locator(".check-word")).toHaveText(currentWord);
          await shot(page, "wordcheck-reloaded");
        }
        if (i === 2) await shot(page, "wordcheck");
        await tap(page.getByRole("radio", { name: answer, exact: true }));
        expect((await response).status()).toBe(200);
      }
      await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
      await shot(page, "map");
      const practiceStartedAt = Date.now();
      // The one click on the map starts the closing morph; practice opens when the morph ends.
      await tap(page.getByRole("button", { name: "Start first practice", exact: true }));
      await expect(page.getByRole("heading", { name: "Your first practice is ready" })).toBeVisible();
      await shot(page, "practice-ready");
      const session = page.getByRole("region", { name: "Practice session" });
      await expect(session).toBeVisible();
      const checkAnswer = page.getByRole("button", { name: /^Check/ });
      let preparingShot = false;
      const taskReadyWithinTwoSeconds = await Promise.race([
        checkAnswer.waitFor({ state: "visible" }).then(() => true),
        page.waitForTimeout(2_000).then(() => false),
      ]);
      if (!taskReadyWithinTwoSeconds) {
        // Until the task is there, the page says that it is being prepared. The
        // task can also arrive right after the two seconds.
        const preparing = page.getByRole("status").filter({ hasText: PREPARING_STATUS });
        await expect(preparing.or(checkAnswer).first()).toBeVisible();
        preparingShot = await preparing.isVisible();
        if (preparingShot) await shot(page, "first-task-preparing");
        await expect(checkAnswer).toBeVisible();
      }
      const firstTaskWaitMs = Date.now() - practiceStartedAt;
      const clicksToFirstTask = counts.total;
      // The guest-start click on onboarding replaces the old landing link click.
      expect(clicksToFirstTask).toBe(32);
      await shot(page, "practice-task");

      const sessionId = await activeSessionId(page);
      // Answer the first task for real, continue to the second, and only then
      // capture it: the reload must resume an unanswered exercise.
      const first = await nextExercise(page, sessionId);
      for (const option of first.options ?? []) {
        await expect(session.getByRole("radio", { name: option })).toBeVisible();
      }
      await expect(session.getByText(exerciseCue(first), { exact: false })).toBeVisible();
      const expectedFirstAnswer = correctAnswerValue(sessionId, first);
      await selectCorrectAnswer(page, tap, session, sessionId, first);
      const answerButton = session.getByRole("button", { name: /^Check/ });
      let answerPosts = 0;
      let firstStoredStatus = 0;
      let rateLimitNextAnswer = false;
      let releaseDroppedResponse!: () => void;
      const responseGate = new Promise<void>((resolve) => { releaseDroppedResponse = resolve; });
      await page.route("**/api/practice/sessions/*/answers", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        answerPosts += 1;
        if (answerPosts === 1) {
          return route.abort();
        }
        if (answerPosts === 2) {
          const committed = await route.fetch();
          firstStoredStatus = committed.status();
          await responseGate;
          return route.abort();
        }
        if (rateLimitNextAnswer) {
          rateLimitNextAnswer = false;
          return route.fulfill({
            status: 429,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "rate_limited", message: "raw provider refusal" } }),
          });
        }
        return route.continue();
      });
      const firstSend = answerButton.click();
      counts.total += 1;
      await expect.poll(() => answerPosts).toBe(1);
      await firstSend;
      expect(savedAnswerEventCount(first.exerciseId)).toBe(0);
      await expect(session.getByText("Your answer is still here; try again in a moment.")).toBeVisible();
      await shot(page, "answer-connection-dropped-before-save");
      await page.reload();
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      const restoredSession = page.getByRole("region", { name: "Practice session" });
      expect(await activeSessionId(page)).toBe(sessionId);
      const restoredFirst = await nextExercise(page, sessionId);
      expect(restoredFirst.exerciseId).toBe(first.exerciseId);
      if (first.answerMode === "choice") {
        await expect(restoredSession.getByRole("radio", { name: expectedFirstAnswer, exact: true })).toBeChecked();
      } else {
        await expect(restoredSession.getByRole("textbox", { name: "Your answer" })).toHaveValue(expectedFirstAnswer);
      }
      await expect(restoredSession.getByText("Your answer is still here; try again in a moment.")).toBeVisible();
      await shot(page, "answer-draft-restored");
      const restoredAnswerButton = restoredSession.getByRole("button", { name: /^Check/ });
      const secondSend = restoredAnswerButton.click();
      counts.total += 1;
      await expect.poll(() => answerPosts).toBe(2);
      const checkingButton = session.getByRole("button", { name: "Checking…" });
      await expect(checkingButton).toBeDisabled();
      const checkingBox = await checkingButton.boundingBox();
      expect(checkingBox).not.toBeNull();
      await page.mouse.click(checkingBox!.x + checkingBox!.width / 2, checkingBox!.y + checkingBox!.height / 2);
      await page.waitForTimeout(100);
      expect(answerPosts).toBe(2);
      counts.total += 1;
      await shot(page, "answer-double-press-pending");
      releaseDroppedResponse();
      await secondSend;
      expect(firstStoredStatus).toBe(200);
      expect(savedAnswerEventCount(first.exerciseId)).toBe(1);
      await expect(session.getByText("Your answer is still here; try again in a moment.")).toBeVisible();
      await shot(page, "answer-response-dropped");
      await page.reload();
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      expect(await activeSessionId(page)).toBe(sessionId);
      const second = await nextExercise(page, sessionId);
      expect(second.exerciseId).not.toBe(first.exerciseId);
      expect(savedAnswerEventCount(first.exerciseId)).toBe(1);
      // A round starts with its easiest task, often a new word. The question
      // about that word then comes before the second task.
      const familiarity = page.getByRole("radio", { name: /New to me/ });
      await expect(familiarity.or(page.getByRole("button", { name: /^Check/ }))).toBeVisible();
      if (await familiarity.isVisible()) await tap(familiarity);
      await expect(page.getByText(exerciseCue(second), { exact: false })).toBeVisible();
      for (const option of second.options ?? []) {
        await expect(page.getByRole("radio", { name: option })).toBeVisible();
      }
      expect(await page.getByRole("progressbar").first().getAttribute("aria-valuenow")).toBe("1");
      const clicksToFirstSubmittedPracticeAnswer = counts.total;
      await shot(page, "practice-reloaded");

      rateLimitNextAnswer = true;
      await tap(page.getByRole("button", { name: "I don't know" }));
      await expect(session.getByText("Your answer is still here; try again in a moment.")).toBeVisible();
      await expectNoRawErrorText(page);
      await shot(page, "answer-rate-limited");
      await tap(page.getByRole("button", { name: "I don't know" }));
      await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
      await shot(page, "practice-answered-wrong");
      await continuePastAnswer(page, tap);

      const third = await nextExercise(page, sessionId);
      await tap(page.getByRole("button", { name: "Hint", exact: true }));
      await expect(page.getByRole("list", { name: "Hints shown" })).toBeVisible();
      await shot(page, "practice-hint-used");
      await page.reload();
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      expect(await activeSessionId(page)).toBe(sessionId);
      expect((await nextExercise(page, sessionId)).exerciseId).toBe(third.exerciseId);
      await expect(page.getByRole("list", { name: "Hints shown" }).locator("li")).toHaveCount(1);
      await shot(page, "practice-hint-reloaded");
      await answerCorrectly(page, tap, session, sessionId, third);
      await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();
      await continuePastAnswer(page, tap);

      // Exercises 4 to 7 are answered correctly; the eighth is a spoken task.
      for (let done = 3; done < 7; done += 1) {
        const next = await nextExercise(page, sessionId);
        await answerCorrectly(page, tap, session, sessionId, next);
        await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();
        await continuePastAnswer(page, tap);
      }
      // The last task is spoken: recording needs a microphone, which the mock
      // journey does not have, so the learner skips it. A skip is answered but
      // not correct: six of eight stay.
      const spoken = await nextExercise(page, sessionId);
      expect(spoken.answerMode).toBe("output");
      await expect(session.getByRole("button", { name: "Skip" })).toBeVisible();
      await tap(session.getByRole("button", { name: "Skip" }));
      // Skipping the last task lands straight on the round summary.
      await expect(page).toHaveURL("/practice");
      await expect(page.getByRole("heading", { name: /\d+ of \d+ correct/ })).toBeVisible();
      await expect(page.getByRole("link", { name: "Done" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Start another round" })).toBeVisible();
      await shot(page, "practice-finish");

      await page.goto("/words");
      await expect(page).toHaveURL("/words");
      await expect(page.getByRole("heading", { name: "My words" })).toBeVisible();
      await shot(page, "my-words");
      await page.reload();
      await expect(page.getByRole("heading", { name: "My words" })).toBeVisible();
      await shot(page, "my-words-reloaded");
      const search = page.getByRole("searchbox", { name: "Search words" });
      const wordList = page.getByRole("list", { name: "Your words" });
      const allWordCount = await wordList.getByRole("button").count();
      expect(allWordCount).toBeGreaterThan(1);
      await search.focus();
      const firstSearchResponse = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/words" && url.searchParams.get("search") === firstCheckedWord.slice(0, 1);
      });
      await page.keyboard.type(firstCheckedWord.slice(0, 1));
      expect((await firstSearchResponse).status()).toBe(200);
      await expect(search).toBeFocused();
      await page.keyboard.type(firstCheckedWord.slice(1));
      await expect.poll(() => wordList.getByRole("button").count()).toBeLessThan(allWordCount);
      const wordRow = wordList.getByRole("button").filter({ hasText: firstCheckedWord }).first();
      await expect(wordRow).toBeVisible();
      await page.getByRole("combobox", { name: "Sort by" }).selectOption("alpha");
      await expect(page.getByRole("combobox", { name: "Sort by" })).toHaveValue("alpha");
      const stateFilters = page.getByRole("group", { name: "Filter words by state" });
      await stateFilters.getByRole("button", { name: "Ready" }).click();
      await expect(stateFilters.getByRole("button", { name: "Ready" })).toHaveAttribute("aria-pressed", "true");
      await stateFilters.getByRole("button", { name: "All" }).click();
      await expect(stateFilters.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
      const matchedRow = wordList.getByRole("button").filter({ hasText: firstCheckedWord }).first();
      await matchedRow.click();
      await expect(matchedRow).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("heading", { name: "Definition" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Translation" })).toBeVisible();
      // The first word of the check varies. An example with another form of it
      // ("met" for "meet") is left out on purpose.
      const example = await page.evaluate(async (word) => {
        const list = await (await fetch(`/api/words?search=${encodeURIComponent(word)}`)).json() as { words: { expression: { text: string }; example?: string | null }[] };
        return list.words.find((item) => item.expression.text === word)?.example ?? "";
      }, firstCheckedWord);
      expect(example).not.toBe("");
      const showsWord = ` ${example.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `.includes(` ${firstCheckedWord.toLowerCase()} `);
      await expect(page.getByRole("heading", { name: "Example" })).toHaveCount(showsWord ? 1 : 0);
      // Nothing is used in the newcomer's own writing yet, so no word has a progress line.
      await expect(page.getByText(/Used on your own:/)).toHaveCount(0);
      await shot(page, "my-words-expanded");


      const previousLearnerId = await activeLearnerId(page);
      await context.clearCookies();
      let replacementGuestStatus: number | null = null;
      page.on("response", (response) => {
        if (response.url().endsWith("/api/access/guest") && response.request().method() === "POST") {
          replacementGuestStatus = response.status();
        }
      });
      await page.goto("/onboarding");
      await waitForGuestStartHydration(page);
      await expect(page.getByRole("heading", { name: "Your guest session isn't available." })).toBeVisible();
      expect(replacementGuestStatus).toBeNull();
      expect(await page.evaluate(async () => (await fetch("/api/me")).status)).toBe(401);
      await shot(page, "cookie-lost-start-over-prompt");
      await tap(page.getByRole("button", { name: "Start over as a guest" }));
      await waitForOnboardingHydration(page);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      expect(replacementGuestStatus).toBe(200);
      expect(await activeLearnerId(page)).not.toBe(previousLearnerId);
      await shot(page, "cookie-lost-new-guest-started");

      // Keep the path length and wait visible in the private journey evidence.
      const metrics = {
        clicksToFirstTask,
        clicksToFirstSubmittedPracticeAnswer,
        firstTaskWaitMs,
        preparingShotCaptured: Number(preparingShot),
      };
      emitMetrics(size, metrics);
      test.info().annotations.push(
        { type: "clicks-to-first-task", description: String(metrics.clicksToFirstTask) },
        { type: "clicks-to-first-answer", description: String(metrics.clicksToFirstSubmittedPracticeAnswer) },
      );
      await expectNoRawErrorText(page);
      expect(errors).toEqual([]);
    } finally {
      await closeJourney(context, profileDir);
    }
  });

  test(`@N-cookie-loss keeps the current onboarding answer and asks before restarting, ${size}`, async () => {
    test.setTimeout(180_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    let guestPosts = 0;
    page.on("response", (response) => {
      if (response.url().endsWith("/api/access/guest") && response.request().method() === "POST") guestPosts += 1;
    });
    try {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Write it right. Then make the words your own." })).toBeVisible();
      await page.goto("/onboarding");
      await waitForGuestStartHydration(page);
      const initialGuest = page.waitForResponse((response) =>
        response.url().endsWith("/api/access/guest") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      expect((await initialGuest).status()).toBe(200);
      await waitForOnboardingHydration(page);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await openLevelStep(page);
      await page.getByRole("radio", { name: /Intermediate/ }).check();
      await page.getByLabel("Your language").selectOption("es");

      await context.clearCookies();
      const levelResponse = page.waitForResponse((response) =>
        response.url().endsWith("/api/onboarding/level") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      expect((await levelResponse).status()).toBe(401);
      await expect(page.getByRole("region", { name: "Get started with gloss" }).getByRole("alert"))
        .toContainText("Your guest session isn't available");
      await expectNoRawErrorText(page);
      await expect(page.getByRole("radio", { name: /Intermediate/ })).toBeChecked();
      await expect(page.getByLabel("Your language")).toHaveValue("es");
      expect(guestPosts).toBe(1);
      await shot(page, "cookie-lost-level-step");

      const firstRestart = page.waitForResponse((response) =>
        response.url().endsWith("/api/access/guest") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      expect((await firstRestart).status()).toBe(200);
      await waitForOnboardingHydration(page);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await openLevelStep(page);
      await page.getByRole("radio", { name: /Intermediate/ }).check();
      await page.getByLabel("Your language").selectOption("es");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();

      const postsBeforeWordCheck = guestPosts;
      await context.clearCookies();
      const wordCheckResponse = page.waitForResponse((response) =>
        response.url().endsWith("/api/onboarding/word-check") && response.request().method() === "POST");
      await page.getByRole("radio", { name: "I use it", exact: true }).click();
      expect((await wordCheckResponse).status()).toBe(401);
      await expect(page.getByRole("region", { name: "Get started with gloss" }).getByRole("alert"))
        .toContainText("Your guest session isn't available");
      await expectNoRawErrorText(page);
      await expect(page.getByRole("radio", { name: "I use it", exact: true })).toBeChecked();
      expect(guestPosts).toBe(postsBeforeWordCheck);
      await shot(page, "cookie-lost-wordcheck-step");

      const secondRestart = page.waitForResponse((response) =>
        response.url().endsWith("/api/access/guest") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      expect((await secondRestart).status()).toBe(200);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      expect(errors).toEqual([]);
    } finally {
      await closeJourney(context, profileDir);
    }
  });

  test(`@N-cookie-loss keeps an unaccepted practice answer and asks before restarting, ${size}`, async () => {
    test.setTimeout(180_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    let guestPosts = 0;
    page.on("response", (response) => {
      if (response.url().endsWith("/api/access/guest") && response.request().method() === "POST") guestPosts += 1;
    });
    try {
      await prepareGuestForPractice(page);
      await page.goto("/practice");
      const session = page.getByRole("region", { name: "Practice session" });
      const answerButton = page.getByRole("button", { name: /^Check/ });
      await expect(answerButton).toBeVisible();
      const learnerBefore = await activeLearnerId(page);
      const sessionId = await activeSessionId(page);
      const exercise = await nextExercise(page, sessionId);
      const expectedAnswer = correctAnswerValue(sessionId, exercise);
      await selectCorrectAnswer(page, async locator => { await locator.click(); }, session, sessionId, exercise);
      const postsBeforeCookieLoss = guestPosts;
      await context.clearCookies();
      const answerResponse = page.waitForResponse((response) =>
        response.url().endsWith(`/api/practice/sessions/${sessionId}/answers`) && response.request().method() === "POST");
      await answerButton.click();
      expect((await answerResponse).status()).toBe(401);
      await expect(session.getByRole("alert")).toContainText("Your guest session isn't available");
      await expectNoRawErrorText(page);
      if (exercise.answerMode === "choice") {
        await expect(session.getByRole("radio", { name: expectedAnswer, exact: true })).toBeChecked();
      } else {
        await expect(session.getByRole("textbox", { name: "Your answer" })).toHaveValue(expectedAnswer);
      }
      expect(await page.evaluate((id) => window.sessionStorage.getItem(`gloss.practice.pending-answer:${id}`), sessionId)).not.toBeNull();
      expect(savedAnswerEventCount(exercise.exerciseId)).toBe(0);
      expect(guestPosts).toBe(postsBeforeCookieLoss);
      await shot(page, "cookie-lost-practice-answer");

      const restarted = page.waitForResponse((response) =>
        response.url().endsWith("/api/access/guest") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Start over as a guest" }).click();
      expect((await restarted).status()).toBe(200);
      await expect(page).toHaveURL(/\/onboarding$/);
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      expect(await activeLearnerId(page)).not.toBe(learnerBefore);
      expect(savedAnswerEventCount(exercise.exerciseId)).toBe(0);
      expect(await page.evaluate((id) => window.sessionStorage.getItem(`gloss.practice.pending-answer:${id}`), sessionId)).not.toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await closeJourney(context, profileDir);
    }
  });
}

for (const viewport of VIEWPORTS) {
  const fault = process.env.GLOSS_E2E_MODEL_FAULT ?? "none";
  const isSlowModel = fault === "delay";
  test(`@N-preparation-fault practice keeps a way forward after ${fault}, ${viewport.width}x${viewport.height}`, async () => {
    test.setTimeout(180_000);
    test.skip(fault === "none", "Run with GLOSS_E2E_MODEL_FAULT set to a mock fault.");
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    try {
      await prepareGuestForPractice(page);
      const startedAt = Date.now();
      await page.goto("/practice");
      const session = page.getByRole("region", { name: "Practice session" });
      const checkAnswer = session.getByRole("button", { name: /^Check/ });
      await expect(session).toBeVisible();
      if (isSlowModel) {
        await expect(session.getByRole("status")).toContainText(PREPARING_STATUS);
        await page.waitForTimeout(2_250);
        await expect(session.getByRole("status")).toContainText(PREPARING_STATUS);
        await shot(page, "model-delay-preparing");
      }
      await expect(checkAnswer).toBeVisible({ timeout: 90_000 });
      const firstTaskWaitMs = Date.now() - startedAt;
      if (isSlowModel) {
        // A round waits a moment for its own task, then starts with a stand-in
        // one instead of holding the learner until the slow model answers.
        expect(firstTaskWaitMs).toBeGreaterThanOrEqual(FIRST_TASK_WAIT_MS);
        expect(firstTaskWaitMs).toBeLessThan(MOCK_DEFAULT_DELAY_MS);
        const sessionId = await activeSessionId(page);
        const readiness = await page.evaluate(async (id) => {
          const response = await fetch(`/api/practice/sessions/${id}`);
          if (!response.ok) throw new Error("Could not read preparation progress");
          return await response.json() as { ready: number; total: number; canStart: boolean };
        }, sessionId);
        expect(readiness.canStart).toBe(true);
        expect(readiness.ready).toBeLessThan(readiness.total);
      }
      await shot(page, isSlowModel ? "preparation-ready-after-delay" : `preparation-fallback-${fault}`);
      await expectNoRawErrorText(page);
      expect(errors).toEqual([]);
      const dir = process.env.GLOSS_JOURNEY_SHOTS;
      if (dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, `fault-metrics-${viewport.width}x${viewport.height}.json`),
          `${JSON.stringify({ fault, firstTaskWaitMs }, null, 2)}\n`);
      }
    } finally {
      await closeJourney(context, profileDir);
    }
  });
}

for (const viewport of VIEWPORTS) {
  const budget = process.env.GLOSS_E2E_DAILY_BUDGET_USD;
  test(`@N-preparation-budget practice keeps a way forward when the daily budget cannot cover generation, ${viewport.width}x${viewport.height}`, async () => {
    test.setTimeout(180_000);
    // In CI a missing budget must fail loudly, not skip silently: the web-e2e
    // job runs this test in its own step with GLOSS_E2E_DAILY_BUDGET_USD set.
    test.skip(!budget && !process.env.CI, "Run with a low GLOSS_E2E_DAILY_BUDGET_USD value.");
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    try {
      await prepareGuestForPractice(page);
      const startedAt = Date.now();
      await page.goto("/practice");
      const session = page.getByRole("region", { name: "Practice session" });
      const checkAnswer = session.getByRole("button", { name: /^Check/ });
      await expect(session).toBeVisible();
      await expect(checkAnswer).toBeVisible({ timeout: 90_000 });
      const budgetNotice = page.getByRole("status").filter({ hasText: "The free demo is used up" });
      await expect(budgetNotice).toBeVisible();
      await expect(budgetNotice).toBeInViewport();
      expect(await budgetNotice.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return hit === element || element.contains(hit);
      })).toBe(true);
      const firstTaskWaitMs = Date.now() - startedAt;
      await shot(page, "preparation-budget-exhausted");
      await expectNoRawErrorText(page);
      expect(errors).toEqual([]);
      const dir = process.env.GLOSS_JOURNEY_SHOTS;
      if (dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, `budget-metrics-${viewport.width}x${viewport.height}.json`),
          `${JSON.stringify({ dailyBudgetUsd: budget, firstTaskWaitMs }, null, 2)}\n`);
      }
    } finally {
      await closeJourney(context, profileDir);
    }
  });
}

test("configured Turnstile still offers own-key entry on practice words onboarding", async () => {
  test.setTimeout(180_000);
  const { context, profileDir, page, errors } = await launchJourney({ width: 1280, height: 800 });
  try {
    // Only the bootstrap availability check pretends Turnstile is configured.
    // BYOK enrollment (/api/access/byok, /api/me) and the mock provider stay
    // real; guest creation must not fire before the visitor uses a key.
    let guestPosts = 0;
    await page.route("**/api/access/guest", async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ siteKey: "test-site-key", available: true, action: "guest_access" }),
        });
      }
      guestPosts += 1;
      return route.continue();
    });
    const ownKeyHeading = page.getByRole("heading", { name: "Continue with your own provider key" });
    const turnstileCopy = page.getByText("Complete the security check to use free guest access, or continue with your own provider key.");
    await page.goto("/practice");
    await expect(ownKeyHeading).toBeVisible();
    await expect(turnstileCopy).toBeVisible();
    await page.goto("/words");
    await expect(ownKeyHeading).toBeVisible();
    await expect(turnstileCopy).toBeVisible();
    await page.goto("/onboarding");
    await waitForGuestStartHydration(page);
    await expect(page.getByRole("button", { name: "Start over as a guest" })).toBeVisible();
    await page.getByRole("button", { name: "Start over as a guest" }).click();
    await expect(ownKeyHeading).toBeVisible();
    await expect(page.getByText("Free guest access needs verification in this browser. Add your own provider key to continue.")).toBeVisible();
    expect(guestPosts).toBe(0);

    // A successful own-key enrollment reaches onboarding (real BYOK session).
    await expect(page.getByLabel("Provider key")).toBeEditable();
    await page.getByLabel("Provider key").fill(VISITOR_KEY);
    await page.getByRole("button", { name: "Start with my key" }).click();
    await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
    expect(guestPosts).toBe(0);
    await expectNoRawErrorText(page);
    expect(errors).toEqual([]);
  } finally {
    await closeJourney(context, profileDir);
  }
});

test("a Back correction persists on the earlier word check card", async () => {
  test.setTimeout(120_000);
  const { context, profileDir, page, errors } = await launchJourney({ width: 1280, height: 800 });
  try {
    await page.goto(inviteUrl());
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page).toHaveURL("/onboarding");
    await waitForOnboardingHydration(page);
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
    const firstWord = await page.locator(".check-word").innerText();
    const firstResponse = page.waitForResponse(
      (res) => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST",
    );
    await page.getByRole("radio", { name: "I know it but don't use it", exact: true }).click();
    expect((await firstResponse).status()).toBe(200);
    // Back to the answered card and correct it to "I use it".
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page.locator(".check-word")).toHaveText(firstWord);
    const correction = page.waitForResponse(
      (res) => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST",
    );
    await page.getByRole("radio", { name: "I use it", exact: true }).click();
    expect((await correction).status()).toBe(200);
    // The earlier card keeps the correction when revisited.
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page.locator(".check-word")).toHaveText(firstWord);
    await expect(page.getByRole("radio", { name: "I use it", exact: true })).toBeChecked();
    await expectNoRawErrorText(page);
    expect(errors).toEqual([]);
  } finally {
    await closeJourney(context, profileDir);
  }
});

test("Word check resumes the same card after reload and browser Back stays in onboarding", async () => {
  test.setTimeout(120_000);
  const { context, profileDir, page, errors } = await launchJourney({ width: 1280, height: 800 });
  try {
    await page.goto(inviteUrl());
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page).toHaveURL("/onboarding");
    await waitForOnboardingHydration(page);
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
    const firstWord = await page.locator(".check-word").innerText();
    const firstAnswer = page.waitForResponse(
      (res) => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST",
    );
    await page.getByRole("radio", { name: "I know it but don't use it", exact: true }).click();
    expect((await firstAnswer).status()).toBe(200);
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toHaveAttribute("aria-valuenow", "1");
    const currentWord = await page.locator(".check-word").innerText();
    expect(currentWord).not.toBe(firstWord);

    const previousHistoryLength = await page.evaluate(() => window.history.length);
    await page.reload();
    await expect(page).toHaveURL("/onboarding");
    await expect.poll(() => page.evaluate(() => window.history.length), { message: "Onboarding history guard should mount after reload" })
      .toBeGreaterThan(previousHistoryLength);
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toHaveAttribute("aria-valuenow", "1");
    await expect(page.locator(".check-word")).toHaveText(currentWord);

    await page.goBack();
    await expect(page).toHaveURL("/onboarding");
    await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
    await expect(page.locator(".check-word")).toHaveText(currentWord);
    await expectNoRawErrorText(page);
    expect(errors).toEqual([]);
  } finally {
    await closeJourney(context, profileDir);
  }
});
