import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { startHarness, type Harness } from "./harness";

type Underline = { left: number; top: number; width: number; height: number };
type CdpDomNode = { nodeName?: string; backendNodeId?: number; attributes?: string[]; children?: CdpDomNode[]; shadowRoots?: CdpDomNode[] };
const undoShortcut = process.platform === "darwin" ? "Meta+z" : "Control+z";

let harness: Harness;

function proofreadsFor(text: string): number {
  return harness.apiRequests.filter((request) => request.path === "/api/proofread"
    && typeof request.body === "object" && request.body !== null
    && "text" in request.body && request.body.text === text).length;
}

function proofreadTotal(): number {
  return harness.apiRequests.filter((request) => request.path === "/api/proofread").length;
}

async function pageWithExtension(): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(harness.fixtureOrigin, { waitUntil: "domcontentloaded" });
  await page.locator("gloss-marks").waitFor({ state: "attached", timeout: 10_000 });
  return page;
}

async function fillAndCheck(page: Page, selector: string, text: string): Promise<void> {
  const before = proofreadsFor(text);
  await page.locator(selector).fill(text);
  await expect.poll(() => proofreadsFor(text), { timeout: 10_000 }).toBeGreaterThan(before);
}

async function hoverFirstUnderline(
  page: Page,
  selector = "#rich",
  insertionAtEnd = false,
  buttonName = "Replace goed with good",
): Promise<void> {
  await page.locator(selector).scrollIntoViewIfNeeded();
  const boxes = selector === "#rich"
    ? await expectedRichUnderline(page)
    : await expectedGridUnderline(page, selector, insertionAtEnd ? "home" : "goed");
  const box = boxes[0];
  if (!box) throw new Error(`Could not map the expected underline for ${selector}`);
  const expectedLeft = insertionAtEnd ? box.left + box.width : box.left;
  const cdp = await harness.context.newCDPSession(page);
  let observed: Underline[] = [];
  let targetLine: Underline | undefined;
  try {
    await expect.poll(async () => {
      observed = await underlineBoxes(cdp);
      targetLine = observed.find((line) => (selector === "#unicode" || Math.abs(line.left - expectedLeft) <= 2)
        && Math.abs(line.top - box.top) <= 2);
      return Boolean(targetLine);
    }, { timeout: 5_000 }).toBe(true);
  } catch (error) {
    throw new Error(`No rendered underline for ${selector} at ${expectedLeft}, ${box.top}; observed ${JSON.stringify(observed)}`, { cause: error });
  } finally {
    await cdp.detach();
  }
  if (!targetLine) throw new Error(`No target underline was found for ${selector}`);
  const x = targetLine.left + (insertionAtEnd ? 0 : targetLine.width / 2);
  await page.mouse.move(x, targetLine.top + targetLine.height / 2);
  await expect(page.getByRole("button", { name: buttonName })).toBeVisible();
}

async function underlineBoxes(cdp: CDPSession): Promise<Underline[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const nodes = [root];
  let host: CdpDomNode | undefined;
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) continue;
    if (node.nodeName === "GLOSS-UI") { host = node; break; }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
  }
  if (!host) return [];
  nodes.splice(0, nodes.length, ...(host.shadowRoots ?? []));
  const boxes: Underline[] = [];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) continue;
    const attributes = node.attributes ?? [];
    const classIndex = attributes.indexOf("class");
    if (node.backendNodeId && classIndex >= 0 && attributes[classIndex + 1]?.split(/\s+/u).includes("line")) {
      try {
        const result = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }) as {
          model: { border: number[] };
        };
        const xs = result.model.border.filter((_, index) => index % 2 === 0);
        const ys = result.model.border.filter((_, index) => index % 2 === 1);
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        boxes.push({ left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top });
      } catch { /* A mark can be replaced while the checker updates it. */ }
    }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
  }
  return boxes;
}

