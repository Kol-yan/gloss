// Local fixture for native-field-offsets.spec.ts.
//
// A board-style single-line input plus a textarea and a contenteditable
// editor, all sharing one typographic setup: padding, borders, text-indent,
// letter-spacing and the committed Brygada 1918 web font (embedded as a
// data: URL by the spec so the harness loopback server stays closed). The
// sentence "Very interesting. Thnks!" with an NFC/decomposed accent pair
// before the flagged word pins offset normalisation. Fields are stacked
// vertically so each one fits the viewport.

export const FLAG_SENTENCE = "Very interesting. Thnks!";

export function buildNativeFieldOffsetsFixture(fontDataUrl: string): string {
  const style = `
    :root { color-scheme: light; }
    body { margin: 0; padding: 24px; background: #fff; color: #111; }
    @font-face {
      font-family: "Brygada 1918";
      src: url("${fontDataUrl}") format("woff2");
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }
    .field {
      display: block;
      box-sizing: border-box;
      width: min(420px, 100%);
      margin: 0 0 28px;
      padding: 9px 19px;
      border: 2px solid #667;
      background: #fff;
      color: #111;
      font: 18px/28px "Brygada 1918", Georgia, serif;
      letter-spacing: 1.2px;
      text-indent: 12px;
    }
    .board-input {
      height: 46px;
      white-space: pre;
      overflow-x: auto;
    }
    #board-area {
      height: 120px;
      white-space: pre-wrap;
      overflow: auto;
    }
    #board-rich {
      min-height: 96px;
      overflow: auto;
    }
    .t-center { text-align: center; }
    .t-right { text-align: right; }
    .short-row { width: min(720px, 100%); }
    #short-indent { text-indent: 40px; letter-spacing: 3px; }
    #short-upper { text-transform: uppercase; }
    #short-caps { font-variant-caps: small-caps; }
    #short-csszoom { zoom: 1.25; }
  `;
  const accentNfc = "Caf\u00e9";
  const accentDecomposed = "Cafe\u0301";
  // NFC and decomposed accents precede the flagged word so a UTF-16 versus
  // code-point mix-up shifts every later offset.
  const runUp = `${accentNfc} ${accentDecomposed} notes. `;
  const inputValue = `${runUp}${FLAG_SENTENCE} ${"padding ".repeat(10)}tail.`;
  const areaValue = `${runUp}First line.\n${FLAG_SENTENCE}\n${"wrapped ".repeat(20)}tail.`;
  const shortValue = `Caf\u00e9 Cafe\u0301 ok. ${FLAG_SENTENCE}`;
  const trailValue = `${shortValue}   `;
  const esc = (value: string): string =>
    value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
  const escText = (value: string): string => esc(value).replace(/\n/gu, "<br>");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Native field offsets fixture</title>
  <style>${style}</style>
</head>
<body>
  <input class="field board-input" id="board-input" type="text" aria-label="Board input" value="${esc(inputValue)}">
  <input class="field board-input t-center" id="board-input-center" type="text" aria-label="Board input centered" value="${esc(inputValue)}">
  <input class="field board-input t-right" id="board-input-right" type="text" aria-label="Board input right aligned" value="${esc(inputValue)}">
  <textarea class="field" id="board-area" aria-label="Board textarea">${esc(areaValue)}</textarea>
  <div class="field" id="board-rich" contenteditable="true" aria-label="Board rich field">${escText(`${runUp}First line.\n${FLAG_SENTENCE}\n${"wrapped ".repeat(20)}tail.`)}</div>
  <input class="field short-row" id="short-left" type="text" aria-label="Short left input" value="${esc(shortValue)}">
  <input class="field short-row t-center" id="short-center" type="text" aria-label="Short centered input" value="${esc(shortValue)}">
  <input class="field short-row t-right" id="short-right" type="text" aria-label="Short right input" value="${esc(shortValue)}">
  <input class="field short-row" id="short-indent" type="text" aria-label="Short indented input" value="${esc(shortValue)}">
  <input class="field short-row" id="short-trail" type="text" aria-label="Short trailing spaces input" value="${esc(trailValue)}">
  <input class="field short-row" id="short-upper" type="text" aria-label="Short uppercase input" value="${esc(shortValue)}">
  <input class="field short-row" id="short-caps" type="text" aria-label="Short small caps input" value="${esc(shortValue)}">
  <input class="field short-row" id="short-csszoom" type="text" aria-label="Short CSS zoom input" value="${esc(shortValue)}">
  <input class="field short-row" id="norm-nfc" type="text" aria-label="NFC accent input" value="${esc(`Caf\u00e9 ok. ${FLAG_SENTENCE}`)}">
  <input class="field short-row" id="norm-nfd" type="text" aria-label="Decomposed accent input" value="${esc(`Cafe\u0301 ok. ${FLAG_SENTENCE}`)}">
</body>
</html>
`;
}
