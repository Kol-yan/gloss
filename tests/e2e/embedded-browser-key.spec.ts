import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { Editor, SAMPLE_TEXT, saveExpression } from "./fixtures";
import { EMBEDDED_SECRET, EMBEDDED_URL } from "./env";

// The correct answer for the active card, read from the isolated e2e DB
// (same approach as practice.spec.ts) — the browser never sees a key.
function savedPracticeItem(sessionId: string, exerciseId: string): {
  answer: string; taskType: string; word: string; meaning: string;
} {
  const dataDir = process.env.GLOSS_E2E_DATA_DIR;
  if (!dataDir) throw new Error("The isolated practice database is unavailable");
  const database = new DatabaseSync(path.join(dataDir, "gloss-embedded.db"), { readOnly: true });
  try {
    const row = database.prepare(`SELECT exercise_json, meaning, word_text FROM practice_session_items
      WHERE session_id = ? AND id = ?`).get(sessionId, exerciseId) as {
        exercise_json: string; meaning: string; word_text: string;
      } | undefined;
    if (!row) throw new Error("The practice exercise was not saved");
    const exercise = JSON.parse(row.exercise_json) as { answer?: unknown; taskType?: unknown };
    if (typeof exercise.answer !== "string" || typeof exercise.taskType !== "string") {
      throw new Error("The saved practice exercise is incomplete");
    }
    return { answer: exercise.answer, taskType: exercise.taskType, word: row.word_text, meaning: row.meaning };
  } finally {
    database.close();
  }
}

// W117: the REAL embedded (Mac app) path in a fresh browser profile.
// Setup (outside the browser, like the Mac app): launch-secret session,
// Groq + OpenRouter credentials synced through the embedded provider-key
// channel, and Groq GPT-OSS 120B chosen for writing + practice. The server
// has NO OpenRouter key configured (see env.embeddedServerEnv) and answers
// through the mock provider — no real inference. The browser page itself
// must never store or send any AI-provider key.
const GROQ_KEY = "gsk_e2e-placeholder-not-a-real-key-0123456789";
const OPENROUTER_KEY = ["sk-or-v1-", "e2e-placeholder-not-real-0123456789"].join("");

