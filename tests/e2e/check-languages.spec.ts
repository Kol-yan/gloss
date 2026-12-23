import { expect, joinAsNewLearner, test } from "./fixtures";

const RUSSIAN = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043a\u0430\u043a \u0442\u0432\u043e\u0438 \u0434\u0435\u043b\u0430 \u0441\u0435\u0433\u043e\u0434\u043d\u044f?";
const ENGLISH = "I will recieve the report tomorrow.";

test("only the chosen languages are sent, and the choice is kept", async ({ page }) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/api/proofread")) return;
    const body = request.postDataJSON() as { text: string; memoryOnly?: boolean };
    if (!body.memoryOnly) sent.push(body.text);
  });
  await joinAsNewLearner(page);
  const editor = page.getByRole("textbox", { name: "Your text" });
  await editor.fill(`${RUSSIAN} ${ENGLISH}`);
  await expect.poll(() => sent).toEqual([ENGLISH]);

  // The other sentence was not looked at, and the panel says so.
  const rail = page.getByRole("complementary", { name: "Suggestions" });
  await expect(rail.getByText("Russian isn't selected for checking.")).toBeVisible();
  await editor.fill(RUSSIAN);
  await expect(rail.getByText("Russian isn't selected for checking.")).toBeVisible();
  await expect(rail.getByText(/No spelling or grammar suggestions|Nothing to change/)).toHaveCount(0);
  // On a phone the panel is closed; the note stands above the check button.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail).toBeHidden();
  await expect(page.getByText("Russian isn't selected for checking.").filter({ visible: true })).toHaveCount(1);
  await page.setViewportSize(size);
  await rail.getByRole("link", { name: "Choose languages" }).click();
  await expect(page).toHaveURL("/settings#check-languages");
  const section = page.getByRole("region", { name: "Languages to check" });
  await expect(section.getByText("English", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Remove English" })).toHaveCount(0);
  await section.getByLabel("Add a language to check").selectOption("ru");
  await expect(section.getByRole("button", { name: "Remove Russian" })).toBeVisible();
  await page.reload();
  await expect(section.getByRole("button", { name: "Remove Russian" })).toBeVisible();

  sent.length = 0;
  await page.goto("/editor");
  // The text is still there. It is sent only when the learner asks for it.
  await expect(editor).toHaveValue(RUSSIAN);
  await expect(rail.getByText("isn't selected for checking")).toHaveCount(0);
  expect(sent).toEqual([]);
  await page.getByRole("button", { name: "Check with AI" }).click();
  await expect.poll(() => sent.join(" ")).toContain(RUSSIAN);
});