// The plain-field oracle uses the fixture's fixed-width text grid. It measures
// one glyph with canvas and a single line probe, then maps the known row and
// column. It does not create a text mirror or use the extension geometry code.
async function expectedGridUnderline(page: Page, selector: string, needle: string): Promise<Underline[]> {
  return page.evaluate(({ selector, needle }) => {
    const field = document.querySelector(selector);
    if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) throw new Error("Expected a fixture text control");
    const value = field.value;
    const target = value.indexOf(needle);
    if (target < 0) throw new Error(`Text not found: ${needle}`);
    const style = getComputedStyle(field);
    const paddingLeft = parseFloat(style.paddingLeft);
    const paddingRight = parseFloat(style.paddingRight);
    const paddingTop = parseFloat(style.paddingTop);
    const letterSpacing = parseFloat(style.letterSpacing) || 0;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas text metrics are unavailable");
    context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const glyphWidth = context.measureText("M").width + letterSpacing;
    const rowHeight = field instanceof HTMLInputElement
      ? field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
      : parseFloat(style.lineHeight);
    const probeHost = document.createElement("div");
    Object.assign(probeHost.style, {
      position: "fixed",
      left: "0",
      top: "0",
      margin: "0",
      padding: "0",
      border: "0",
      whiteSpace: "pre",
      fontStyle: style.fontStyle,
      fontWeight: style.fontWeight,
      fontSize: style.fontSize,
      fontFamily: style.fontFamily,
      letterSpacing: style.letterSpacing,
      lineHeight: `${rowHeight}px`,
    });
    const probe = document.createElement("span");
    probe.textContent = "M";
    probeHost.append(probe);
    document.body.append(probeHost);
    const metric = probe.getBoundingClientRect();
    probeHost.remove();

    const columns = Math.max(1, Math.floor((field.clientWidth - paddingLeft - paddingRight) / glyphWidth));
    const wraps = field instanceof HTMLTextAreaElement && field.wrap !== "off" && style.whiteSpace !== "pre";
    const tokens = value.match(/\n| +|[^ \n]+/g) ?? [];
    let offset = 0;
    let row = 0;
    let column = 0;
    let point: { row: number; column: number } | null = null;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === "\n") {
        row += 1;
        column = 0;
        offset += token.length;
        continue;
      }
      if (/^ +$/.test(token)) {
        const nextWord = tokens.slice(index + 1).find((item) => item !== "\n" && !/^ +$/.test(item)) ?? "";
        if (wraps && column > 0 && column + token.length + nextWord.length > columns) {
          row += 1;
          column = 0;
        } else {
          if (target >= offset && target < offset + token.length) point = { row, column: column + target - offset };
          column += token.length;
        }
        offset += token.length;
        continue;
      }
      if (wraps && column > 0 && column + token.length > columns) {
        row += 1;
        column = 0;
      }
      if (target >= offset && target < offset + token.length) point = { row, column: column + target - offset };
      column += token.length;
      offset += token.length;
    }
    if (!point) throw new Error("Could not map target text to the fixture grid");

    const rect = field.getBoundingClientRect();
    const scaleX = rect.width / (field.offsetWidth || rect.width) || 1;
    const scaleY = rect.height / (field.offsetHeight || rect.height) || 1;
    let left = rect.left + (field.clientLeft + paddingLeft + point.column * glyphWidth - field.scrollLeft) * scaleX;
    let top = rect.top + (field.clientTop + paddingTop + point.row * rowHeight + metric.top - field.scrollTop) * scaleY;
    let right = left + needle.length * glyphWidth * scaleX;
    let bottom = top + metric.height * scaleY;

    // The control's own client box clips painted text inside its border.
    left = Math.max(left, rect.left + field.clientLeft * scaleX);
    right = Math.min(right, rect.left + (field.clientLeft + field.clientWidth) * scaleX);
    top = Math.max(top, rect.top + field.clientTop * scaleY);
    bottom = Math.min(bottom, rect.top + (field.clientTop + field.clientHeight) * scaleY);

    // Only the #clipped fixture has an overflow ancestor. Clip it directly
    // from that element's client box, independent of the production traversal.
    if (selector === "#clipped") {
      const clipper = document.querySelector("#clipper") as HTMLElement;
      const clipRect = clipper.getBoundingClientRect();
      left = Math.max(left, clipRect.left + clipper.clientLeft);
      right = Math.min(right, clipRect.left + clipper.clientLeft + clipper.clientWidth);
      top = Math.max(top, clipRect.top + clipper.clientTop);
      bottom = Math.min(bottom, clipRect.top + clipper.clientTop + clipper.clientHeight);
    }
    left = Math.max(left, 0);
    right = Math.min(right, innerWidth);
    top = Math.max(top, 0);
    bottom = Math.min(bottom, innerHeight);
    if (right < left || bottom < top) return [];
    return [{ left, top: bottom - 2, width: Math.max(6, right - left), height: 2 }];
  }, { selector, needle });
}

