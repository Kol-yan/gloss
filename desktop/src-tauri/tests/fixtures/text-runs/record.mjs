// Records the accessibility tree of two synthetic rich editors in a headless
// Chromium, with the place of every visual line, as fixtures for
// `src/auto_check/text_runs.rs`. The text is written here; no real page, app
// or person is read. Usage, from the repository root:
//   node desktop/src-tauri/tests/fixtures/text-runs/record.mjs
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const sentence = (n) => `Item ${n}: she have went to the market yesterday and buy some apple for her neighbor.`;

const wrapped = [
  "<p>Hello team, yesterday we <b>was going to discuss</b> about the new plan for the office kitchen.</p>",
  "<p><br></p>",
  "<ul><li>She go to school every day and he like it very much.</li><li>Short one.</li></ul>",
  "<p>The last line have averyveryverylongwordthatdoesnotfitintooneline here.</p>",
].join("");
const long = Array.from({ length: 90 }, (_, n) =>
  `<p>${sentence(n * 4)} ${sentence(n * 4 + 1)} <i>${sentence(n * 4 + 2)}</i> ${sentence(n * 4 + 3)}</p>`).join("");

const profile = await mkdtemp(path.join(os.tmpdir(), "gloss-text-runs-"));
const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 900, height: 700 } });
try {
  const page = context.pages()[0] ?? (await context.newPage());
  const session = await context.newCDPSession(page);
  for (const [name, html, width] of [["wrapped", wrapped, 330], ["long", long, 620]]) {
    await page.setContent(`<style>body{margin:20px}#e{width:${width}px;font:15px/22px Menlo,monospace;overflow-wrap:break-word}</style>
      <div id="e" contenteditable="true" role="textbox" aria-multiline="true">${html}</div>`);
    await page.focus("#e");
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const field = nodes.find((node) => node.role?.value === "textbox");
    const record = async (node) => {
      const role = node.role?.value;
      if (role === "StaticText") return { text: node.name.value, lines: await lines(session, node.backendDOMNodeId) };
      if (role === "InlineTextBox" || role === "LineBreak") return null;
      const children = [];
      for (const id of node.childIds ?? []) {
        const child = byId.get(id) && (await record(byId.get(id)));
        if (child) children.push(child);
      }
      return { children };
    };
    const tree = await record(field);
    const value = await page.evaluate(() => document.querySelector("#e").innerText);
    await writeFile(path.join(here, `${name}.json`), `${JSON.stringify({ value, children: tree.children })}\n`);
    console.log(`${name}: ${value.length} units, ${nodes.length} nodes`);
  }
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}

/** `[start, end, x, y, width, height]` of each visual line of one text node. */
async function lines(session, backendNodeId) {
  const { object } = await session.send("DOM.resolveNode", { backendNodeId });
  const { result } = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    returnByValue: true,
    functionDeclaration: `function () {
      const lines = [];
      const range = document.createRange();
      for (let at = 0; at < this.length; at += 1) {
        range.setStart(this, at);
        range.setEnd(this, at + 1);
        const rect = range.getClientRects()[0];
        if (!rect || rect.width === 0) continue;
        const last = lines.at(-1);
        if (last && Math.abs(last[3] - rect.y) < 1) {
          last[1] = at + 1;
          last[4] = rect.right - last[2];
        } else lines.push([at, at + 1, rect.x, rect.y, rect.width, rect.height]);
      }
      return lines.map((line) => line.map((n) => Math.round(n * 100) / 100));
    }`,
  });
  return result.value;
}
