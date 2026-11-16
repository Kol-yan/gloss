import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { expectNoRawErrorText, waitForOnboardingHydration } from "./fixtures";
import { BASE_URL, inviteUrl } from "./env";

// The full newcomer path on the real stack: production build, mock providers,
// no page.route replacement of the practice APIs. Guest access is unavailable
// here (explicit blank Turnstile env, non-allowlisted port), so an anonymous
// visitor meets the own-key entry and a synthetic key buys a real BYOK session.
//
// Two widths, each in its own fresh persistent profile outside the repository
// (closed and deleted in finally). Screenshots only land in GLOSS_JOURNEY_SHOTS
// when it is set, and never with a filled key.

// A visitor key in the shape the server accepts. Synthetic, generated at
// runtime; it is not a credential and never leaves the test process.
const VISITOR_KEY = `sk-or-v1-${"journey".repeat(8)}`;

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];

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
  for (const name of [/^Start (?:practising|first practice|another round)$/, /^Continue$/, /^Check answer$/, /^Get started$/, /^Back$/, /^Here for writing checks\?/, /^Set up your tools$/, /^Back to writing$/]) {
    const control = page.getByRole("button", { name }).or(page.getByRole("link", { name }));
    if (!(await control.first().isVisible().catch(() => false))) continue;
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
    await page.screenshot({ path: path.join(dir, `${viewport?.width ?? 0}x${viewport?.height ?? 0}-${name}.png`) });
  }
  await assertControlsFit(page);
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

async function nextExercise(page: Page, sessionId: string): Promise<{
  exerciseId: string;
  sentence: string;
  options: string[] | null;
}> {
  return page.evaluate(async (id: string) => {
    const response = await fetch(`/api/practice/sessions/${id}/next`);
    if (!response.ok) throw new Error("No practice exercise");
    const body = (await response.json()) as {
      exercise: { exerciseId: string; sentence: string; options: string[] | null } | null;
    };
    if (!body.exercise) throw new Error("No practice exercise yet");
    return body.exercise;
  }, sessionId);
}

