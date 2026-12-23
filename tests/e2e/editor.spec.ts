import { SAMPLE_TEXT, expect, test } from "./fixtures";

// The spelling mistake is found on this device and by the cloud checker. The
// editor shows such a fix once, as the device's own, whichever answers first;
// so these tests wait for both before they look at a card.
test("checks the text after a typing pause and shows each fix once", async ({ editor }) => {
  await editor.write(SAMPLE_TEXT);

  await editor.openAiTab();
  const expression = editor.aiCard("fix");
  await expect(expression).toContainText("Expression");
  await expect(expression).toContainText("sounds more precise when you talk about problems at work.");

  await editor.page.getByRole("tab", { name: /^Checks/ }).click();
  const spelling = editor.aiCard("recieve");
  await expect(spelling).toHaveCount(1);
  await expect(spelling).toContainText("Error");
  await editor.openAiTab();
  await expect(expression).toBeVisible();
  await expect(spelling).toHaveCount(0);
});

test("applies one suggestion and dismisses another", async ({ editor }) => {
  await editor.write(SAMPLE_TEXT);
  await editor.openAiTab();
  const expression = editor.aiCard("fix");
  await expect(expression).toBeVisible();

  await editor.page.getByRole("tab", { name: /^Checks/ }).click();
  const fix = editor.aiCard("recieve");
  await fix.getByRole("button", { name: "Apply: recieve to receive" }).first().click();
  await expect(editor.text).toHaveValue("I will receive the report tomorrow. We need to fix the problem soon.");
  await expect(fix).toHaveCount(0);
  await expect(editor.rail.getByText("Applied: receive")).toBeVisible();

  await editor.openAiTab();
  await expression.getByRole("button", { name: /^Dismiss: / }).click();
  await expect(expression).toHaveCount(0);
  await expect(editor.rail.getByText("Dismissed.")).toBeVisible();
  await expect(editor.text).toHaveValue("I will receive the report tomorrow. We need to fix the problem soon.");
  // Nothing is offered for practice from a dismissed expression.
  await expect(editor.rail.getByRole("region", { name: "Try using this yourself" })).toHaveCount(0);
});

test("shows shared local spelling candidates and remembers words in this browser", async ({ editor }) => {
  await editor.text.pressSequentially("I wrote somthing and wrd.");
  await expect(editor.rail.getByRole("button", { name: "Apply: somthing to something" })).toBeVisible();
  await expect(editor.rail.getByRole("button", { name: "Apply: wrd to word" })).toBeVisible();

  await editor.rail.getByRole("button", { name: "Add somthing to dictionary" }).click();
  await expect.poll(() => editor.page.evaluate(() => localStorage.getItem("gloss-personal-dictionary-v1")))
    .toBe('["somthing"]');
  await expect(editor.rail.getByRole("button", { name: "Apply: somthing to something" })).toHaveCount(0);

  await editor.page.reload();
  const field = editor.page.getByRole("textbox", { name: "Your text" });
  await expect(field).toBeEditable();
  await field.pressSequentially("We talked about somthing again.");
  await expect(editor.rail.getByRole("button", { name: "Apply: somthing to something" })).toHaveCount(0);
});
