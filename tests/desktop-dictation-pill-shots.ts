// Headless shot harness for the dictation pill.
// Serves the real desktop/dictation.html with its real /src/styles.css and an
// esbuild bundle of the real desktop/src/island.ts. The Tauri bridge is a stub
// installed with addInitScript; island states are delivered through the real
// `listen` handlers the page registers. The page renders at the native window
// size (440 x 152 CSS px) at deviceScaleFactor 2, like a Retina screen.
// The native window is transparent; for visibility in shots ONLY, a style tag
// gives the page a light neutral backdrop (dark in dark mode) that stands in
// for the desktop behind the window. The product CSS is not changed.
// Outputs: PNG shots, a sizes table, a frame-by-frame bounds record of one take
// and a comparison picture with the reference pills. The process exits non-zero
// when the pill's bottom edge or centre drifts or its size shrinks in one take,
// or when a shot does not show the lines its name promises (for example
// "two-lines" must lay out as exactly two lines with nothing scrolled away).
// Run: npx tsx tests/desktop-dictation-pill-shots.ts --out=<dir> --refs=<dir of reference PNGs> [--prefix=<shot name prefix>]
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { buildSync } from "esbuild";

function arg(name: string, fallback?: string): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (value) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing required ${name}=<value>`);
}

const OUT = arg("--out");
const REFS = arg("--refs");
const PREFIX = arg("--prefix", "");
const ONLY = arg("--only", "");

const WINDOW_WIDTH = 440;
const WINDOW_HEIGHT = 152;
const EXPECTED_BOTTOM = 144;
const EXPECTED_CENTRE = 220;
const TOLERANCE = 0.5;
const SETTLE_MS = 450;

const STUB = `
window.__invokes = [];
window.__emits = [];
window.__listeners = {};
window.__TAURI__ = {
  core: { invoke: (command, args) => { window.__invokes.push({ command, args: args || null }); return Promise.resolve(null); } },
  event: { emit: (event, payload) => { window.__emits.push({ event, payload }); return Promise.resolve(); } },
  webviewWindow: {
    getCurrentWebviewWindow: () => ({
      listen: (name, handler) => {
        (window.__listeners[name] = window.__listeners[name] || []).push(handler);
        return Promise.resolve(() => {});
      },
    }),
  },
};
`;

// The product sets a transparent root with a :has() rule, so the backdrop
// selector must be at least as specific to win.
const BACKDROP_SELECTOR = "html.dictation-island, html.dictation-island:has(body.dictation-island)";
const BACKDROP_CSS =
  `${BACKDROP_SELECTOR}{background:#d9dde3 !important}` +
  `@media (prefers-color-scheme: dark){${BACKDROP_SELECTOR}{background:#2b2f36 !important}}`;

// A stand-in for the receiving app's icon (a purple square). The backend sends one in every state;
// the pill must not draw it. The old pill drew it, in the failed state too, which is the defect.
const FAKE_APP_ICON =
  "data:image/svg+xml;base64," +
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="14" fill="#7b3fe4"/><text x="32" y="44" font-size="34" text-anchor="middle" fill="#fff" font-family="Arial">N</text></svg>').toString("base64");

interface TestState {
  recordingId: number;
  phase: string;
  text: string;
  level: number;
  elapsedMs: number;
  maxDurationSeconds: number;
  appName: string;
  appIcon: string | null;
  mode: "stream";
  anchor: null;
  todayWords?: Array<{ text: string; usedToday: boolean }>;
  errorDetail?: string;
  countedWords?: Array<{ word: string; useCount: number }>;
}

let nextId = 100;
function state(phase: string, text: string, extra: Partial<TestState> = {}, id = 0): TestState {
  return {
    recordingId: id || nextId,
    phase,
    text,
    level: 0.5,
    elapsedMs: 3000,
    maxDurationSeconds: 300,
    appName: "Notes",
    appIcon: FAKE_APP_ICON,
    mode: "stream",
    anchor: null,
    ...extra,
  };
}
function freshId(): number {
  nextId += 1;
  return nextId;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

const FIVE_WORDS = "Please send me the notes";
// Chosen in the real layout so the last line is about half full: the shot
// keeps its line count even if the system font runs a little wider or narrower.
const TWO_LINES = "Thanks for the update. I read the draft this morning and the structure works well for me.";
const FOUR_LINES =
  "Thanks for the update. I read the draft this morning and the structure works well, " +
  "so please keep the second section as it is. The summary could be a little shorter, " +
  "and the table needs a clearer title.";
const TWELVE_LINES = [
  "line one starts the story",
  "line two adds a detail",
  "line three keeps going",
  "line four is still early",
  "line five fills the pill",
  "line six pushes older ones up",
  "line seven is in the middle",
  "line eight scrolls further",
  "line nine nears the end",
  "line ten is almost last",
  "line eleven is the next to last",
  "line twelve is the newest words",
].join("\n");
const LONG_TAKE =
  "Today I want to explain how the new dictation pill behaves while a person speaks. " +
  "It starts as one small row with the app icon, the timer and a level meter. " +
  "As the first words arrive the pill grows wider, and when a line is full it adds a new line, " +
  "one line at a time, up to four lines. After that the older words scroll out at the top " +
  "while the newest words stay in view at the bottom. The bottom edge and the centre never move, " +
  "so the pill feels calm even when the speech recogniser revises a word.";

function bundleIsland(): string {
  const result = buildSync({
    entryPoints: ["desktop/src/island.ts"],
    bundle: true,
    format: "iife",
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

function pngSize(buffer: Buffer): { width: number; height: number } {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function waitForListeners(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const listeners = (window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners ?? {};
    return (listeners["dictation-island-state"]?.length ?? 0) > 0 && (listeners["dictation-island-pointer"]?.length ?? 0) > 0;
  });
}

async function deliver(page: Page, payload: TestState): Promise<void> {
  await page.evaluate((value) => {
    const listeners = (window as unknown as { __listeners: Record<string, Array<(event: unknown) => void>> }).__listeners;
    for (const handler of listeners["dictation-island-state"] ?? []) handler({ payload: value });
  }, payload);
}

async function pointer(page: Page, inside: boolean): Promise<void> {
  if (inside) await page.mouse.move(WINDOW_WIDTH / 2, WINDOW_HEIGHT - 28);
  await page.evaluate((value) => {
    const listeners = (window as unknown as { __listeners: Record<string, Array<(event: unknown) => void>> }).__listeners;
    for (const handler of listeners["dictation-island-pointer"] ?? []) handler({ payload: value });
  }, inside);
}

/** Feeds cumulative text word by word with the same recording id: one growing take. */
async function speak(page: Page, id: number, text: string, stepMs: number, extra: Partial<TestState> = {}): Promise<void> {
  await deliver(page, state("recording", "", extra, id));
  let shown = "";
  let index = 0;
  for (const piece of text.match(/\S+\s*/g) ?? []) {
    shown += piece;
    index += 1;
    await deliver(page, state("recording", shown.trimEnd(), { ...extra, level: 0.2 + 0.6 * Math.abs(Math.sin(index / 3)), elapsedMs: 3000 + index * 400 }, id));
    if (stepMs > 0) await page.waitForTimeout(stepMs);
  }
}

/** The words as laid out: lines in the text, lines in view, and the scroll. */
interface TextLayout {
  natural: number;
  visible: number;
  scrolled: boolean;
  newestInView: boolean;
  dataLines: number;
  dataScrolled: boolean;
}

async function textLayout(page: Page): Promise<TextLayout> {
  return page.evaluate(() => {
    const island = document.getElementById("island") as HTMLElement;
    const text = document.getElementById("island-transcript") as HTMLElement;
    const data = { dataLines: Number(island.dataset.lines ?? "0"), dataScrolled: island.dataset.scrolled === "true" };
    if (text.hidden || (text.textContent ?? "").trim() === "") {
      return { natural: 0, visible: 0, scrolled: false, newestInView: true, ...data };
    }
    const line = parseFloat(getComputedStyle(text).lineHeight);
    return {
      natural: Math.round(text.scrollHeight / line),
      visible: Math.round(text.clientHeight / line),
      scrolled: text.scrollTop > 0.5,
      newestInView: text.scrollHeight - text.clientHeight - text.scrollTop <= 1,
      ...data,
    };
  });
}

interface TextExpectation {
  /** Lines in view above the row. */
  visible: number;
  /** Lines the words take in total. */
  natural: number;
  scrolled: boolean;
}

function textProblems(layout: TextLayout, expected: TextExpectation): string[] {
  const problems: string[] = [];
  if (layout.visible !== expected.visible) problems.push(`${layout.visible} lines in view, expected ${expected.visible}`);
  if (layout.natural !== expected.natural) problems.push(`words take ${layout.natural} lines, expected ${expected.natural}`);
  if (layout.scrolled !== expected.scrolled) problems.push(expected.scrolled ? "not scrolled" : "scrolled");
  if (layout.dataLines !== layout.visible) problems.push(`pill reports ${layout.dataLines} lines`);
  if (layout.dataScrolled !== layout.scrolled) problems.push(`pill reports scrolled=${layout.dataScrolled}`);
  if (!layout.newestInView) problems.push("newest words out of view");
  return problems;
}

async function pillBox(page: Page): Promise<Box> {
  return page.evaluate(() => {
    const rect = (document.getElementById("island") as HTMLElement).getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
  });
}

interface Row {
  file: string;
  phase: string;
  box: Box;
  text: TextLayout;
  expected: TextExpectation;
  problems: string[];
}

interface ShotSpec {
  name: string;
  phase: string;
  dark: boolean;
  /** What the words must look like in this shot. */
  text: TextExpectation;
  run: (page: Page, id: number) => Promise<void>;
}

const NO_TEXT: TextExpectation = { visible: 0, natural: 0, scrolled: false };
const ONE_LINE: TextExpectation = { visible: 1, natural: 1, scrolled: false };

const WORDS_FEW = "Please send me the notes from today";

async function keyboardFocus(page: Page, id: number): Promise<void> {
  const payload = state("recording", WORDS_FEW, { elapsedMs: 5000, level: 0.55 }, id);
  await deliver(page, payload);
  await page.evaluate(`(() => {
    const targets = ["island-transcript", "island-today", "island-elapsed", "island-status"]
      .map((name) => document.getElementById(name));
    const counts = new Map();
    const observer = new MutationObserver((entries) => {
      for (const entry of entries) counts.set(entry.target, (counts.get(entry.target) || 0) + 1);
    });
    for (const target of targets) if (target) observer.observe(target, { childList: true, characterData: true, subtree: true });
    window.__repeatTextWrites = function() {
      let total = 0;
      for (const count of counts.values()) total += count;
      return { total, disconnect: function() { observer.disconnect(); } };
    };
  })()`);
  await deliver(page, payload);
  await deliver(page, payload);
  await deliver(page, payload);
  const writes = await page.evaluate(`(() => {
    const state = window.__repeatTextWrites();
    state.disconnect();
    return state.total;
  })()`);
  if (writes !== 0) throw new Error(`identical meter updates wrote ${writes} live text mutations`);

  await page.evaluate(`(() => {
    window.__focusProbe = [];
    document.addEventListener("focusin", function(event) {
      const active = document.activeElement;
      window.__focusProbe.push({ type: "in", target: event.target.id, id: active.id, visible: active.matches(":focus-visible"),
        actionsHidden: document.getElementById("island-actions").getAttribute("aria-hidden"),
        inert: document.getElementById("island-actions").hasAttribute("inert"),
        stopHidden: document.getElementById("island-stop").hidden, cancelHidden: document.getElementById("island-cancel").hidden });
    }, true);
    document.addEventListener("focusout", function(event) {
      window.__focusProbe.push({ type: "out", target: event.target.id, related: event.relatedTarget && event.relatedTarget.id });
    }, true);
  })()`);
  await page.keyboard.press("Tab");
  const groupFocus = await page.evaluate(() => {
    const active = document.activeElement;
    return { id: active?.id, focusVisible: active?.matches(":focus-visible") ?? false,
      insideIsland: document.getElementById("island")?.contains(active) ?? false,
      instance: active instanceof HTMLElement,
      actionsHidden: document.getElementById("island-actions")?.getAttribute("aria-hidden"),
      stopHidden: document.getElementById("island-stop")?.hidden, cancelHidden: document.getElementById("island-cancel")?.hidden,
      focusEvents: (window as unknown as { __focusProbe: unknown[] }).__focusProbe };
  });
  if (groupFocus.id !== "island") throw new Error(`first Tab should reach the named island group, reached ${JSON.stringify(groupFocus)}`);
  await page.keyboard.press("Tab");
  const finish = await page.evaluate(() => ({
    id: document.activeElement?.id,
    focusVisible: document.activeElement?.matches(":focus-visible") ?? false,
    insideIsland: document.getElementById("island")?.contains(document.activeElement) ?? false,
    role: document.getElementById("island")?.getAttribute("role"),
    label: document.getElementById("island")?.getAttribute("aria-label"),
    hidden: document.getElementById("island-actions")?.getAttribute("aria-hidden"),
    inert: document.getElementById("island-actions")?.hasAttribute("inert"),
    focusEvents: (window as unknown as { __focusProbe: unknown[] }).__focusProbe,
  }));
  if (finish.id !== "island-stop" || finish.role !== "group" || finish.label !== "Dictation controls" || finish.hidden !== "false" || finish.inert) {
    throw new Error(`keyboard focus did not expose the Finish action: ${JSON.stringify({ ...finish, initialGroupFocus: groupFocus })}`);
  }
  await page.keyboard.press("Tab");
  const cancel = await page.evaluate(() => document.activeElement?.id);
  if (cancel !== "island-cancel") throw new Error(`Tab should reach Cancel, reached ${cancel}`);
  await page.keyboard.press("Escape");
  const invokes = await page.evaluate(() => (window as unknown as { __invokes: Array<{ command: string }> }).__invokes.map((item) => item.command));
  if (invokes.includes("dismiss_dictation_island")) throw new Error("the island webview intercepted native Escape cancellation");
  console.log(`keyboard focus: Finish and Cancel reachable; text writes on repeat=0; native Escape remains external`);
}

const SPECS: ShotSpec[] = [
  { name: "no-words", phase: "recording", dark: false, text: NO_TEXT, run: (p, id) => deliver(p, state("recording", "", {}, id)) },
  {
    name: "today-note",
    phase: "recording",
    dark: false,
    text: NO_TEXT,
    run: (p, id) =>
      deliver(p, state("recording", "", { todayWords: [{ text: "thorough", usedToday: false }, { text: "bottleneck", usedToday: false }] }, id)),
  },
  { name: "five-words", phase: "recording", dark: false, text: ONE_LINE, run: (p, id) => speak(p, id, FIVE_WORDS, 40) },
  {
    name: "two-lines",
    phase: "recording",
    dark: false,
    text: { visible: 2, natural: 2, scrolled: false },
    run: (p, id) => speak(p, id, TWO_LINES, 30),
  },
  {
    name: "four-lines",
    phase: "recording",
    dark: false,
    text: { visible: 4, natural: 4, scrolled: false },
    run: (p, id) => speak(p, id, FOUR_LINES, 25),
  },
  {
    name: "twelve-lines-scrolled",
    phase: "recording",
    dark: false,
    text: { visible: 4, natural: 12, scrolled: true },
    run: (p, id) => speak(p, id, TWELVE_LINES, 25),
  },
  {
    name: "hover",
    phase: "recording",
    dark: false,
    text: ONE_LINE,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await pointer(p, true);
    },
  },
  {
    name: "processing",
    phase: "processing",
    dark: false,
    text: ONE_LINE,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await deliver(p, state("processing", WORDS_FEW, {}, id));
    },
  },
  {
    name: "copied",
    phase: "copied",
    dark: false,
    text: NO_TEXT,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await deliver(p, state("copied", WORDS_FEW, {}, id));
    },
  },
  {
    name: "error-with-words",
    phase: "error",
    dark: false,
    text: ONE_LINE,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await deliver(p, state("error", WORDS_FEW, { errorDetail: "The recording did not work out." }, id));
    },
  },
  {
    name: "own-use",
    phase: "inserted",
    dark: false,
    text: NO_TEXT,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await deliver(p, state("inserted", WORDS_FEW, { countedWords: [{ word: "thorough", useCount: 1 }] }, id));
    },
  },
  { name: "dark-no-words", phase: "recording", dark: true, text: NO_TEXT, run: (p, id) => deliver(p, state("recording", "", {}, id)) },
  {
    name: "dark-four-lines",
    phase: "recording",
    dark: true,
    text: { visible: 4, natural: 4, scrolled: false },
    run: (p, id) => speak(p, id, FOUR_LINES, 25),
  },
  {
    name: "dark-hover",
    phase: "recording",
    dark: true,
    text: ONE_LINE,
    run: async (p, id) => {
      await speak(p, id, WORDS_FEW, 40);
      await pointer(p, true);
    },
  },
  {
    name: "keyboard-focus",
    phase: "recording",
    dark: false,
    text: ONE_LINE,
    run: keyboardFocus,
  },
  {
    name: "dark-keyboard-focus",
    phase: "recording",
    dark: true,
    text: ONE_LINE,
    run: keyboardFocus,
  },
];

