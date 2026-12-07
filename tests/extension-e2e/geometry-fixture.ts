// Local fixture pages for geometry-stability.spec.ts.
// The fixture is served by the extension e2e harness from 127.0.0.1, so every
// page the test touches is local and the extension never leaves the loopback
// origin. The iframe reuses this document with ?frame=1 and renders a minimal
// field instead of the full page.

const FRAME_QUERY = "frame=1";

const FRAME_BODY = `
  <textarea class="field" id="frame-field" aria-label="Frame field">I typed somthing in a frame.</textarea>
  <div class="field rich" id="frame-rich" contenteditable="true" aria-label="Frame rich field">I typed somthing in a frame.</div>
`;

const FULL_BODY = `
  <div id="top-band" class="band">Top band</div>

  <textarea class="field" id="zoom-field" aria-label="Zoom field">I typed somthing.</textarea>

  <textarea class="field" id="self-textarea" aria-label="Self scrolling textarea"></textarea>

  <div class="field rich" id="self-rich" contenteditable="true" aria-label="Self scrolling rich field"></div>

  <div class="scroller" id="scroller">
    <textarea class="field" id="scroller-field" aria-label="Field in a scrolling container"></textarea>
  </div>

  <div class="spacer" id="page-spacer"></div>
  <textarea class="field" id="page-field" aria-label="Field on a scrolling page">I typed somthing on a scrolling page.</textarea>
  <div class="spacer" id="page-tail"></div>

  <textarea class="field" id="resize-field" aria-label="Resize field">One two three four five six seven eight nine ten somthing here.</textarea>

  <textarea class="field" id="edit-field" aria-label="Edit above field">I typed somthing.</textarea>

  <textarea class="field grow" id="grow-field" aria-label="Growing field">I typed somthing.</textarea>

  <div id="move-wrap">
    <div id="move-marker" class="marker">Layout marker</div>
    <textarea class="field" id="move-field" aria-label="Field moved by layout">I typed somthing before the banner.</textarea>
  </div>

  <div id="late-layout">
    <div id="late-copy">Your page is ready.</div>
    <textarea class="field" id="late-field" aria-label="Field moved by late text">I typed somthing after the notice.</textarea>
  </div>

  <textarea class="field" id="apply-scroll-textarea" aria-label="Apply scrolling textarea"></textarea>
  <div class="field rich" id="apply-scroll-rich" contenteditable="true" aria-label="Apply scrolling rich field"></div>
  <input class="field" id="apply-scroll-input" type="text" aria-label="Apply scrolling input" value="A long sentence scrolls horizontally before the typo somthing.">

  <textarea class="field" id="apply-edit-textarea" aria-label="Apply edited textarea">I typed somthing.</textarea>
  <div class="field rich" id="apply-edit-rich" contenteditable="true" aria-label="Apply edited rich field">I typed somthing.</div>
  <input class="field" id="apply-edit-input" type="text" aria-label="Apply edited input" value="I typed somthing.">

  <iframe id="frame" title="Local iframe fixture" src="/?${FRAME_QUERY}"></iframe>

  <div class="spacer"></div>
`;

const SCRIPT = `
  const TARGET = "somthing";
  const sentence = (index, targetLine, prefix) => index === targetLine
    ? "I see " + prefix + index + ": " + TARGET + "."
    : "I see " + prefix + index + ": plain text.";
  const lines = (count, targetLine, prefix) => Array.from({ length: count }, (_, index) =>
    sentence(index, targetLine, prefix)
  ).join("\\n");
  const richLines = (count, targetLine) => Array.from({ length: count }, (_, index) =>
    "<div>" + sentence(index, targetLine, "line ") + "</div>"
  ).join("");

  if (location.search.includes("${FRAME_QUERY}")) {
    document.title = "Local frame fixture";
  } else {
    document.title = "Local geometry fixture";
    document.getElementById("self-textarea").value = lines(40, 1, "line ");
    document.getElementById("self-rich").innerHTML = richLines(30, 1);
    document.getElementById("scroller-field").value = lines(12, 1, "row ");
    document.getElementById("apply-scroll-textarea").value = lines(30, 14, "line ");
    document.getElementById("apply-scroll-rich").innerHTML = richLines(24, 12);

    const grow = document.getElementById("grow-field");
    const fitGrow = () => {
      grow.style.height = "auto";
      grow.style.height = grow.scrollHeight + "px";
    };
    grow.addEventListener("input", fitGrow);
    requestAnimationFrame(fitGrow);
  }
`;