async function expectGridGeometry(page: Page, selector: string): Promise<void> {
  const expected = await expectedGridUnderline(page, selector, "goed");
  const lines = await page.locator("gloss-ui .line").evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }));
  expect(lines, `${selector} grid lines`).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    expect(Math.abs(lines[index].left - expected[index].left), `${selector} left`).toBeLessThanOrEqual(2);
    expect(Math.abs(lines[index].top - expected[index].top), `${selector} top`).toBeLessThanOrEqual(2);
    expect(Math.abs(lines[index].width - expected[index].width), `${selector} width`).toBeLessThanOrEqual(2);
    expect(Math.abs(lines[index].height - expected[index].height), `${selector} height`).toBeLessThanOrEqual(2);
  }
}

async function expectedRichUnderline(page: Page): Promise<Underline[]> {
  return page.evaluate(() => {
    const root = document.querySelector("#rich");
    if (!(root instanceof HTMLElement)) throw new Error("Rich fixture is missing");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; start: number }[] = [];
    let text = "";
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      nodes.push({ node, start: text.length });
      text += node.data;
    }
    const start = text.indexOf("goed");
    if (start < 0) throw new Error("Rich suggestion text is missing");
    const locate = (offset: number, bias: "start" | "end") => {
      const candidates = nodes.filter((part) => part.start <= offset && part.start + part.node.length >= offset);
      const item = bias === "start"
        ? candidates.find((part) => part.start === offset) ?? candidates[0]
        : [...candidates].reverse().find((part) => part.start + part.node.length === offset) ?? candidates.at(-1);
      if (!item) throw new Error("Could not map the rich text range");
      return { node: item.node, offset: offset - item.start };
    };
    const from = locate(start, "start");
    const to = locate(start + 4, "end");
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    return Array.from(range.getClientRects()).map((rect) => ({
      left: rect.left,
      top: rect.bottom - 2,
      width: Math.max(6, rect.width),
      height: 2,
    }));
  });
}

async function expectGeometry(page: Page, expected: Underline[], label: string): Promise<void> {
  const actual = await page.locator("gloss-ui .line").evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }));
  expect(actual, label).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    expect(Math.abs(actual[index].left - expected[index].left), `${label} left`).toBeLessThanOrEqual(2);
    expect(Math.abs(actual[index].top - expected[index].top), `${label} top`).toBeLessThanOrEqual(2);
    expect(Math.abs(actual[index].width - expected[index].width), `${label} width`).toBeLessThanOrEqual(2);
    expect(Math.abs(actual[index].height - expected[index].height), `${label} height`).toBeLessThanOrEqual(2);
  }
}

test.describe.configure({ mode: "serial" });

test.beforeEach(async () => {
  harness = await startHarness({ legacyChecks: true });
});

test.afterEach(async () => {
  await harness?.close();
});

test("runs the local extension, CM, open-shadow, and per-field unsupported matrix", async () => {
  const page = harness.page;
  await expect(page.locator("#cm-root .cm-editor")).toBeVisible();
  expect(harness.requests.some((request) => request.url === `${harness.fixtureOrigin}/codemirror.js` && request.allowed)).toBe(true);
  expect(harness.requests.some((request) => request.serviceWorker && request.url === `${harness.apiOrigin}/probe`)).toBe(true);

  const before = proofreadTotal();
  await page.locator(".cm-content").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" I goed home");
  await page.locator("#ace").fill("I goed in Ace.");
  await page.locator("#monaco").fill("I goed in Monaco.");
  await page.locator("#not-editable").focus();
  await page.locator("#not-editable").evaluate((element) => element.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: "goed" }),
  ));
  await page.waitForTimeout(2_300);
  expect(proofreadTotal()).toBe(before);

  await fillAndCheck(page, "#shadow-host textarea", "I goed in shadow.");
  await fillAndCheck(page, "#single", "I goed input.");
  expect(proofreadTotal()).toBe(before + 2);
  expect(harness.deniedRequests).toEqual([]);
  await page.close();
});

