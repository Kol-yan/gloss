// The extension in real editor libraries, driven only by keyboard and mouse.
// A fix must land in the editor's own document model, leave the caret where
// the person was writing, and stay one step of the editor's own undo.
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildEditorPage } from "./editors/bundle";
import { startHarness, type Harness } from "./harness";

const TEXT = "This is somthing good. My freind is here.";
const FIXED = "This is something good. My freind is here.";
const ALL_FIXED = "This is something good. My friend is here.";
const UNDO = process.platform === "darwin" ? "Meta+z" : "Control+z";
const SHOTS = process.env.GLOSS_EDITOR_SHOTS_DIR?.trim() ?? "";
const EDITORS = ["prosemirror", "tiptap", "quill", "lexical", "slate", "draft", "mail"];

let packageParent = "";
let extensionPath = "";
let fixtureHtml = "";
let harness: Harness;
let page: Page;
let cdp: CDPSession;

test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  test.setTimeout(240_000);
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-editors-package-"));
  extensionPath = path.join(packageParent, "extension");
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPath },
  });
  fixtureHtml = await buildEditorPage();
});
test.afterAll(async () => { if (packageParent) await rm(packageParent, { recursive: true, force: true }); });
// A browser of its own: the extension sends only a few AI checks a minute.
test.beforeEach(async () => {
  harness = await startHarness({ extensionPath, fixtureHtml });
  await harness.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: harness.fixtureOrigin });
  page = await harness.context.newPage();
  cdp = await harness.context.newCDPSession(page);
  await cdp.send("Accessibility.enable");
});
test.afterEach(async () => { await harness?.close(); });

type AxNode = { role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number };
type DomNode = {
  nodeName: string; backendNodeId: number; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[];
};
type Box = { left: number; top: number; right: number; bottom: number };

async function button(name: RegExp): Promise<AxNode | undefined> {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree") as { nodes: AxNode[] };
  return nodes.find((node) => node.role?.value === "button" && name.test(node.name?.value ?? ""));
}

async function boxOf(backendNodeId: number): Promise<Box> {
  const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId });
  const [left, top, right, , , bottom] = model.border;
  return { left, top, right, bottom };
}

