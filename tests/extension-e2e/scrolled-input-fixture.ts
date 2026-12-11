// Fixture for scrolled-input.spec.ts.
//
// The owner's sentence is longer than a single-line field, so Chromium scrolls
// the field when the caret moves to the end. The plain field here is narrower
// than the text on desktop and phone. The proofread mock answers only for the
// two flagged words of the sentence; every other request gets no suggestion.

export const SCROLLED_INPUT_SENTENCE = "She go to work yesterday and buyed a apple. I want to explain you the situation. Their is many reasons why we should of left earlier.";

export const PROOFREAD_FLAGS = [
  { original: "Their", replacement: "There", reason: "Use the correct word." },
  { original: "should of", replacement: "should have", reason: "Use the standard form." },
] as const;

export function buildScrolledInputFixture(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Scrolled input fixture</title>
  <style>
    body { margin: 0; padding: 40px 24px; background: #fff; color: #111; font: 16px/1.5 Georgia, "Times New Roman", serif; }
    #plain-input {
      display: block;
      box-sizing: border-box;
      width: min(480px, 100%);
      height: 44px;
      margin: 0;
      padding: 9px 12px;
      border: 1px solid #889;
      background: #fff;
      color: #111;
      font: 16px/24px Georgia, "Times New Roman", serif;
    }
  </style>
</head>
<body>
  <input id="plain-input" type="text" aria-label="Plain scrolled input">
</body>
</html>`;
}

export function proofreadBody(text: string): { textHash: string; suggestions: unknown[] } {
  const suggestions = PROOFREAD_FLAGS.flatMap((flag) => {
    const start = text.indexOf(flag.original);
    if (start < 0) return [];
    return [{
      id: `e-scrolled-${start}`,
      category: "error",
      start,
      end: start + flag.original.length,
      original: flag.original,
      replacement: flag.replacement,
      reason: flag.reason,
      meaningChange: false,
    }];
  });
  return { textHash: "a".repeat(64), suggestions };
}
