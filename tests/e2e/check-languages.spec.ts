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

  await page.goto("/settings");
  const section = page.getByRole("region", { name: "Languages to check" });
  await expect(section.getByText("English", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Remove English" })).toHaveCount(0);
  await section.getByLabel("Add a language to check").selectOption("ru");
  await expect(section.getByRole("button", { name: "Remove Russian" })).toBeVisible();
  await page.reload();
  await expect(section.getByRole("button", { name: "Remove Russian" })).toBeVisible();

  sent.length = 0;
  await page.goto("/editor");
  await editor.fill(`${RUSSIAN} ${ENGLISH}`);
  await expect.poll(() => sent.join(" ")).toContain(RUSSIAN);
});
