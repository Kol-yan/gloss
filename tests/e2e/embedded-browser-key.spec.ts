import { expect, test } from "@playwright/test";
import { Editor, SAMPLE_TEXT, saveExpression } from "./fixtures";
import { EMBEDDED_SECRET, EMBEDDED_URL } from "./env";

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
  // Production session cookies are Secure; over loopback http the test
  // context may not replay them, so pass the Mac session cookie explicitly.
  const setCookie = sessionRes.headersArray().find((h) => h.name.toLowerCase() === "set-cookie")?.value ?? "";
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
  expect(me.accessMode).toBe("byok");
  expect(me.aiReady).toBe(true);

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
  await page.goto(`${EMBEDDED_URL}/api/access/local/desktop/open?code=${code}&to=/editor`);
  await expect(page).toHaveURL("/editor");
  await expect(page.getByRole("textbox", { name: "Your text" })).toBeEditable();

  expect(await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"))).toBeNull();

  // 5. Check with AI works from the server-synced Groq configuration.
  const editor = new Editor(page);
  await editor.write(SAMPLE_TEXT);
  await editor.checkButton.click();
  await expect(editor.aiCard("fix")).toBeVisible();

  // 6. Save the expression and run Practice to the next card.
  await saveExpression(editor);
  await page.getByRole("button", { name: "I don't know" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  const familiarity = page.getByRole("button", { name: "New to me" });
  const checkAnswer = page.getByRole("button", { name: "Check answer" });
  const summary = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
  await expect(familiarity.or(checkAnswer).or(summary)).toBeVisible();
  if (await familiarity.isVisible()) await familiarity.click();
  await expect(checkAnswer.or(summary)).toBeVisible();

  // 7. My words (/expressions, same screen as /words) with own data + Learning tab.
  await page.goto("/expressions");
  await expect(page.getByText(/resolve/).first()).toBeVisible();
  await page.getByRole("button", { name: "Learning" }).click();
  await expect(page.getByText(/resolve/).first()).toBeVisible();

  // The browser never stored or sent a provider key at any point.
  expect(await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"))).toBeNull();
  for (const body of sentBodies) {
    expect(body).not.toContain(GROQ_KEY);
    expect(body).not.toContain(OPENROUTER_KEY);
  }
});
