import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const BRIDGE_SOURCE = "gloss-capture-e2e";
const SOURCE_SENTENCE = "The selected word is serendipity, and this is its source sentence.";
const INPUT_SENTENCE = "The input keeps serendipity in this sentence.";
const TEXTAREA_SENTENCE = "The textarea keeps serendipity in this sentence.";
const EDITABLE_SENTENCE = "The editable keeps serendipity in this sentence.";
const BREAK_SENTENCE = "The br paragraph keeps serendipity in this sentence.";
const FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Capture fixture</title></head><body>
  <main>
    <p id="source">This earlier sentence must stay local. The selected word is <strong id="selected">serendipity</strong>, and this is its source sentence.</p>
    <p id="other-page-text">Unrelated page text must not reach the capture server.</p>
    <input id="input-source" value="Earlier input text stays local. ${INPUT_SENTENCE}">
    <textarea id="textarea-source">Earlier textarea text stays local. ${TEXTAREA_SENTENCE}</textarea>
    <div id="editable-source" contenteditable="true">Earlier editable text stays local. The editable keeps <strong id="editable-word">serendipity</strong> in this sentence.</div>
    <p id="br-source">Earlier br text stays local.<br>${BREAK_SENTENCE.replace("serendipity", '<strong id="br-word">serendipity</strong>')}</p>
  </main>
</body></html>`;
const LONG_FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Long capture fixture</title></head><body>
  <p id="long-source">The selected <strong id="long-selected">longword</strong> appears in one sentence that exceeds the capture limit${" and the next phrase".repeat(12)}.</p>
  <p>Unrelated long-page text must stay local.</p>
</body></html>`;

type CaptureBody = { text: string; meaning?: string; sentence?: string };
type SavedWord = { text: string; meaning: string; sentence: string };
type CaptureState = {
  requests: ApiRequest[];
  entries: Map<string, SavedWord>;
  failuresRemaining: number;
  handle(request: ApiRequest): ApiResponse | undefined;
};

function createCaptureState(): CaptureState {
  const state: CaptureState = {
    requests: [],
    entries: new Map(),
    failuresRemaining: 0,
    handle(request) {
      if (request.path !== "/api/expressions/capture") return undefined;
      state.requests.push(request);
      if (state.failuresRemaining > 0) {
        state.failuresRemaining -= 1;
        return { status: 500, body: { error: { code: "unavailable" } } };
      }

      const body = request.body as CaptureBody;
      const key = body.text.toLowerCase();
      const existing = state.entries.get(key);
      if (existing) {
        if (!existing.meaning && body.meaning) existing.meaning = body.meaning;
        if (!existing.sentence && body.sentence) existing.sentence = body.sentence;
        return {
          body: { expression: { text: existing.text, meaning: existing.meaning }, created: false },
        };
      }

      const saved = { text: body.text, meaning: body.meaning ?? "", sentence: body.sentence ?? "" };
      state.entries.set(key, saved);
      return { body: { expression: { text: saved.text, meaning: saved.meaning }, created: true } };
    },
  };
  return state;
}

async function sendPageMessage(page: Page, message: Record<string, string>): Promise<unknown> {
  return page.evaluate(async ({ source, ...payload }) => new Promise<unknown>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => reject(new Error("The extension capture fixture did not reply")), 15_000);
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== location.origin
        || event.data?.source !== `${source}-reply` || event.data?.requestId !== requestId) return;
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve(event.data.reply);
    };
    window.addEventListener("message", receive);
    window.postMessage({ source, requestId, ...payload }, location.origin);
  }), { source: BRIDGE_SOURCE, ...message });
}

async function selectAndSave(page: Page, selector: string, text: string): Promise<unknown> {
  await page.evaluate(({ selector, text }) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error("The capture fixture selection is missing");
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const start = target.value.indexOf(text);
      if (start < 0) throw new Error("The fixture field does not contain the word being saved");
      target.focus();
      target.setSelectionRange(start, start + text.length);
      if (target.value.slice(start, start + text.length) !== text) {
        throw new Error("The fixture field selection does not match the word being saved");
      }
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = window.getSelection();
    if (!selection) throw new Error("The fixture page cannot create a selection");
    selection.removeAllRanges();
    selection.addRange(range);
    if (selection.toString() !== text) throw new Error("The fixture selection does not match the word being saved");
  }, { selector, text });
  return sendPageMessage(page, { type: "save-selection", selectionText: text });
}

let packageParent = "";
let extensionPath = "";
let harness: Harness | null = null;
let state: CaptureState;

test.describe.configure({ mode: "serial", timeout: 90_000 });

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-capture-e2e-package-"));
  extensionPath = path.join(packageParent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts", "--test-runtime"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      GLOSS_EXTENSION_PACKAGE_OUT: extensionPath,
    },
  });

  const manifestPath = path.join(extensionPath, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    content_scripts: Array<{ js: string[] }>;
  };
  const scripts = manifest.content_scripts[0]?.js;
  if (!scripts) throw new Error("The capture fixture package has no content script list");
  scripts.push("content/capture-test-bridge.js");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(extensionPath, "content/capture-test-bridge.js"), `(() => {
  const source = "${BRIDGE_SOURCE}";
  if (location.pathname === "/denied") {
    try {
      Object.defineProperty(window, "getSelection", {
        configurable: true,
        value() { throw new Error("Selection access is unavailable"); },
      });
    } catch {}
  }
  window.addEventListener("message", async (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== source) return;
    let request;
    if (event.data.type === "save-selection") {
      request = { type: "test-add-selection", selectionText: event.data.selectionText };
    } else if (event.data.type === "save-meaning") {
      request = { type: "save", text: event.data.text, meaning: event.data.meaning };
    } else {
      return;
    }
    let reply;
    try { reply = await chrome.runtime.sendMessage(request); }
    catch { reply = { ok: false, error: "unavailable" }; }
    window.postMessage({ source: source + "-reply", requestId: event.data.requestId, reply }, location.origin);
  });
})();\n`);
});

