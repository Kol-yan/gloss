import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext } from "@playwright/test";
import { afterAll, describe, expect, it } from "vitest";

// The gray text of an empty field is not read by the extension, whatever way
// the editor draws it; the same words written by the person are. The shipped
// field scripts in a real browser. Skipped where Chromium cannot launch.

const script = (name: string) => readFileSync(join(resolve(__dirname, ".."), "extension/content", name), "utf8");

async function start(): Promise<BrowserContext | null> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-field-hint-"));
  try {
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    context.on("close", () => rmSync(profile, { recursive: true, force: true }));
    return context;
  } catch {
    rmSync(profile, { recursive: true, force: true });
    return null;
  }
}

const context = await start();
const HINT = "Send a messsage";

async function read(field: string, act?: "type" | "caret-after-text") {
  const page = await context!.newPage();
  try {
    await page.setContent(`<style>[data-hint]::before { content: attr(data-hint); color: gray }</style>${field}`);
    for (const name of ["field-policy.js", "field-registry.js", "adapters/plain.js", "adapters/contenteditable.js"]) {
      await page.addScriptTag({ content: script(name) });
    }
    await page.locator("#field").focus();
    if (act === "type") await page.keyboard.type("S");
    return await page.evaluate((move) => {
      const element = document.querySelector("#field")!;
      if (move) document.getSelection()!.collapse(document.querySelector(".placeholder")!.firstChild!, 4);
      const { glossFields } = globalThis as unknown as {
        glossFields: { resolve: (node: Element) => unknown; snapshot: (field: unknown) => { rawText: string } };
      };
      return glossFields.snapshot(glossFields.resolve(element)).rawText.trim();
    }, act === "caret-after-text");
  } finally {
    await page.close();
  }
}

const editable = (inside: string, name = "editor") => `<div id="field" class="${name}" contenteditable="true">${inside}</div>`;

describe.runIf(context !== null)("the gray text of an empty field", { timeout: 60_000 }, () => {
  afterAll(() => context?.close());

  it.each([
    ["an input", `<input id="field" type="text" placeholder="${HINT}">`],
    ["a textarea", `<textarea id="field" class="placeholder:text-gray-500" placeholder="${HINT}"></textarea>`],
    ["CSS on an empty paragraph", editable(`<p class="placeholder" data-hint="${HINT}"><br></p>`)],
    ["an element that is not editable", editable(`<p><span class="cm-placeholder" contenteditable="false">${HINT}</span><br></p>`)],
    ["an element of the text", editable(`<p class="editor-placeholder">${HINT}</p>`)],
    ["an element marked by an attribute", editable(`<span data-slate-placeholder="true">${HINT}</span>`)],
    ["a class made by a build tool", editable(`<div class="placeholder-FZzMrd">${HINT}</div>`)],
  ])("%s is not text", async (_name, field) => {
    expect(await read(field)).toBe("");
  });

  it.each([
    ["an input", `<input id="field" type="text" placeholder="${HINT}" value="${HINT}">`],
    ["a textarea", `<textarea id="field" placeholder="${HINT}">${HINT}</textarea>`],
    ["an editor", editable(`<p>${HINT}</p>`)],
    ["an editor whose own class names the hint", editable(`<p>${HINT}</p>`, "editor placeholder")],
    ["a paragraph that only styles the hint", editable(`<p class="placeholder:text-gray-500 no-placeholder">${HINT}</p>`)],
  ])("the same words written in %s are", async (_name, field) => {
    expect(await read(field)).toBe(HINT);
  });

  it("the first letter counts at once", async () => {
    expect(await read(`<textarea id="field" placeholder="${HINT}"></textarea>`, "type")).toBe("S");
    expect(await read(editable("<p><br></p>"), "type")).toBe("S");
  });

  it("a hint beside written text hides nothing", async () => {
    const field = editable(`<p>Dear Ana,</p><p class="placeholder">Add a line</p>`);
    expect(await read(field)).toContain("Dear Ana,");
  });

  it("an editor that lets the person write in the marked element is read", async () => {
    expect(await read(editable(`<p class="placeholder">${HINT}</p>`), "caret-after-text")).toBe(HINT);
  });
});
