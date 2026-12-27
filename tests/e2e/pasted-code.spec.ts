import { AFTER, BEFORE, PYTHON_SCRIPT, RUSSIAN_ASK } from "../fixtures/checked-text/script";
import { expect, joinAsNewLearner, test } from "./fixtures";

test("pasted code is not checked and costs nothing", async ({ page }) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (!/\/api\/(?:proofread|detect|learning)$/u.test(request.url())) return;
    const body = request.postDataJSON() as { text?: string; memoryOnly?: boolean };
    if (!body.memoryOnly) sent.push(body.text ?? request.url());
  });
  await joinAsNewLearner(page);
  await page.clock.install();
  const editor = page.getByRole("textbox", { name: "Your text" });
  const rail = page.getByRole("complementary", { name: "Suggestions" });
  for (const text of [PYTHON_SCRIPT, `${RUSSIAN_ASK}\n${PYTHON_SCRIPT}`]) {
    await editor.fill(text);
    // Longer than the pause before a check, an unfinished sentence included.
    await page.clock.fastForward(6_000);
    expect(sent).toEqual([]);
    await expect(rail.getByRole("button", { name: /Fix all/ })).toHaveCount(0);
  }

  await editor.fill(`${BEFORE}\n${PYTHON_SCRIPT}\n${AFTER}`);
  await expect.poll(() => sent.join(" ")).toContain(AFTER);
  expect(sent.join(" ")).not.toContain("glob");
  expect(sent.join(" ")).not.toContain("print(");
});
