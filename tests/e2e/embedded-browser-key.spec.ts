import { expect, saveExpression, test } from "./fixtures";

// Wave117 W: in a fresh (isolated) browser profile, an authorized learner with
// server-side provider configuration (the e2e engine runs the built-in mock
// provider behind the configured server models — no real inference, and no
// key handled by the browser) reaches Practice, My words and Check with AI.
// The browser must never store or send an AI-provider key.
test("fresh profile: practice to next card without any browser AI key", async ({ editor, page }) => {
  const sentBodies: string[] = [];
  page.on("request", (request) => {
    const body = request.postData() ?? "";
    if (body) sentBodies.push(body);
    for (const [name, value] of Object.entries(request.headers())) {
      expect(value).not.toMatch(/sk-or-|sk-proj-|gsk_/i);
      expect(name).not.toMatch(/openrouter|api[-_]?key/i);
    }
  });

  await saveExpression(editor);

  const storedKey = await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"));
  expect(storedKey).toBeNull();
  for (const body of sentBodies) expect(body).not.toMatch(/sk-or-|sk-proj-|gsk_/i);

  // Check with AI path already ran inside saveExpression (mock provider).
  await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
  await page.getByRole("button", { name: "I don't know" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  const familiarity = page.getByRole("button", { name: "New to me" });
  const checkAnswer = page.getByRole("button", { name: "Check answer" });
  const summary = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
  await expect(familiarity.or(checkAnswer).or(summary)).toBeVisible();
  if (await familiarity.isVisible()) await familiarity.click();
  await expect(checkAnswer.or(summary)).toBeVisible();

  // My words opens with the learner's own data, still without a browser key.
  await page.goto("/expressions");
  await expect(page.getByText(/resolve/).first()).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem("gloss.openrouter-key"))).toBeNull();
});
