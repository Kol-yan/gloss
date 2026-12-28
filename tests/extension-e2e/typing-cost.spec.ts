// Typing must stay fast on heavy pages. A slow computer must not fail this, so
// it counts what the extension does for one letter and one scroll step, and no
// milliseconds. `tests/extension-typing-cost.ts` measures the time.
import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness } from "./harness";
import { connectionAnswered, passFrames, stopExtensionClock, waitForWritingChecks } from "./settling";
import {
  countingPackage, EDITOR_PARAGRAPHS, enterField, extensionWorld, HEAVY_PAGE_NAMES, HEAVY_PAGES, learnerAnswer, linesDrawn, typeLetters, typingWorkEnded,
  workDuring,
  type HeavyPage, type Work,
} from "./typing-cost";

const LETTERS = " He goed there";
const SCROLL_STEPS = 10;

// About twice the work of today. The rich editor reads each of its paragraphs
// once for a letter. The changing page redraws in every frame, and a slow
// computer has more frames between two letters, so it has more room.
const LETTER: Work = { splitUnits: 4_000, searchedUnits: 15_000, styles: 80, boxes: 50, nodesWalked: 0, messages: 0, observers: 0 };
const SCROLL: Work = { splitUnits: 1_000, searchedUnits: 1_000, styles: 20, boxes: 20, nodesWalked: 0, messages: 0, observers: 0 };
const BUDGETS: Record<HeavyPage, { letter: Work; scroll: Work }> = {
  "5000 paragraphs": { letter: LETTER, scroll: SCROLL },
  "50 fields": { letter: { ...LETTER, styles: 250, boxes: 160 }, scroll: { ...SCROLL, styles: 200, boxes: 130 } },
  "long rich editor": {
    letter: { ...LETTER, styles: EDITOR_PARAGRAPHS * 4, boxes: 150, nodesWalked: EDITOR_PARAGRAPHS * 3 },
    scroll: { ...SCROLL, boxes: 130 },
  },
  "self-changing page": { letter: { ...LETTER, styles: 300, boxes: 200 }, scroll: { ...SCROLL, styles: 300, boxes: 200 } },
};

type Slowdown = { file: string; from: string; to: string };

let parent = "";
let built = "";
let copies = 0;

test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  parent = await mkdtemp(path.join(tmpdir(), "gloss-typing-cost-"));
  built = path.join(parent, "built");
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: built },
  });
});
test.afterAll(async () => { if (parent) await rm(parent, { recursive: true, force: true }); });

function tooMuch(name: HeavyPage, work: { letter: Work; scroll: Work }): string[] {
  return (["letter", "scroll"] as const).flatMap((step) => (Object.keys(work[step]) as (keyof Work)[])
    .filter((key) => work[step][key] > BUDGETS[name][step][key]).map((key) => `${step}.${key}`));
}

/** The work for one letter and for one scroll step, on average. */
async function workOn(name: HeavyPage, slowdown?: Slowdown, lateAnswerMs = 0): Promise<{ letter: Work; scroll: Work }> {
  const extensionPath = await countingPackage(built, path.join(parent, `counting-${copies += 1}`), slowdown, lateAnswerMs);
  const harness = await startHarness({
    extensionPath, checkerReady: true, fixtureHtml: HEAVY_PAGES[name], onApiRequest: learnerAnswer, viewport: { width: 1280, height: 720 },
  });
  try {
    const { page } = harness;
    const session = await page.context().newCDPSession(page);
    await waitForWritingChecks(page);
    await enterField(page);
    await connectionAnswered(page);
    await linesDrawn(page, session);
    // The pauses of the extension end only when the test says so: a slow
    // computer cannot put a check between two letters.
    const runFor = await stopExtensionClock(page);
    await runFor(3_000);
    await passFrames(page);
    const world = await extensionWorld(session);
    const each = (work: Work, count: number) => Object.fromEntries(
      Object.entries(work).map(([key, value]) => [key, Math.round(value / count)])) as Work;
    const letter = each(await workDuring(world, () => typeLetters(page, LETTERS)), LETTERS.length);
    // After the pause the text goes to the check on this device: a proof that
    // the counters see the extension at work.
    const rest = await workDuring(world, async () => { await runFor(3_000); await passFrames(page); });
    expect(rest.messages).toBeGreaterThan(0);
    // The answer splits the text into sentences again. That belongs to the
    // last letter and may not land in the scroll steps.
    await typingWorkEnded(page, world, runFor);
    await page.mouse.move(900, 300);
    const scroll = each(await workDuring(world, async () => {
      for (let step = 0; step < SCROLL_STEPS; step += 1) {
        await page.mouse.wheel(0, 40);
        await passFrames(page, 2);
      }
    }), SCROLL_STEPS);
    console.log(JSON.stringify({ page: name, ...(slowdown ? { slowdown: slowdown.file } : {}), letter, scroll }));
    return { letter, scroll };
  } finally {
    await harness.close();
  }
}
for (const name of HEAVY_PAGE_NAMES) {
  test(`${name}: a letter and a scroll step cost little work`, async () => {
    const work = await workOn(name);
    expect(tooMuch(name, work), JSON.stringify(work)).toEqual([]);
  });
}

test("an answer that comes late is not counted as scrolling", async () => {
  const work = await workOn("long rich editor", undefined, 600);
  expect(tooMuch("long rich editor", work), JSON.stringify(work)).toEqual([]);
});

// The check itself is checked: with one of the savings taken out it must fail.
const SLOWDOWNS: { what: string; page: HeavyPage; expected: string[]; change: Slowdown }[] = [
  {
    what: "reading the whole editor every time it is needed", page: "long rich editor", expected: ["letter.nodesWalked", "scroll.nodesWalked"],
    change: { file: "content/field-registry.js", from: "if (entry.observer.takeRecords().length || fresh) entry", to: "entry" },
  },
  {
    what: "finding every sentence again after each letter", page: "long rich editor", expected: ["letter.splitUnits"],
    change: { file: "content/writing-controller.js", from: "const LONG_TEXT = 6000;", to: "const LONG_TEXT = Infinity;" },
  },
];
for (const { what, page, expected, change } of SLOWDOWNS) {
  test(`notices ${what}`, async () => {
    expect(tooMuch(page, await workOn(page, change))).toEqual(expect.arrayContaining(expected));
  });
}
