import { expect, test } from "./fixtures";

// One text with three sentences the checker treats differently: a spelling
// mistake, a correct sentence, and a correct but heavy sentence. The mistake
// is found on this device and by the cloud checker; the correct sentence
// gets no synonym; the heavy one gets a clearer version in the AI tab.
const HEAVY_SENTENCE = "I am writing to you in order to inform you that the meeting that was planned for Tuesday has been moved to Thursday.";
const CLEAR_SENTENCE = "The meeting planned for Tuesday has been moved to Thursday.";
const TEXT_WITH_A_REWRITE = `I will recieve the report tomorrow. We need to fix the problem soon. ${HEAVY_SENTENCE}`;
const CORRECTED_TEXT = `I will receive the report tomorrow. We need to fix the problem soon. ${HEAVY_SENTENCE}`;

test("shows each fix once and offers clarity without replacing synonyms", async ({ editor }) => {
  await editor.write(TEXT_WITH_A_REWRITE);
  // A full check asks the cloud checker about the whole text, heavy sentence
  // included; its rewrite card proves the cloud answer has arrived.
  await editor.checkButton.click();

  const rewrite = editor.styleCard(CLEAR_SENTENCE);
  await expect(rewrite).toBeVisible();
  await expect(rewrite).toContainText("Style");
  // The words that go stand in the same sentence, struck out.
  await expect(rewrite.locator("del").first()).toBeVisible();
  await expect(rewrite).toContainText("The long opening hides the news, so the reader has to look for it.");
  // The correct sentence keeps its wording: no synonym is offered for "fix".
  await expect(editor.aiCard("fix")).toHaveCount(0);
  await expect(editor.text).toHaveValue(TEXT_WITH_A_REWRITE);

  await editor.page.getByRole("tab", { name: /^Checks/ }).click();
  const spelling = editor.aiCard("recieve");
  await expect(spelling).toHaveCount(1);
  await expect(spelling).toContainText("Error");
  await editor.openAiTab();
  await expect(rewrite).toBeVisible();
  await expect(spelling).toHaveCount(0);
});

test("applies one suggestion and dismisses another", async ({ editor }) => {
  await editor.write(TEXT_WITH_A_REWRITE);
  await editor.checkButton.click();
  const rewrite = editor.styleCard(CLEAR_SENTENCE);
  await expect(rewrite).toBeVisible();

  await editor.page.getByRole("tab", { name: /^Checks/ }).click();
  const fix = editor.aiCard("recieve");
  await fix.getByRole("button", { name: "Apply: recieve to receive" }).first().click();
  // Only the mistake changes; the correct and heavy sentences stay as written.
  await expect(editor.text).toHaveValue(CORRECTED_TEXT);
  await expect(fix).toHaveCount(0);
  await expect(editor.rail.getByText("Applied: receive")).toBeVisible();

  await editor.openAiTab();
  await rewrite.getByRole("button", { name: /^Dismiss: / }).click();
  await expect(rewrite).toHaveCount(0);
  await expect(editor.rail.getByText("Dismissed.")).toBeVisible();
  await expect(editor.text).toHaveValue(CORRECTED_TEXT);
  // Nothing is offered for practice from dismissed advice.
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