function verdict(box: Box): boolean {
  const centre = (box.left + box.right) / 2;
  return (
    Math.abs(box.bottom - EXPECTED_BOTTOM) <= TOLERANCE &&
    Math.abs(centre - EXPECTED_CENTRE) <= TOLERANCE &&
    box.left >= -TOLERANCE &&
    box.right <= WINDOW_WIDTH + TOLERANCE &&
    box.top >= -TOLERANCE
  );
}

function fmt(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

function linesCell(visible: number, natural: number, scrolled: boolean): string {
  return `${visible} / ${natural}${scrolled ? ", scrolled" : ""}`;
}

function rowPasses(row: Row): boolean {
  return verdict(row.box) && row.problems.length === 0;
}

function sizesTable(rows: Row[]): string {
  const lines = [
    `# Dictation pill sizes (CSS px = points, window ${WINDOW_WIDTH} x ${WINDOW_HEIGHT})`,
    "",
    `Expected anchor: bottom edge ${EXPECTED_BOTTOM}, horizontal centre ${EXPECTED_CENTRE} (tolerance ${TOLERANCE}); the pill must also stay inside the window.`,
    "Lines are counted in the real layout: lines in view / lines the words take; each shot must match its expected lines and scroll, and the newest words must be in view.",
    "",
    "| shot file | phase | width x height | lines in view / in text | expected | left | bottom | centre | result |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    const centre = (row.box.left + row.box.right) / 2;
    const seen = linesCell(row.text.visible, row.text.natural, row.text.scrolled);
    const expected = linesCell(row.expected.visible, row.expected.natural, row.expected.scrolled);
    const result = rowPasses(row) ? "PASS" : `FAIL${row.problems.length ? ` (${row.problems.join("; ")})` : ""}`;
    lines.push(
      `| ${row.file} | ${row.phase} | ${fmt(row.box.width)} x ${fmt(row.box.height)} | ${seen} | ${expected} | ${fmt(row.box.left)} | ${fmt(row.box.bottom)} | ${fmt(centre)} | ${result} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

interface Frame extends Box {
  t: number;
}

async function recordTake(page: Page): Promise<{ text: string; failed: boolean }> {
  const id = 500;
  // A plain string keeps the loop free of transpiler helpers inside the page.
  await page.evaluate(`(() => {
    window.__frames = [];
    window.__recording = true;
    const start = performance.now();
    function tick() {
      const rect = document.getElementById("island").getBoundingClientRect();
      window.__frames.push({ t: performance.now() - start, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height });
      if (window.__recording) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  })()`);
  await deliver(page, state("recording", "", {}, id));
  await page.waitForTimeout(200);
  const words = LONG_TAKE.match(/\S+\s*/g) ?? [];
  let shown = "";
  for (let index = 0; index < 120; index += 1) {
    shown += words[index % words.length];
    await deliver(page, state("recording", shown.trimEnd(), { level: 0.15 + 0.7 * Math.abs(Math.sin(index / 2.5)), elapsedMs: 3000 + index * 60 }, id));
    await page.waitForTimeout(60);
  }
  await deliver(page, state("processing", shown.trimEnd(), {}, id));
  await page.waitForTimeout(600);
  const frames = await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __recording: boolean };
    w.__recording = false;
    return w.__frames;
  });
  const list = frames as Frame[];
  let maxBottom = 0;
  let maxCentre = 0;
  let shrank = false;
  let minW = Infinity;
  let maxW = 0;
  let minH = Infinity;
  let maxH = 0;
  list.forEach((frame, index) => {
    maxBottom = Math.max(maxBottom, Math.abs(frame.bottom - EXPECTED_BOTTOM));
    maxCentre = Math.max(maxCentre, Math.abs((frame.left + frame.right) / 2 - EXPECTED_CENTRE));
    minW = Math.min(minW, frame.width);
    maxW = Math.max(maxW, frame.width);
    minH = Math.min(minH, frame.height);
    maxH = Math.max(maxH, frame.height);
    const before = list[index - 1];
    if (before && (frame.width < before.width - 0.01 || frame.height < before.height - 0.01)) shrank = true;
  });
  const failed = maxBottom > TOLERANCE || maxCentre > TOLERANCE || shrank;
  const header = [
    `frames recorded: ${list.length}`,
    `max |bottom - ${EXPECTED_BOTTOM}|: ${fmt(maxBottom)}`,
    `max |centre - ${EXPECTED_CENTRE}|: ${fmt(maxCentre)}`,
    `width or height decreased between frames: ${shrank ? "YES" : "no"}`,
    `width min/max: ${fmt(minW)} / ${fmt(maxW)}`,
    `height min/max: ${fmt(minH)} / ${fmt(maxH)}`,
    `result: ${failed ? "FAIL" : "PASS"}`,
    "",
    "t_ms left right top bottom width height",
  ];
  const body = list.map((f) => [f.t, f.left, f.right, f.top, f.bottom, f.width, f.height].map(fmt).join(" "));
  return { text: `${[...header, ...body].join("\n")}\n`, failed };
}

const COMPARE_SHOTS = ["no-words", "five-words", "two-lines", "four-lines", "twelve-lines-scrolled", "hover"];

function comparePage(rows: Row[], shots: Map<string, Buffer>): string {
  const cell = (src: string, width: number, caption: string) =>
    `<figure><img src="${src}" width="${width}" alt="" /><figcaption>${caption}</figcaption></figure>`;
  const cells: string[] = [];
  const refs = readdirSync(REFS).filter((name) => /^[\w.-]+\.png$/.test(name)).sort();
  for (const ref of refs) {
    const buffer = readFileSync(join(REFS, ref));
    const size = pngSize(buffer);
    cells.push(cell(`/refs/${ref}`, Math.round(size.width / 2), `reference: ${ref.replace(/\.png$/, "")} (${size.width / 2} x ${size.height / 2} pt image)`));
  }
  for (const name of COMPARE_SHOTS) {
    const file = `${PREFIX}pill-${name}.png`;
    const buffer = shots.get(file);
    const row = rows.find((entry) => entry.file === file);
    if (!buffer || !row) continue;
    const size = pngSize(buffer);
    const lines = row.text.visible === 0 ? "no words" : `${row.text.visible} of ${row.text.natural} lines in view`;
    cells.push(cell(`/shots/${file}`, Math.round(size.width / 2), `gloss ${name}: pill ${fmt(row.box.width)} x ${fmt(row.box.height)} pt, ${lines}`));
  }
  return (
    `<!doctype html><html><head><meta charset="utf-8" /><style>` +
    `body{margin:0;padding:16px;background:#fff;color:#222;font:12px -apple-system,system-ui,sans-serif;display:flex;flex-wrap:wrap;gap:16px;width:1000px}` +
    `figure{margin:0}img{display:block;border:1px solid #ccc}figcaption{margin-top:4px}</style></head><body>${cells.join("")}</body></html>`
  );
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const html = readFileSync("desktop/dictation.html", "utf8");
  const css = readFileSync("desktop/src/styles.css", "utf8");
  const bundle = bundleIsland();
  const shots = new Map<string, Buffer>();
  let compareHtml = "";

  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    const send = (type: string, body: string | Buffer) => {
      response.writeHead(200, { "content-type": type });
      response.end(body);
    };
    if (url === "/dictation.html") return send("text/html", html);
    if (url === "/src/styles.css") return send("text/css", css);
    if (url === "/src/island.ts") return send("text/javascript", bundle);
    if (url === "/brand/logo.svg") return send("image/svg+xml", readFileSync("desktop/public/brand/logo.svg"));
    if (url === "/compare") return send("text/html", compareHtml);
    if (url.startsWith("/refs/") && /^\/refs\/[\w.-]+\.png$/.test(url)) return send("image/png", readFileSync(join(REFS, url.slice(6))));
    if (url.startsWith("/shots/")) {
      const buffer = shots.get(decodeURIComponent(url.slice(7)));
      if (buffer) return send("image/png", buffer);
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (port <= 3600) throw new Error(`loopback port must stay above 3600, got ${port}`);
  const base = `http://127.0.0.1:${port}`;

  const profile = mkdtempSync(join(tmpdir(), "gloss-pill-shots-"));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  let failed = false;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: true,
      viewport: { width: WINDOW_WIDTH, height: WINDOW_HEIGHT },
      deviceScaleFactor: 2,
    });
    await context.addInitScript(STUB);

    async function open(dark: boolean): Promise<Page> {
      const page = await context!.newPage();
      await page.setViewportSize({ width: WINDOW_WIDTH, height: WINDOW_HEIGHT });
      await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
      await page.goto(`${base}/dictation.html`);
      await page.addStyleTag({ content: BACKDROP_CSS });
      await waitForListeners(page);
      return page;
    }

    const rows: Row[] = [];
  const selectedSpecs = ONLY ? SPECS.filter((spec) => ONLY.split(",").includes(spec.name)) : SPECS;
  if (selectedSpecs.length === 0) throw new Error(`no pill shot states match --only=${ONLY}`);
  for (const spec of selectedSpecs) {
      const page = await open(spec.dark);
      try {
        await spec.run(page, freshId());
        await page.waitForTimeout(SETTLE_MS);
        const file = `${PREFIX}pill-${spec.name}.png`;
        const buffer = await page.screenshot({ path: join(OUT, file) });
        shots.set(file, buffer);
        const box = await pillBox(page);
        const text = await textLayout(page);
        const row: Row = { file, phase: spec.phase, box, text, expected: spec.text, problems: textProblems(text, spec.text) };
        rows.push(row);
        console.log(
          `${file}: ${fmt(box.width)} x ${fmt(box.height)} bottom=${fmt(box.bottom)} lines=${linesCell(text.visible, text.natural, text.scrolled)} ${rowPasses(row) ? "PASS" : `FAIL ${row.problems.join("; ")}`}`,
        );
        if (!rowPasses(row)) failed = true;
      } finally {
        await page.close();
      }
    }
    writeFileSync(join(OUT, `${PREFIX}pill-sizes.md`), sizesTable(rows));

  if (!ONLY) {
    const takePage = await open(false);
    try {
      const take = await recordTake(takePage);
      writeFileSync(join(OUT, `${PREFIX}pill-bounds-frames.txt`), take.text);
      console.log(take.text.split("\n").slice(0, 7).join("\n"));
      if (take.failed) failed = true;
    } finally {
      await takePage.close();
    }
    }

    compareHtml = comparePage(rows, shots);
    const compare = await context.newPage();
    try {
      await compare.setViewportSize({ width: 1032, height: 600 });
      await compare.goto(`${base}/compare`);
      await compare.waitForFunction(() => Array.from(document.images).every((img) => img.complete && img.naturalWidth > 0));
      await compare.screenshot({ path: join(OUT, `${PREFIX}pill-vs-references.png`), fullPage: true });
    } finally {
      await compare.close();
    }
  } finally {
    if (context) await context.close().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
  if (failed) {
    console.error("pill anchor, growth or line check FAILED");
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
