import { prose } from "../helpers/large-text";
import { Editor, expect, joinAsNewLearner, test } from "./fixtures";

test("a large text waits for Check with AI, what is typed next does not", async ({ page }) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (!/\/api\/(?:proofread|detect)$/u.test(request.url())) return;
    const body = request.postDataJSON() as { text?: string; sentences?: string[]; memoryOnly?: boolean };
    if (!body.memoryOnly) sent.push(...(body.sentences ?? [body.text ?? request.url()]));
  });
  await joinAsNewLearner(page);
  await page.clock.install();
  const editor = new Editor(page);
  await editor.write(prose(2600));
  // Longer than the pause before a check, an unfinished sentence included.
  await page.clock.fastForward(6_000);
  expect(sent).toEqual([]);

  await editor.text.press("ControlOrMeta+End");
  await editor.text.pressSequentially(" She go home yesterday.");
  await expect.poll(() => sent).toEqual(["She go home yesterday."]);

  await editor.checkButton.click();
  await expect.poll(() => sent.length).toBeGreaterThan(25);
  await expect(editor.checkButton).toBeEnabled();
  expect(new Set(sent).size).toBe(sent.length);
  const once = sent.length;

  // Taken out and put back: no second question and no second request.
  const text = await editor.text.inputValue();
  await editor.write("");
  await editor.write(text);
  await page.clock.fastForward(6_000);
  expect(sent).toHaveLength(once);
});