const STYLES = `
  :root { color-scheme: light; }
  body {
    margin: 0;
    min-height: 100vh;
    background: #fff;
    color: #111;
    font: 16px/24px "Courier New", monospace;
  }
  .band {
    box-sizing: border-box;
    height: 30px;
    padding: 4px 12px;
    border-bottom: 1px solid #99a;
    background: #eef4f4;
  }
  .field {
    display: block;
    box-sizing: border-box;
    width: 300px;
    height: 96px;
    margin: 20px;
    padding: 9px 12px;
    border: 2px solid #667;
    background: #fff;
    color: #111;
    font: 16px/24px "Courier New", monospace;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: break-word;
  }
  .rich { min-height: 96px; }
  #resize-field { width: calc(100% - 40px); height: 96px; }
  .grow { height: 44px; overflow: hidden; }
  .scroller {
    box-sizing: border-box;
    width: 340px;
    height: 96px;
    margin: 20px;
    overflow: auto;
    border: 1px solid #99a;
  }
  #scroller-field { width: 300px; height: 180px; margin: 4px; }
  #frame { display: block; width: 480px; height: 250px; margin: 20px; border: 1px solid #99a; }
  #zoom-field { padding: 13px 19px; font: 18px/28px Georgia, serif; letter-spacing: 1.35px; }
  #apply-scroll-textarea { padding: 15px 17px; font: 18px/29px Arial, sans-serif; letter-spacing: .8px; }
  #apply-scroll-input { padding: 8px 19px; font: 17px/25px Verdana, sans-serif; letter-spacing: 1.1px; }
  .marker { height: 24px; margin: 20px; background: #f4eeee; }
  .banner { height: 90px; margin: 20px; background: #ddebf7; border: 1px solid #7aa; }
  #late-layout {
    box-sizing: border-box;
    width: 540px;
    height: 640px;
    margin: 20px;
    padding: 12px;
    overflow: hidden;
    border: 1px solid #99a;
    background: #f8f8f8;
  }
  #late-copy { width: 480px; font: 18px/28px Arial, sans-serif; }
  #late-field { margin-top: 20px; }
  .spacer { height: 500px; }
  #page-tail { height: 700px; }
`;

export const GEOMETRY_FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Local geometry fixture</title>
  <style>${STYLES}</style>
</head>
<body>
  ${FULL_BODY}
  <script>
    if (location.search.includes("${FRAME_QUERY}")) {
      document.body.innerHTML = ${JSON.stringify(FRAME_BODY)};
    }
    ${SCRIPT}
  </script>
</body>
</html>
`;

export const E_LAYOUT_FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Local underline layout fixture</title>
  <style>
    :root { color-scheme: light; }
    body { margin: 0; padding: 24px; background: #f4f7f6; color: #18302e; font: 15px/1.5 Arial, sans-serif; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 20px; color: #526260; }
    .layouts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    .layout { min-width: 0; padding: 16px; border: 1px solid #d5dfdc; border-radius: 12px; background: #fff; }
    label { display: block; margin-bottom: 10px; font-weight: 700; }
    input, textarea { box-sizing: border-box; display: block; width: 100%; min-height: 84px; padding: 13px 19px; border: 2px solid #78908c; border-radius: 7px; background: #fff; color: #172421; font: 18px/28px Georgia, serif; letter-spacing: 1.2px; }
    textarea { resize: none; white-space: pre-wrap; }
    #e-single { min-height: 54px; white-space: pre; }
    .nested { height: 102px; overflow: auto; border: 1px solid #c1d0cd; padding: 6px; }
    #e-nested { width: 380px; }
    @media (max-width: 700px) { body { padding: 14px; } .layouts { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <h1>Underline alignment samples</h1>
  <p>Local fixture only. The same marked word is shown in three field layouts.</p>
  <main class="layouts">
    <section class="layout">
      <label for="e-flow">Wrapped textarea · page flow</label>
      <textarea id="e-flow" aria-label="Wrapped textarea"></textarea>
    </section>
    <section class="layout">
      <label for="e-nested">Scrollable textarea · nested layout</label>
      <div class="nested"><textarea id="e-nested" aria-label="Scrollable textarea" wrap="off"></textarea></div>
    </section>
    <section class="layout">
      <label for="e-single">Single-line input · wide font spacing</label>
      <input id="e-single" aria-label="Single-line input" type="text">
    </section>
  </main>
</body>
</html>`;