test("applies one suggestion, supports zero-width insertion, Unicode offsets, and native undo", async () => {
  const cases = [
    { selector: "#apply", text: "goed then goed", expected: "good then goed", undo: "goed then goed" },
    { selector: "#insert", text: "I went home", expected: "I went home,", undo: "I went home" },
    { selector: "#unicode", text: "Café 👩🏽‍💻 I goed here.", expected: "Café 👩🏽‍💻 I good here.", undo: "Café 👩🏽‍💻 I goed here." },
  ];
  for (const item of cases) {
    const page = await pageWithExtension();
    await fillAndCheck(page, item.selector, item.text);
    const beforeAccepted = harness.apiRequests.filter((request) => request.path.startsWith("/api/suggestions/")
      && (request.body as { decision?: string } | null)?.decision === "accepted").length;
    const actionName = item.selector === "#insert" ? "Insert ," : "Replace goed with good";
    await hoverFirstUnderline(page, item.selector, item.selector === "#insert", actionName);
    await page.getByRole("button", { name: actionName }).click();
    await expect(page.locator(item.selector)).toHaveValue(item.expected);
    await expect.poll(() => harness.apiRequests.filter((request) => request.path.startsWith("/api/suggestions/")
      && (request.body as { decision?: string } | null)?.decision === "accepted").length).toBeGreaterThan(beforeAccepted);
    await page.locator(item.selector).press(undoShortcut);
    await expect(page.locator(item.selector)).toHaveValue(item.undo);
    await page.close();
  }
  expect(harness.deniedRequests).toEqual([]);
});

test("snapshots rich text across inline nodes and preserves native Apply/Undo", async () => {
  const page = await pageWithExtension();
  const rich = page.locator("#rich");
  await rich.focus();
  await rich.evaluate((element) => element.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: "x" }),
  ));
  await expect.poll(() => proofreadsFor("I goed home."), { timeout: 10_000 }).toBeGreaterThan(0);
  await expectGeometry(page, await expectedRichUnderline(page), "contenteditable DOM Range");
  await hoverFirstUnderline(page);
  await page.getByRole("button", { name: "Replace goed with good" }).click();
  await expect(rich).toHaveText("I good home.");
  await expect.poll(() => harness.apiRequests.some((request) => request.path.startsWith("/api/suggestions/")
    && (request.body as { decision?: string } | null)?.decision === "accepted")).toBe(true);
  await rich.press(undoShortcut);
  await expect(rich).toHaveText("I goed home.");
  await page.close();
});

test("keeps every leading, repeated, inline, and trailing BR in the rich snapshot", async () => {
  const page = await pageWithExtension();
  const before = proofreadsFor("\nalpha\n\nbeta\n");
  await page.locator("#rich").evaluate((element) => {
    element.innerHTML = "<br>alpha<br><br><b>beta</b><br>";
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "x" }));
  });
  await page.locator("#rich").focus();
  await expect.poll(() => proofreadsFor("\nalpha\n\nbeta\n"), { timeout: 10_000 }).toBeGreaterThan(before);
  await page.close();
});

test("rejects a delayed controlled-editor rollback without an accepted decision", async () => {
  const page = await pageWithExtension();
  const rich = page.locator("#rich");
  await fillAndCheck(page, "#rich", "I goed home.");
  await rich.evaluate((element) => {
    const original = "I <b>goed</b> home.";
    element.addEventListener("input", () => {
      setTimeout(() => {
        element.innerHTML = original;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: null }));
      }, 70);
    }, { once: true });
  });
  await hoverFirstUnderline(page);
  await page.getByRole("button", { name: "Replace goed with good" }).click();
  await expect(rich).toHaveText("I goed home.");
  await page.waitForTimeout(220);
  expect(harness.apiRequests.some((request) => request.path.startsWith("/api/suggestions/")
    && (request.body as { decision?: string } | null)?.decision === "accepted")).toBe(false);
  await page.close();
});