test.beforeEach(async () => {
  state = createCaptureState();
  harness = await startHarness({
    extensionPath,
    fixtureHtml: FIXTURE,
    fixturePages: { "/denied": FIXTURE, "/long": LONG_FIXTURE },
    onApiRequest: (request) => state.handle(request),
  });
});

test.afterEach(async () => {
  await harness?.close();
  harness = null;
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

test("saves the selected word with only its complete source sentence", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  const reply = await selectAndSave(harness.page, "#selected", "serendipity");
  expect(reply).toMatchObject({ ok: true });

  const capture = state.requests[0];
  expect(capture.body).toEqual({ text: "serendipity", sentence: SOURCE_SENTENCE });
  expect(JSON.stringify(capture.body)).not.toContain("earlier sentence");
  expect(JSON.stringify(capture.body)).not.toContain("Unrelated page text");
  expect(state.entries.size).toBe(1);
});

test("saves only the word and its sentence from an input", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  const reply = await selectAndSave(harness.page, "#input-source", "serendipity");
  expect(reply).toMatchObject({ ok: true });

  const capture = state.requests[0];
  expect(capture.body).toEqual({ text: "serendipity", sentence: INPUT_SENTENCE });
  expect(JSON.stringify(capture.body)).not.toContain("Earlier input text");
  expect(JSON.stringify(capture.body)).not.toContain("Unrelated page text");
});

test("saves only the word and its sentence from a textarea", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  const reply = await selectAndSave(harness.page, "#textarea-source", "serendipity");
  expect(reply).toMatchObject({ ok: true });

  const capture = state.requests[0];
  expect(capture.body).toEqual({ text: "serendipity", sentence: TEXTAREA_SENTENCE });
  expect(JSON.stringify(capture.body)).not.toContain("Earlier textarea text");
  expect(JSON.stringify(capture.body)).not.toContain("Unrelated page text");
});

test("saves only the word and its sentence from a contenteditable element", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  const reply = await selectAndSave(harness.page, "#editable-word", "serendipity");
  expect(reply).toMatchObject({ ok: true });

  const capture = state.requests[0];
  expect(capture.body).toEqual({ text: "serendipity", sentence: EDITABLE_SENTENCE });
  expect(JSON.stringify(capture.body)).not.toContain("Earlier editable text");
  expect(JSON.stringify(capture.body)).not.toContain("Unrelated page text");
});

test("saves only the word and its sentence from a paragraph with a line break", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  const reply = await selectAndSave(harness.page, "#br-word", "serendipity");
  expect(reply).toMatchObject({ ok: true });

  const capture = state.requests[0];
  expect(capture.body).toEqual({ text: "serendipity", sentence: BREAK_SENTENCE });
  expect(JSON.stringify(capture.body)).not.toContain("Earlier br text");
  expect(JSON.stringify(capture.body)).not.toContain("Unrelated page text");
});

test("keeps a long sentence whole by omitting it and does not create a duplicate entry", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  await harness.page.goto(`${harness.fixtureOrigin}/long`, { waitUntil: "domcontentloaded" });
  await selectAndSave(harness.page, "#long-selected", "longword");
  await selectAndSave(harness.page, "#long-selected", "longword");

  expect(state.requests.map((request) => request.body)).toEqual([{ text: "longword" }, { text: "longword" }]);
  expect(state.entries.size).toBe(1);
  expect(state.entries.get("longword")).toEqual({ text: "longword", meaning: "", sentence: "" });
});

test("preserves the sentence when a meaning is added later", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  await selectAndSave(harness.page, "#selected", "serendipity");
  await sendPageMessage(harness.page, { type: "save-meaning", text: "serendipity", meaning: "A happy accident." });

  expect(state.requests.map((request) => request.body)).toEqual([
    { text: "serendipity", sentence: SOURCE_SENTENCE },
    { text: "serendipity", meaning: "A happy accident." },
  ]);
  expect(state.entries.size).toBe(1);
  expect(state.entries.get("serendipity")).toEqual({
    text: "serendipity", meaning: "A happy accident.", sentence: SOURCE_SENTENCE,
  });
});

test("keeps the word and sentence intact after a failed save retry", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  state.failuresRemaining = 1;
  await selectAndSave(harness.page, "#selected", "serendipity");
  expect(state.entries.size).toBe(0);
  await selectAndSave(harness.page, "#selected", "serendipity");
  await selectAndSave(harness.page, "#selected", "serendipity");

  expect(state.requests.map((request) => request.body)).toEqual([
    { text: "serendipity", sentence: SOURCE_SENTENCE },
    { text: "serendipity", sentence: SOURCE_SENTENCE },
    { text: "serendipity", sentence: SOURCE_SENTENCE },
  ]);
  expect(state.entries.size).toBe(1);
  expect(state.entries.get("serendipity")?.sentence).toBe(SOURCE_SENTENCE);
});

test("saves the word without a sentence when its page denies selection access", async () => {
  if (!harness) throw new Error("Capture fixture harness is unavailable");
  await harness.page.goto(`${harness.fixtureOrigin}/denied`, { waitUntil: "domcontentloaded" });
  const reply = await sendPageMessage(harness.page, { type: "save-selection", selectionText: "serendipity" });

  expect(reply).toMatchObject({ ok: true });
  expect(state.requests.map((request) => request.body)).toEqual([{ text: "serendipity" }]);
  expect(state.entries.size).toBe(1);
});
