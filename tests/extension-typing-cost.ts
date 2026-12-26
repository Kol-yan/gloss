// Measures in milliseconds what the extension adds to one letter and to one
// scroll step on heavy pages. The same page is typed in twice: in a browser
// without the extension and in one with it. Run from a copy outside the worktree:
//   npx tsx tests/extension-typing-cost.ts [page name] [--memory] [--profile file]
import { chromium, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness } from "./extension-e2e/harness";
import { stopExtensionClock, waitForWritingChecks, connectionAnswered } from "./extension-e2e/settling";
import { enterField, learnerAnswer, linesDrawn, HEAVY_PAGE_NAMES, HEAVY_PAGES, TYPED, type HeavyPage } from "./extension-e2e/typing-cost";

const ROUNDS = 2;
const KEY_GAP_MS = 45;
// Ten minutes at five letters a second.
const MEMORY_LETTERS = 3_000;
const MEMORY_LETTER_MS = 200;

const args = process.argv.slice(2);
const memory = args.includes("--memory");
const profileAt = args.indexOf("--profile");
const profile = profileAt >= 0 ? args[profileAt + 1] : null;
const chosen = HEAVY_PAGE_NAMES.filter((name) => args.includes(name));

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (values: number[], part: number) => values.length === 0 ? 0 : [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * part))];

async function busy(session: CDPSession): Promise<number> {
  const { metrics } = await session.send("Performance.getMetrics");
  return (metrics.find(({ name }) => name === "TaskDuration")?.value ?? 0) * 1000;
}

type Costs = { letters: number[]; pauses: number[]; scrolls: number[] };

// Every step is made in one page and then in the other, so whatever else the
// computer does slows both alike.
async function measure(pages: Page[]): Promise<Costs[]> {
  const targets = await Promise.all(pages.map(async (page) => {
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable", { timeDomain: "threadTicks" });
    return { page, session, costs: { letters: [], pauses: [], scrolls: [] } as Costs };
  }));
  const during = async (kind: keyof Costs, action: (page: Page) => Promise<void>, wait: number) => {
    for (const { page, session, costs } of targets) {
      const before = await busy(session);
      await action(page);
      await pause(wait);
      costs[kind].push(await busy(session) - before);
    }
  };
  const profiled = profile ? targets[0].session : null;
  await profiled?.send("Profiler.enable");
  await profiled?.send("Profiler.setSamplingInterval", { interval: 200 });
  await profiled?.send("Profiler.start");
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const letter of TYPED) await during("letters", (page) => page.keyboard.type(letter), KEY_GAP_MS);
    // The person stops: the check on this device runs and is drawn.
    await during("pauses", async () => undefined, 700);
  }
  if (profiled && profile) {
    const result = await profiled.send("Profiler.stop");
    await writeFile(profile, JSON.stringify(result.profile));
    return targets.map(({ costs }) => costs);
  }
  for (const { page } of targets) await page.mouse.move(900, 300);
  for (let step = 0; step < 24; step += 1) await during("scrolls", (page) => page.mouse.wheel(0, step < 12 ? 40 : -40), KEY_GAP_MS);
  return targets.map(({ costs }) => costs);
}

async function heap(session: CDPSession) {
  await session.send("HeapProfiler.collectGarbage");
  const { metrics } = await session.send("Performance.getMetrics");
  const value = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
  return { megabytes: +(value("JSHeapUsedSize") / 1e6).toFixed(2), nodes: value("Nodes"), listeners: value("JSEventListeners") };
}

// Ten minutes of typing on the extension's own clock. The sentence is taken out
// again each time, so the text does not grow.
async function measureMemory(page: Page) {
  const runFor = await stopExtensionClock(page);
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable", { timeDomain: "threadTicks" });
  const readings: Awaited<ReturnType<typeof heap>>[] = [];
  let letters = 0;
  while (letters <= MEMORY_LETTERS) {
    if (letters % (TYPED.length * 2 * 6) === 0) readings.push(await heap(session));
    for (const letter of TYPED) { await page.keyboard.type(letter); await runFor(MEMORY_LETTER_MS); }
    for (let index = 0; index < TYPED.length; index += 1) { await page.keyboard.press("Backspace"); await runFor(MEMORY_LETTER_MS); }
    letters += TYPED.length * 2;
  }
  readings.push(await heap(session));
  return readings;
}

async function pageWithoutExtension(name: HeavyPage): Promise<Page> {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.setContent(HEAVY_PAGES[name]);
  await enterField(page);
  return page;
}

async function main(): Promise<void> {
  const parent = await mkdtemp(path.join(tmpdir(), "gloss-typing-cost-"));
  try {
    const extensionPath = path.join(parent, "extension");
    await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPath },
    });
    for (const name of chosen.length ? chosen : HEAVY_PAGE_NAMES) {
      const plain = memory || profile ? null : await pageWithoutExtension(name);
      const harness = await startHarness({ extensionPath, checkerReady: true, fixtureHtml: HEAVY_PAGES[name], onApiRequest: learnerAnswer, viewport: { width: 1280, height: 720 } });
      try {
        const { page } = harness;
        // tsx names inner functions through this helper, which the page lacks.
      await page.evaluate("globalThis.__name = (made) => made");
      await waitForWritingChecks(page);
        await enterField(page);
        await connectionAnswered(page);
        const lines = await page.context().newCDPSession(page);
      await linesDrawn(page, lines);
      await lines.detach();
      await pause(2_500);
        if (memory) {
          console.log(JSON.stringify({ page: name, memory: await measureMemory(page) }));
          continue;
        }
        const [own, without] = await measure(plain ? [page, plain] : [page]);
        const row = (kind: keyof Costs) => ({
          ...(without ? { page50: +at(without[kind], 0.5).toFixed(1), page95: +at(without[kind], 0.95).toFixed(1) } : {}),
          gloss50: +at(own[kind], 0.5).toFixed(1), gloss95: +at(own[kind], 0.95).toFixed(1),
          ...(without ? { added50: +(at(own[kind], 0.5) - at(without[kind], 0.5)).toFixed(1), added95: +(at(own[kind], 0.95) - at(without[kind], 0.95)).toFixed(1) } : {}),
        });
        console.log(JSON.stringify({ page: name, letter: row("letters"), pause: row("pauses"), scroll: row("scrolls") }));
      } finally {
        await harness.close();
      await plain?.context().browser()?.close();
      }
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

void main();