// Five words to learn, the rest already used: one session of eight, followed by
// a dedicated result screen and the first tools invitation.

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;

  test(`anonymous visitor meets the own-key entry and reaches practice, ${size}`, async () => {
    test.setTimeout(180_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    try {
      // Anonymous first: every learning page offers the same key form.
      await page.goto("/");
      await expect(page.getByRole("link", { name: "Start practising" })).toBeVisible();
      await shot(page, "landing");
      await page.getByRole("link", { name: "Start practising" }).click();
      await expect(page).toHaveURL("/onboarding");
      await expect(page.getByRole("heading", { name: "Continue with your own OpenRouter key" })).toBeVisible();
      await page.goto("/practice");
      await expect(page.getByRole("heading", { name: "Continue with your own OpenRouter key" })).toBeVisible();
      await shot(page, "practice-gate");
      await page.goto("/words");
      await expect(page.getByRole("heading", { name: "Continue with your own OpenRouter key" })).toBeVisible();
      await shot(page, "words-gate");
      await page.goto("/expressions");
      await expect(page.getByRole("heading", { name: "Continue with your own OpenRouter key" })).toBeVisible();

      // Back to onboarding for the real own-key entry (screenshot precedes fill).
      await page.goto("/onboarding");
      await expect(page.getByLabel("OpenRouter key")).toBeEditable();
      await shot(page, "key-form");
      await page.getByLabel("OpenRouter key").fill(VISITOR_KEY);
      await page.getByRole("button", { name: "Start with my key" }).click();
      await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
      await shot(page, "welcome");

      // The BYOK session is real: seed onboarding through the real APIs, then
      // practice loads its first task from the mock provider.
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
        const completeResponse = await fetch("/api/onboarding/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Gloss-Provider-Key": providerKey },
          body: "{}",
        });
        if (!completeResponse.ok) throw new Error("Could not complete onboarding");
      }, VISITOR_KEY);
      await page.goto("/practice");
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
      await shot(page, "practice-task");
      await expectNoRawErrorText(page);
      expect(errors).toEqual([]);
    } finally {
      await closeJourney(context, profileDir);
    }
  });

  test(`invite newcomer reaches the first practice task, ${size}`, async () => {
    test.setTimeout(300_000);
    const { context, profileDir, page, errors } = await launchJourney(viewport);
    const { counts, tap } = clickCounter();
    try {
      await page.goto("/");
      await tap(page.getByRole("link", { name: "Start practising" }));
      await page.goto(inviteUrl());
      await expect(page.getByRole("heading", { name: "You are invited to gloss" })).toBeVisible();
      await tap(page.getByRole("button", { name: "Continue" }));
      await expect(page).toHaveURL("/onboarding");
      await waitForOnboardingHydration(page);
      await tap(page.getByRole("button", { name: "Get started" }));
      await expect(page.getByRole("heading", { name: "What's your English level?" })).toBeVisible();
      await shot(page, "level");
      // Default level (advanced): no level radio clicks.
      await tap(page.getByRole("button", { name: "Continue", exact: true }));
      await expect(page.getByRole("progressbar", { name: "Word check progress" })).toBeVisible();
      let firstCheckedWord = "";
      for (let i = 0; i < 24; i += 1) {
        const answer = i < 5 ? "I know it but don't use it" : "I use it";
        const response = page.waitForResponse(
          (res) => res.url().endsWith("/api/onboarding/word-check") && res.request().method() === "POST",
        );
        if (i === 0) firstCheckedWord = (await page.locator(".check-word").innerText()).trim();
        if (i === 2) await shot(page, "wordcheck");
        await tap(page.getByRole("radio", { name: answer, exact: true }));
        expect((await response).status()).toBe(200);
      }
      await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
      await shot(page, "map");
      await tap(page.getByRole("button", { name: "Continue", exact: true }));
      await expect(page.getByRole("heading", { name: "Your first practice is ready" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Here for writing checks? Set up your tools" })).toHaveAttribute("href", "/settings#tools");
      await shot(page, "practice-ready");
      await tap(page.getByRole("link", { name: "Here for writing checks? Set up your tools" }));
      await expect(page).toHaveURL("/settings#tools");
      await expect(page.getByRole("heading", { name: "Keep gloss close" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Add to Chrome" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Download for Mac" })).toBeVisible();
      await shot(page, "tools-skip");
      await page.goto("/onboarding");
      await waitForOnboardingHydration(page);
      await expect(page.getByRole("heading", { name: "Your starting words are ready" })).toBeVisible();
      await tap(page.getByRole("button", { name: "Continue", exact: true }));
      await expect(page.getByRole("heading", { name: "Your first practice is ready" })).toBeVisible();
      await tap(page.getByRole("button", { name: "Start first practice" }));
      const session = page.getByRole("region", { name: "Practice session" });
      await expect(session).toBeVisible();
      const checkAnswer = page.getByRole("button", { name: "Check answer" });
      await expect(checkAnswer).toBeVisible();
      const clicksToFirstTask = counts.total;
      expect(clicksToFirstTask).toBe(32);
      await shot(page, "practice-task");

      const sessionId = await activeSessionId(page);
      // Answer the first task for real, continue to the second, and only then
      // capture it: the reload must resume an unanswered exercise.
      const first = await nextExercise(page, sessionId);
      for (const option of first.options ?? []) {
        await expect(session.getByRole("radio", { name: option })).toBeVisible();
      }
      await expect(session.getByText(first.sentence.slice(0, 40), { exact: false })).toBeVisible();
      await tap(session.getByRole("radio", { name: (first.options ?? [])[0] }).first());
      await tap(checkAnswer);
      const clicksToFirstSubmittedPracticeAnswer = counts.total;
      await expect(session.getByRole("button", { name: "Continue" })).toBeVisible();
      await shot(page, "practice-answered");
      await tap(session.getByRole("button", { name: "Continue" }));
      const familiarity = page.getByRole("button", { name: "New to me" });
      await expect(familiarity.or(page.getByRole("button", { name: "Check answer" }))).toBeVisible();
      if (await familiarity.isVisible().catch(() => false)) await tap(familiarity);
      await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
      const second = await nextExercise(page, sessionId);
      const progress = await page.getByRole("progressbar").first().getAttribute("aria-valuenow");
      expect(progress).toBe("1");
      await page.reload();
      await expect(page.getByRole("region", { name: "Practice session" })).toBeVisible();
      const reloaded = page.getByRole("region", { name: "Practice session" });
      expect(await activeSessionId(page)).toBe(sessionId);
      const resumed = await nextExercise(page, sessionId);
      expect(resumed.exerciseId).toBe(second.exerciseId);
      expect(resumed.sentence).toBe(second.sentence);
      await expect(reloaded.getByText(second.sentence.slice(0, 40), { exact: false })).toBeVisible();
      for (const option of second.options ?? []) {
        await expect(reloaded.getByRole("radio", { name: option })).toBeVisible();
      }
      expect(await page.getByRole("progressbar").first().getAttribute("aria-valuenow")).toBe("1");
      await shot(page, "practice-reloaded");

      // Finish this session ("I don't know" is safe and keeps weak accuracy
      // from replenishing), then remain on its result screen.
      for (let done = 0; done < 8; done += 1) {
        const check = page.getByRole("button", { name: "Check answer" });
        const familiarity = page.getByRole("button", { name: "New to me" });
        const complete = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
        await expect(check.or(familiarity).or(complete)).toBeVisible();
        if (await complete.isVisible().catch(() => false)) break;
        if (await familiarity.isVisible().catch(() => false)) {
          await tap(familiarity);
          await expect(check.or(complete)).toBeVisible();
          if (await complete.isVisible().catch(() => false)) break;
        }
        await tap(page.getByRole("button", { name: "I don't know" }));
        await tap(page.getByRole("button", { name: "Continue" }));
        await expect(check.or(familiarity).or(complete)).toBeVisible();
        if (await complete.isVisible().catch(() => false)) break;
      }
      await expect(page).toHaveURL("/practice");
      await expect(page.getByRole("heading", { name: /\d+ of \d+ answers correct/ })).toBeVisible();
      await expect(page.getByText(/You spent .+ in this round\./)).toBeVisible();
      await expect(page.getByRole("link", { name: "Back to writing" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Start another round" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Set up your tools" })).toHaveAttribute("href", "/settings#tools");
      await shot(page, "practice-finish");

      await tap(page.getByRole("link", { name: "Set up your tools" }));
      await expect(page).toHaveURL("/settings#tools");
      await expect(page.getByRole("heading", { name: "Keep gloss close" })).toBeVisible();
      await shot(page, "tools-after-session");

      await page.goto("/words");
      await expect(page).toHaveURL("/words");
      await expect(page.getByRole("heading", { name: "My words" })).toBeVisible();
      await shot(page, "my-words");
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
      await expect(page.getByRole("heading", { name: "Example" })).toBeVisible();
      await expect(page.getByText(/Used on your own:/).first()).toBeVisible();
      await shot(page, "my-words-expanded");

      // Record the real pointer taps through the optional tools detour.
      const metrics = {
        clicksToFirstTask,
        clicksToFirstSubmittedPracticeAnswer,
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
    const ownKeyHeading = page.getByRole("heading", { name: "Continue with your own OpenRouter key" });
    const turnstileCopy = page.getByText("Complete the security check to use free guest access, or continue with your own OpenRouter key.");
    await page.goto("/practice");
    await expect(ownKeyHeading).toBeVisible();
    await expect(turnstileCopy).toBeVisible();
    await page.goto("/words");
    await expect(ownKeyHeading).toBeVisible();
    await expect(turnstileCopy).toBeVisible();
    await page.goto("/onboarding");
    await expect(ownKeyHeading).toBeVisible();
    await expect(turnstileCopy).toBeVisible();
    expect(guestPosts).toBe(0);

    // A successful own-key enrollment reaches onboarding (real BYOK session).
    await expect(page.getByLabel("OpenRouter key")).toBeEditable();
    await page.getByLabel("OpenRouter key").fill(VISITOR_KEY);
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