test("matches the independent monospace geometry matrix within two CSS pixels", async () => {
  const cases = [
    { selector: "#wrapped", text: "One two three four five six seven goed nine ten eleven twelve.", action: async (page: Page) => {
      await page.evaluate(() => window.scrollTo(0, 10));
    } },
    { selector: "#scrolled", text: "One two three four five six seven goed nine ten eleven twelve.", action: async (page: Page) => {
      await page.locator("#scrolled").evaluate((element) => {
        (element as HTMLTextAreaElement).scrollLeft = 120;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await page.setViewportSize({ width: 960, height: 650 });
    } },
    { selector: "#moving-field", text: "One two three four five six seven goed nine ten eleven twelve.", action: async (page: Page) => {
      await page.locator("#moving").evaluate((element) => { (element as HTMLElement).style.transform = "translate(38px, 24px)"; });
      await page.locator("#moving-field").evaluate((element) => {
        const field = element as HTMLTextAreaElement;
        field.style.width = "220px";
        field.style.fontSize = "18px";
        field.style.lineHeight = "28px";
      });
    } },
    { selector: "#vertical-scroll", text: "first line\nsecond line\nthird line\nfourth goed line\nfifth line", action: async (page: Page) => {
      await page.locator("#vertical-scroll").evaluate((element) => {
        (element as HTMLTextAreaElement).scrollTop = 48;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    } },
    { selector: "#clipped", text: "goed I home, and more text.", action: async () => undefined },
    { selector: "#scaled-field", text: "One two three four five six seven goed nine ten eleven twelve.", action: async () => undefined },
  ];
  for (const item of cases) {
    const page = await pageWithExtension();
    await fillAndCheck(page, item.selector, item.text);
    await item.action(page);
    await page.waitForTimeout(100);
    await expectGridGeometry(page, item.selector);
    await page.close();
  }
  expect(harness.deniedRequests).toEqual([]);
});

test("measures a plain input against the independent monospace grid within two CSS pixels", async () => {
  const page = await pageWithExtension();
  await fillAndCheck(page, "#single", "I goed home.");
  await expectGridGeometry(page, "#single");
  await page.close();
});

test("highlights a phrase across inline markup, rescans visibility, and settles without an overlay loop", async () => {
  const page = await pageWithExtension();
  await page.locator("#phrase").scrollIntoViewIfNeeded();
  const layer = page.locator("gloss-marks .layer");
  await expect.poll(() => layer.locator(".box").count(), { timeout: 10_000 }).toBeGreaterThan(0);
  const initialBoxes = await layer.locator(".box").count();
  expect(await page.locator("#phrase").innerText()).toContain("Quick brown fox");
  const editableBox = await page.locator("#editable-phrase").boundingBox();
  const initialRects = await layer.locator(".box").evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  }));
  expect(initialRects.some((rect) => editableBox && rect.left < editableBox.x + editableBox.width
    && rect.right > editableBox.x && rect.top < editableBox.y + editableBox.height && rect.bottom > editableBox.y)).toBe(false);

  await page.locator("#hidden-phrase").evaluate((element) => { (element as HTMLElement).hidden = false; });
  await expect.poll(() => layer.locator(".box").count(), { timeout: 3_000 }).toBeGreaterThan(initialBoxes);
  const beforeEditable = await layer.locator(".box").count();
  await page.locator("#editable-phrase").evaluate((element) => element.removeAttribute("contenteditable"));
  await expect.poll(() => layer.locator(".box").count(), { timeout: 3_000 }).toBeGreaterThan(beforeEditable);

  await page.waitForTimeout(750);
  const quietMutations = await layer.evaluate((element) => new Promise<number>((resolve) => {
    let count = 0;
    const observer = new MutationObserver((records) => { count += records.length; });
    observer.observe(element, { childList: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve(count); }, 1_000);
  }));
  expect(quietMutations).toBe(0);
  await expect(page.locator("gloss-marks")).toHaveCount(1);
  expect(harness.deniedRequests).toEqual([]);
  await page.close();
});
