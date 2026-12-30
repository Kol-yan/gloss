import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { MOCK_RAW_ERROR_DETAIL } from "@/server/models/mock-provider";

// One spelling mistake followed by a correct sentence.
export const SAMPLE_TEXT = "I will recieve the report tomorrow. We need to fix the problem soon.";

// Signs a new browser in, so every test works as a learner of its own: no
// suggestions or saved expressions carry over between tests.
export async function joinAsNewLearner(page: Page): Promise<void> {
  // The privacy page starts no session by itself.
  await page.goto("/privacy");
  expect(await page.evaluate(async () => (await fetch("/api/access/local", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  })).status)).toBe(200);
  await page.goto("/onboarding");
  await waitForOnboardingHydration(page);
  await expect(page.getByRole("heading", { name: "Nice to meet you." })).toBeVisible();
  // Editor and expression tests work on the editor itself, so open it directly.
  // It offers AI once it knows the session.
  const session = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/me");
  await page.goto("/editor");
  await expect(page.getByRole("textbox", { name: "Your text" })).toBeEditable();
  expect((await session).status()).toBe(200);
  // The answer has to reach the page too: text typed before that is not checked by itself.
  await expect(page.getByRole("button", { name: "Dictate" })).toBeEnabled();
}

// A server-rendered onboarding button can be visible before React attaches its
// click handler. The history marker is written by the mounted client effect; it
// outlives a reload, so the page's own elements have to belong to React as well.
export async function waitForOnboardingHydration(page: Page): Promise<void> {
  await expect.poll(
    async () => {
      try {
        return await page.evaluate(() => {
          const content = document.querySelector(".onboarding-window");
          return (window.history.state as { onboarding?: unknown } | null)?.onboarding === true
            && content !== null && Object.keys(content).some((key) => key.startsWith("__reactFiber$"));
        });
      } catch (error) {
        // A redirect can replace the document between polling and evaluation.
        if (error instanceof Error && error.message.includes("Execution context was destroyed")) return false;
        throw error;
      }
    },
    { message: "Onboarding should hydrate before interaction" },
  ).toBe(true);
}

// Editor and expression tests start after onboarding; onboarding itself has a
// separate browser suite that follows every learner-facing step.
export async function finishOnboardingSetup(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const roundResponse = await fetch("/api/onboarding/word-check");
    if (!roundResponse.ok) throw new Error("Could not prepare onboarding");
    const round = await roundResponse.json();
    const answersResponse = await fetch("/api/onboarding/word-check", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answers: round.entries.map((entry: { id: string }) => ({ id: entry.id, answer: "use" })) }),
    });
    if (!answersResponse.ok) throw new Error("Could not answer onboarding");
    const completeResponse = await fetch("/api/onboarding/complete", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (!completeResponse.ok) throw new Error("Could not complete onboarding");
  });
}

export class Editor {
  readonly text: Locator;
  readonly rail: Locator;
  readonly checkButton: Locator;

  constructor(readonly page: Page) {
    this.text = page.getByRole("textbox", { name: "Your text" });
    this.rail = page.getByRole("complementary", { name: "Suggestions" });
    this.checkButton = page.getByRole("button", { name: "Check with AI" });
  }

  async write(text: string): Promise<void> {
    await this.text.fill(text);
  }

  // Switching tabs asks the simulator for the sentence analysis, so cards for
  // the flagged sentences appear without pressing Check with AI.
  async openAiTab(): Promise<void> {
    await this.page.getByRole("tab", { name: /^AI/ }).click();
  }

  // A Style card in the rail. Its button names only the new sentence.
  styleCard(rewritten: string): Locator {
    return this.rail
      .locator("li[data-suggestion-id]")
      .filter({ has: this.page.getByRole("button", { name: `Apply: ${rewritten}`, exact: true }) });
  }

  // A cloud suggestion card in the rail, found by the words it changes.
  aiCard(original: string): Locator {
    return this.rail
      .locator("li[data-suggestion-id]")
      .filter({ has: this.page.getByRole("button", { name: new RegExp(`^Apply: ${escapeRegExp(original)} to `) }) });
  }
}

// Saves "resolve" through the capture path behind "Add to My words": a
// correct sentence no longer offers a synonym, so a word is saved by
// selecting it, not by accepting a wording suggestion. The learner knows
// the word but does not use it yet, so it starts as ready to use. Practice
// then starts from the practice page, as it does for a person.
export async function saveExpression(editor: Editor): Promise<void> {
  const saved = await editor.page.evaluate(async () => {
    const response = await fetch("/api/expressions/capture", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "resolve",
        meaning: "to find a solution to a problem",
        sentence: "We need to resolve the problem soon.",
        familiarity: "known_unused",
      }),
    });
    return response.status;
  });
  expect(saved, "Add to My words should save the selected word").toBe(200);

  await editor.page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Practice" }).click();
  await expect(editor.page).toHaveURL("/practice");
  await expect(editor.page.getByRole("region", { name: "Practice session" })).toBeVisible();
  await expect(editor.page.getByRole("button", { name: /^Check/ })).toBeVisible();
}

// What a provider might send back when it breaks. None of it may reach the page.
const RAW_ERROR_PATTERNS: RegExp[] = [
  new RegExp(escapeRegExp(MOCK_RAW_ERROR_DETAIL)),
  /traceback/i,
  /internal server error/i,
  /\bHTTP \d{3}\b/,
  /\b\w+Error\b/,
  /provider answered/i,
  /fetch failed/i,
  /model_unavailable|invalid_output|envelope_not_json/,
  /\bat \S+ \(/,
  /<\/?(?:html|body)\b/i,
  /\{\s*"error"/,
];

export async function expectNoRawErrorText(page: Page): Promise<void> {
  const visible = await page.locator("body").innerText();
  for (const pattern of RAW_ERROR_PATTERNS) expect(visible).not.toMatch(pattern);
  // Not hidden in the markup either.
  const markup = await page.content();
  expect(markup).not.toContain(MOCK_RAW_ERROR_DETAIL);
  expect(markup).not.toMatch(/traceback/i);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const test = base.extend<{ editor: Editor }>({
  editor: async ({ page }, provide) => {
    await joinAsNewLearner(page);
    await finishOnboardingSetup(page);
    await provide(new Editor(page));
  },
});

export { expect };