async function buttonPoint(name: RegExp): Promise<{ x: number; y: number } | null> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: DomNode };
  const hosts = [root];
  while (hosts.length) {
    const node = hosts.pop()!;
    if (node.nodeName !== "GLOSS-WRITING-PANEL" && node.nodeName !== "GLOSS-UI") {
      hosts.push(...(node.children ?? []));
      continue;
    }
    const shadow = node.shadowRoots?.[0];
    if (!shadow) continue;
    const { object: { objectId } } = await cdp.send("DOM.resolveNode", { backendNodeId: shadow.backendNodeId });
    if (!objectId) continue;
    try {
      // Resolve the stable shadow root. Find the live button and read its hit
      // point in one browser turn, even if the rail rebuilt its children.
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function (pattern, flags) {
          const name = new RegExp(pattern, flags);
          for (const button of this.querySelectorAll('button:not(:disabled)')) {
            if (!name.test(button.getAttribute('aria-label') || button.textContent.trim())) continue;
            const rect = button.getBoundingClientRect();
            const x = rect.x + rect.width / 2;
            const y = rect.y + rect.height / 2;
            if (rect.width && rect.height && button.contains(this.elementFromPoint(x, y))) return { x, y };
          }
          return null;
        }`,
        arguments: [{ value: name.source }, { value: name.flags }],
        returnByValue: true,
      });
      if (result.value) return result.value;
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId });
    }
  }
  return null;
}

async function press(name: RegExp, duringPress?: () => Promise<void>): Promise<void> {
  const hit: { point: Awaited<ReturnType<typeof buttonPoint>> } = { point: null };
  await expect.poll(async () => {
    hit.point = await buttonPoint(name);
    return hit.point !== null;
  }, { message: `hit point for button ${name}` }).toBe(true);
  if (!hit.point) throw new Error(`Button ${name} has no hit point`);
  const { x, y } = hit.point;
  if (!duringPress) {
    await page.mouse.click(x, y);
    return;
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  try { await duringPress(); }
  finally { await page.mouse.up(); }
}

// The extension draws in a closed shadow root, so its lines are read through
// the browser's own protocol.
async function underlines(): Promise<Box[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: DomNode };
  const boxes: Box[] = [];
  const queue: Array<{ node: DomNode; own: boolean }> = [{ node: root, own: false }];
  while (queue.length) {
    const { node, own } = queue.shift()!;
    const inside = own || node.nodeName === "GLOSS-UI";
    const at = node.attributes?.indexOf("class") ?? -1;
    if (inside && at >= 0 && node.attributes![at + 1].split(" ").includes("gs-line")
      && !node.attributes![at + 1].includes("is-waiting")) {
      // A line can be redrawn between the two reads.
      await boxOf(node.backendNodeId).then((box) => boxes.push(box), () => undefined);
    }
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) queue.push({ node: child, own: inside });
  }
  return boxes;
}

async function wordBox(word: string): Promise<Box | null> {
  return page.evaluate((target) => {
    const walker = document.createTreeWalker(document.querySelector("#place")!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = (walker.currentNode as Text).data.indexOf(target);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(walker.currentNode, at);
      range.setEnd(walker.currentNode, at + target.length);
      const { left, top, right, bottom } = range.getBoundingClientRect();
      return { left, top, right, bottom };
    }
    return null;
  }, word);
}

async function underlined(word: string): Promise<boolean> {
  const box = await wordBox(word);
  return box !== null && (await underlines()).some((line) => Math.abs(line.left - box.left) < 2
    && Math.abs(line.right - box.right) < 2 && Math.abs(line.bottom - box.bottom) < 5);
}

const badgeCount = async () => Number(/, (\d+) corrections?/.exec((await button(/^Open gloss writing suggestions/))?.name?.value ?? "")?.[1] ?? 0);
const model = (editor: string) => page.evaluate((name) => (window as unknown as {
  __editors: Record<string, { text(): string }>;
}).__editors[name].text().replace(/\u00a0/g, " "), editor);
const shown = () => page.evaluate(() => (document.querySelector("#reply") ?? document.querySelector("[contenteditable]"))!
  .textContent!.replace(/[\u00a0]/g, " ").replace(/\ufeff/g, ""));

async function start(editor: string): Promise<void> {
  await page.goto(`${harness.fixtureOrigin}/?editor=${editor}`);
  const field = page.locator("[contenteditable='true']").first();
  await expect(field).toBeVisible();
  if (editor === "mail") await page.locator("#reply").click();
  else await field.click();
  // Text from before the extension runs in the page counts as the page's own.
  await expect.poll(async () => Boolean(await button(/^Open gloss writing suggestions/)), { timeout: 20_000 }).toBe(true);
  await page.keyboard.type(TEXT, { delay: 15 });
  await expect.poll(() => model(editor)).toBe(TEXT);
}

async function shot(name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `X-${name}.png`) });
}

async function expectText(editor: string, text: string): Promise<void> {
  await expect.poll(() => model(editor), { message: "the editor's own model" }).toBe(text);
  await expect.poll(shown, { message: "the text on the page" }).toBe(text);
}

for (const editor of EDITORS) {
  test(`${editor}: underline, fix, go on typing, undo`, async () => {
    await start(editor);
    await expect.poll(() => underlined("somthing"), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => underlined("freind"), { timeout: 15_000 }).toBe(true);
    const before = await badgeCount();
    await shot(`editor-${editor}-underlines`);
    const word = (await wordBox("somthing"))!;
    await page.mouse.move(word.left + 20, word.top + 10, { steps: 4 });
    await press(/^Accept: somthing to something/);
    await expectText(editor, FIXED);
    await expect.poll(() => underlined("something")).toBe(false);
    await expect.poll(badgeCount).toBe(before - 1);

    // Typing goes on at the end, where the person was.
    await page.mouse.move(5, 5);
    await page.keyboard.type(" I goed home.", { delay: 15 });
    await expectText(editor, `${FIXED} I goed home.`);
    await expect.poll(() => underlined("goed"), { timeout: 15_000 }).toBe(true);
    expect(await underlined("freind")).toBe(true);
    await expect.poll(async () => (await badgeCount()) - (await underlines()).length).toBe(0);

    // The editor's own undo goes back through the typing and the fix.
    await expect.poll(async () => {
      if (await model(editor) !== TEXT) await page.keyboard.press(UNDO);
      return model(editor);
    }, { intervals: [80], timeout: 10_000 }).toBe(TEXT);
    await expectText(editor, TEXT);
    await expect.poll(() => underlined("somthing"), { timeout: 15_000 }).toBe(true);
  });

  test(`${editor}: a fix keeps the caret in the middle of a later word`, async () => {
    await start(editor);
    await expect.poll(() => underlined("somthing"), { timeout: 30_000 }).toBe(true);
    for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowLeft");
    const word = (await wordBox("somthing"))!;
    await page.mouse.move(word.left + 20, word.top + 10, { steps: 4 });
    await press(/^Accept: somthing to something/);
    await expectText(editor, FIXED);
    // The hand needs longer than this to get from the mouse to the keys.
    await page.waitForTimeout(250);
    await page.keyboard.type("xyz", { delay: 15 });
    await expectText(editor, FIXED.replace("here.", "hexyzre."));
  });

  test(`${editor}: Fix all and its Undo`, async () => {
    await start(editor);
    await expect.poll(badgeCount, { timeout: 30_000 }).toBeGreaterThan(1);
    // The badge redraws its number while the button is held.
    await press(/^Open gloss writing suggestions/, () => page.evaluate(async () => {
      window.dispatchEvent(new Event("resize"));
      for (let frame = 0; frame < 4; frame += 1) await new Promise(requestAnimationFrame);
    }));
    // Voice availability can redraw the rail. An update while the button
    // is held must leave the pointer-up able to expand the same rail.
    await press(/^Show more/, () => page.evaluate(() => {
      speechSynthesis.dispatchEvent(new Event("voiceschanged"));
    }));
    await press(/^Fix all/);
    await expectText(editor, ALL_FIXED);
    await press(/^Undo/);
    await expectText(editor, TEXT);
    // The caret is back at the end, with nothing selected.
    await expect.poll(() => page.evaluate(() => {
      const { anchorNode, anchorOffset, isCollapsed } = getSelection()!;
      return isCollapsed && anchorNode?.textContent?.slice(0, anchorOffset).endsWith("here.");
    })).toBe(true);
    await page.keyboard.type(" Yes", { delay: 15 });
    await expectText(editor, `${TEXT} Yes`);
  });
}

// The headless browser keeps every page visible, so the extension's own
// context in the page is told that the tab went to the background.
async function hidePage(hidden: boolean): Promise<void> {
  const session = await harness.context.newCDPSession(page);
  const contexts: number[] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => {
    if ((context.auxData as { isDefault?: boolean } | undefined)?.isDefault === false) contexts.push(context.id);
  });
  await session.send("Runtime.enable");
  await expect.poll(() => contexts.length).toBeGreaterThan(0);
  for (const contextId of contexts) {
    await session.send("Runtime.evaluate", {
      contextId,
      expression: `Object.defineProperty(document, "hidden", { value: ${hidden}, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));`,
    });
  }
  await session.detach();
}

const proofreadCalls = () => harness.apiRequests.filter((request) => request.path === "/api/proofread"
  && (request.body as { memoryOnly?: boolean }).memoryOnly !== true).map((request) => request.body as { text: string });

test("mail: the marks return after the page rebuilt the message in a background tab", async () => {
  await start("mail");
  await page.clock.install();
  await page.keyboard.type(" I goed home.", { delay: 15 });
  await page.clock.fastForward(1_500);
  for (const word of ["somthing", "freind", "goed home"]) {
    await expect.poll(() => underlined(word.split(" ")[0]), { timeout: 30_000 }).toBe(true);
  }
  const before = await badgeCount();
  await hidePage(true);
  await expect.poll(async () => (await underlines()).length).toBe(0);
  await page.evaluate(() => {
    const old = document.querySelector<HTMLElement>("[contenteditable]")!;
    const next = old.cloneNode(true) as HTMLElement;
    old.replaceWith(next);
    next.focus();
    const end = next.querySelector("#reply")!;
    getSelection()!.collapse(end, end.childNodes.length);
  });
  await hidePage(false);
  await expect.poll(badgeCount, { timeout: 15_000 }).toBe(before);
  await expect.poll(async () => (await badgeCount()) - (await underlines()).length).toBe(0);
  const word = (await wordBox("somthing"))!;
  await page.mouse.move(word.left + 20, word.top + 10, { steps: 4 });
  await press(/^Accept: somthing to something/);
  await expectText("mail", `${FIXED} I goed home.`);
});

test("text the page writes by itself moves the marks and is never sent", async () => {
  await start("prosemirror");
  await expect.poll(() => underlined("somthing"), { timeout: 30_000 }).toBe(true);
  await page.clock.install();
  const secret = "The page wrote a privte sentence.";
  await page.evaluate((text) => {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    document.querySelector("[contenteditable] p")!.before(paragraph);
  }, secret);
  await page.clock.fastForward(2_500);
  await expect.poll(() => underlined("privte"), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => underlined("somthing")).toBe(true);
  await expect.poll(async () => (await badgeCount()) - (await underlines()).length).toBe(0);
  expect(JSON.stringify(proofreadCalls())).not.toContain("privte");
});

test("slate: a typed sentence is checked by AI and Enter keeps the earlier marks", async () => {
  await start("slate");
  const sent = () => JSON.stringify(proofreadCalls().map((call) => call.text));
  await expect.poll(sent, { timeout: 15_000 }).toContain("My freind is here.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Then we goed out.", { delay: 15 });
  await expect.poll(sent, { timeout: 15_000 }).toContain("Then we goed out.");
  await expect.poll(() => underlined("goed"), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => underlined("somthing")).toBe(true);
});

for (const editor of EDITORS) {
  test(`${editor}: a pasted sentence is checked like a typed one`, async () => {
    await start(editor);
    const pasted = `Pasted wrods for ${editor} are here.`;
    await page.evaluate((text) => navigator.clipboard.writeText(text), ` ${pasted}`);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+v" : "Control+v");
    await expectText(editor, `${TEXT} ${pasted}`);
    await expect.poll(() => underlined("wrods"), { timeout: 15_000 }).toBe(true);
    expect(await underlined("freind")).toBe(true);
    await expect.poll(() => JSON.stringify(proofreadCalls().map((call) => call.text)), { timeout: 15_000 })
      .toContain(pasted);
    expect(JSON.stringify(proofreadCalls())).not.toContain("libary");
  });
}