test("embedded Mac handoff with synced Groq: practice, My words, Learning, Check with AI — no browser key", async ({ page, request }) => {
  const secret = { "x-gloss-local-secret": EMBEDDED_SECRET };

  // 1. Mac-owned learner session via the launch secret (the standard Mac entry).
  const sessionRes = await request.post(`${EMBEDDED_URL}/api/access/local/desktop`, { headers: { ...secret, Origin: EMBEDDED_URL }, data: {} });
  expect(sessionRes.ok()).toBe(true);
  // The engine serves plain http on this Mac, so its cookie is not Secure.
  const setCookie = sessionRes.headersArray().find((h) => h.name.toLowerCase() === "set-cookie")?.value ?? "";
  expect(setCookie).not.toMatch(/; Secure/i);
  const cookie = setCookie.split(";")[0];
  expect(cookie).toContain("=");

  // 2. Mac credential sync: both providers configured on the server…
  const syncRes = await request.put(`${EMBEDDED_URL}/api/desktop/provider-keys`, {
    headers: { ...secret, Cookie: cookie },
    data: {
      credentials: [
        { provider: "groq", key: GROQ_KEY, label: null, address: null, models: ["openai/gpt-oss-120b"], addedAt: "2026-12-20T00:00:00.000Z" },
        { provider: "openrouter", key: OPENROUTER_KEY, label: null, address: null, models: ["openai/gpt-oss-120b"], addedAt: "2026-12-20T00:00:00.000Z" },
      ],
    },
  });
  expect(syncRes.ok(), await syncRes.text()).toBe(true);

  // …and Groq GPT-OSS 120B is the chosen model for writing and practice.
  for (const task of ["writing", "practice"] as const) {
    const choiceRes = await request.put(`${EMBEDDED_URL}/api/ai-settings/choice`, {
      headers: { Origin: EMBEDDED_URL, Cookie: cookie },
      data: { task, primary: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
    });
    expect(choiceRes.ok()).toBe(true);
  }

  // 3. /me carries the embedded identity AND provider readiness to the client.
  const meRes = await request.get(`${EMBEDDED_URL}/api/me`, { headers: { Cookie: cookie } });
  expect(meRes.ok()).toBe(true);
  const me = await meRes.json();
  expect(me.localDesktop).toBe(true);
  expect(me.keySource).toBe("server");
  expect(me.accessMode).toBe("byok");
  expect(me.aiReady).toBe(true);
  // Per-task readiness: Groq GPT-OSS 120B is chosen for both writing and practice.
  expect(me.aiTasks?.practice).toMatchObject({ ready: true, provider: "groq", model: "openai/gpt-oss-120b" });
  expect(me.aiTasks?.writing).toMatchObject({ ready: true, provider: "groq", model: "openai/gpt-oss-120b" });

  // 3b. Complete the learner onboarding (same steps the guest fixture uses)
  // so Practice opens instead of the "Get started" gate.
  const roundRes = await request.get(`${EMBEDDED_URL}/api/onboarding/word-check`, { headers: { Cookie: cookie } });
  expect(roundRes.ok()).toBe(true);
  const round = await roundRes.json();
  const answersRes = await request.post(`${EMBEDDED_URL}/api/onboarding/word-check`, {
    headers: { Cookie: cookie, Origin: EMBEDDED_URL },
    data: { answers: round.entries.map((entry: { id: string }) => ({ id: entry.id, answer: "use" })) },
  });
  expect(answersRes.ok()).toBe(true);
  const completeRes = await request.post(`${EMBEDDED_URL}/api/onboarding/complete`, {
    headers: { Cookie: cookie, Origin: EMBEDDED_URL }, data: {},
  });
  expect(completeRes.ok()).toBe(true);

  // 4. Fresh browser profile: one-time handoff code (Mac → browser), no invite.
  const sentBodies: string[] = [];
  page.on("request", (req) => {
    const body = req.postData() ?? "";
    if (body) sentBodies.push(body);
    for (const [name, value] of Object.entries(req.headers())) {
      expect(value).not.toContain(GROQ_KEY);
      expect(value).not.toContain(OPENROUTER_KEY);
      expect(name).not.toMatch(/openrouter|api[-_]?key/i);
    }
  });
  const handoffRes = await request.post(`${EMBEDDED_URL}/api/access/local/desktop/handoff`, {
    headers: { ...secret, Origin: EMBEDDED_URL, Cookie: cookie }, data: { to: "/editor" },
  });
  expect(handoffRes.ok()).toBe(true);
  const { code } = await handoffRes.json();
  // A browser that used an earlier build still holds its Secure cookie. The new
  // link must win over it.
  const [name] = cookie.split("=");
  await page.context().addCookies([{ name, value: "a".repeat(43), url: EMBEDDED_URL, secure: true }]);
  await page.goto(`${EMBEDDED_URL}/api/access/local/desktop/open?code=${code}&to=/editor`);
  await expect(page).toHaveURL("/editor");
  const signedIn = (await page.context().cookies()).filter((item) => item.name === name);
  expect(signedIn).toHaveLength(1);
  expect(signedIn[0].secure).toBe(false);
  await expect(page.getByRole("textbox", { name: "Your text" })).toBeEditable();

  expect(await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"))).toBeNull();

  // 5. Check with AI works from the server-synced Groq configuration.
  const editor = new Editor(page);
  await editor.write(SAMPLE_TEXT);
  await editor.checkButton.click();
  await expect(editor.aiCard("fix")).toBeVisible();

  // 6. Save the expression, answer the first Practice card correctly, see
  // the breakdown, then advance to the NEXT card (not the round summary).
  await saveExpression(editor);
  const sessionRegion = page.getByRole("region", { name: "Practice session" });
  const active = await page.evaluate(async () => {
    const activeResponse = await fetch("/api/practice/sessions");
    if (!activeResponse.ok) throw new Error("No active practice session");
    const activeBody = await activeResponse.json() as { session: { sessionId: string } | null };
    if (!activeBody.session) throw new Error("No active practice session");
    const nextResponse = await fetch(`/api/practice/sessions/${activeBody.session.sessionId}/next`);
    if (!nextResponse.ok) throw new Error("No active practice exercise");
    const nextBody = await nextResponse.json() as {
      exercise: { exerciseId: string; answerMode: "choice" | "typed" | "output" } | null;
    };
    if (!nextBody.exercise) throw new Error("No active practice exercise");
    return {
      sessionId: activeBody.session.sessionId,
      exerciseId: nextBody.exercise.exerciseId,
      answerMode: nextBody.exercise.answerMode,
    };
  });
  const item = savedPracticeItem(active.sessionId, active.exerciseId);
  const answer = active.answerMode === "output"
    ? item.taskType === "define_in_own_words" ? item.meaning : `I can ${item.word} the issue today.`
    : item.answer;
  if (active.answerMode === "choice") {
    await page.getByRole("radio", { name: answer, exact: true }).check();
  } else {
    await sessionRegion.getByRole("textbox").fill(answer);
  }
  await page.getByRole("button", { name: "Check", exact: true }).click();
  // Breakdown of the answered card is visible before moving on.
  await expect(sessionRegion).toContainText("Correct");
  await expect(sessionRegion).toContainText(item.meaning);
  await page.getByRole("button", { name: "Continue" }).click();
  const familiarity = page.getByRole("radio", { name: /^New to me/ });
  const checkAnswer = page.getByRole("button", { name: "Check", exact: true });
  const summary = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
  await expect(familiarity.or(checkAnswer)).toBeVisible();
  if (await familiarity.isVisible()) await familiarity.click();
  // The next card is presented (a fresh answer control), not the summary.
  await expect(checkAnswer).toBeVisible();
  await expect(summary).toBeHidden();

  // 7. My words (/expressions, same screen as /words) with own data + Learning tab.
  await page.goto("/expressions");
  await expect(page.getByText(/resolve/).first()).toBeVisible();
  // The first card is random: a correct answer may already have moved the saved
  // word on, so only the filter itself is checked.
  await page.getByRole("button", { name: "Learning" }).click();
  await expect(page.getByRole("button", { name: "Learning" })).toHaveAttribute("aria-pressed", "true");

  // 8. Embedded Settings is the visible recovery path (Open Gloss +
  // Check again) and never offers a browser key field.
  await page.goto("/settings");
  await expect(page.getByRole("link", { name: "Open Gloss" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByPlaceholder(/openrouter|api key/i)).toHaveCount(0);

  // The browser never stored or sent a provider key at any point.
  expect(await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"))).toBeNull();
  for (const body of sentBodies) {
    expect(body).not.toContain(GROQ_KEY);
    expect(body).not.toContain(OPENROUTER_KEY);
  }
});

// The same engine before any key is synced. The browser holds a leftover key
// from another gloss site: it must be neither asked for nor sent.
test("an engine without keys sends the browser to the Mac app and never asks for a key", async ({ page, request }, testInfo) => {
  const secret = { "x-gloss-local-secret": EMBEDDED_SECRET, Origin: EMBEDDED_URL };
  const sessionRes = await request.post(`${EMBEDDED_URL}/api/access/local/desktop`, { headers: secret, data: {} });
  const cookie = (sessionRes.headersArray().find((h) => h.name.toLowerCase() === "set-cookie")?.value ?? "").split(";")[0];
  const cleared = await request.put(`${EMBEDDED_URL}/api/desktop/provider-keys`, {
    headers: { ...secret, Cookie: cookie }, data: { credentials: [] },
  });
  expect(cleared.ok(), await cleared.text()).toBe(true);
  const { code } = await (await request.post(`${EMBEDDED_URL}/api/access/local/desktop/handoff`, {
    headers: secret, data: { to: "/practice" },
  })).json() as { code: string };

  await page.addInitScript((key) => window.localStorage.setItem("gloss.openrouter-key", key), OPENROUTER_KEY);
  const sentKeys: string[] = [];
  page.on("request", (req) => {
    const sent = req.headers()["x-gloss-provider-key"];
    if (sent) sentKeys.push(req.url());
  });

  const shot = async (name: string) => {
    const folder = process.env.GLOSS_E2E_SHOTS_DIR ?? testInfo.outputDir;
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.screenshot({ path: path.join(folder, `K-${name}-desktop.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(folder, `K-${name}-phone.png`), fullPage: true });
  };
  const asksForNoKey = async () => {
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByText(/(add|paste|use) your (own )?(provider|OpenRouter|AI) key/i)).toHaveCount(0);
  };

  await page.goto(`${EMBEDDED_URL}/api/access/local/desktop/open?code=${code}&to=/practice`);
  await expect(page).toHaveURL(/\/(practice|onboarding)$/);
  await page.waitForLoadState("networkidle");
  await asksForNoKey();
  await shot("practice-without-key-mac-engine");

  await page.goto("/settings");
  await expect(page.getByText("Practice: add a key in the Gloss app")).toBeVisible();
  await asksForNoKey();
  await shot("settings-keys-in-mac-app");
  expect(sentKeys).toEqual([]);
});
