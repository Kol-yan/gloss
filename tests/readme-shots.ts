// Takes the pictures the README and the site show, from the built extension and
// the real screens of this checkout: `npm run screenshots`. It needs no key and
// no network: the text checks run on the device, and the server starts with
// simulated providers and a throwaway database. A picture is written only when
// the screen shows what the README says about it, so a changed program fails
// here instead of leaving an old picture.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type Page } from "@playwright/test";
import { serverEnv } from "./e2e/env";
import type { ApiRequest, ApiResponse } from "./extension-e2e/harness";
import { badge, buildShotExtension, card, openDictationBar, openExtension, underlines, waitForRed } from "./helpers/shot-stage";

const OUT = path.resolve(process.env.GLOSS_SCREENSHOTS_OUT?.trim() || ".");
const README = path.join(OUT, "docs/screenshots");
const SITE = path.join(OUT, "public/landing");
const PORT = Number(process.env.GLOSS_SCREENSHOTS_PORT ?? 3741);
const BASE = `http://127.0.0.1:${PORT}`;

// Four mistakes the checker on the device knows.
const LETTER = [
  "Hi Maria,",
  "",
  "Thanks for the feedbacks. Can we move the demo untill Thursday?",
  "We has fixed the login page, but we still need too test the payment form.",
].join("\n");

// A word saved earlier, as the server names it in its answer to a check.
const SAVED_WORD = {
  text: "exhausted", meaning: "extremely tired", ipa: "/\u026a\u0261\u02c8z\u0254st\u026ad/", phrase: "very tired",
  sentence: "After the long trip I was very tired and went straight to bed.",
};

function savedWordApi(request: ApiRequest): ApiResponse | undefined {
  if (request.path !== "/api/proofread") return undefined;
  const body = request.body as { text?: string; sentences?: string[] };
  const text = body.text ?? body.sentences?.join(" ") ?? "";
  const start = text.indexOf(SAVED_WORD.phrase);
  return { body: { textHash: "a".repeat(64), unknown: [], suggestions: start < 0 ? [] : [{
    id: "saved-word", source: "ai", origin: "learning", category: "expression", start, end: start + SAVED_WORD.phrase.length,
    original: SAVED_WORD.phrase, replacement: SAVED_WORD.text, reason: "A word from My words fits here.",
    meaning: SAVED_WORD.meaning, ipa: SAVED_WORD.ipa, meaningChange: false, word: { text: SAVED_WORD.text, rank: 0 },
  }] } };
}

const LETTER_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>New message</title><style>
*{box-sizing:border-box;margin:0}
body{height:460px;padding:30px;background:#edf0ed;color:#1d2a2f;font:16px/1.4 -apple-system,"Helvetica Neue",sans-serif}
main{height:400px;overflow:hidden;background:#fff;border-radius:16px;box-shadow:0 12px 34px rgba(29,42,47,.12)}
h1{padding:14px 24px;background:#f7f8f7;border-bottom:1px solid #e6eae8;font-size:15px;font-weight:600}
dl{padding:0 24px}dl div{display:flex;padding:13px 0 12px;border-bottom:1px solid #e9ecea;font-size:15px}dt{width:74px;color:#66757b}
textarea{display:block;width:680px;height:238px;padding:20px 24px;border:0;outline:0;resize:none;background:#fff;color:inherit;font:18px/30px -apple-system,"Helvetica Neue",sans-serif;letter-spacing:-.01em}
</style></head><body><main><h1>New message</h1><dl><div><dt>To</dt><dd>Maria</dd></div><div><dt>Subject</dt><dd>Release and demo</dd></div></dl>
<textarea aria-label="Message" spellcheck="false"></textarea></main></body></html>`;

function expectShown(shown: string, parts: readonly string[], where: string): void {
  const text = shown.replace(/\s+/gu, " ");
  for (const part of parts) if (!text.includes(part)) throw new Error(`${where} does not show "${part}". It shows: ${text}`);
}

// The card alone with its own shadow on a transparent ground, for the tiles of the site.
async function shootCard(page: Page, file: string): Promise<void> {
  await page.addStyleTag({ content: "body,body>main,body>main *{color:transparent!important;background:none!important;border-color:transparent!important;box-shadow:none!important;caret-color:transparent!important}" });
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = ".gs-line{visibility:hidden}";
    document.querySelector("gloss-ui")?.shadowRoot?.append(style);
  });
  // Everything else keeps its place: the card closes when its field moves.
  await page.waitForTimeout(300);
  const box = (await card(page).boundingBox())!;
  const side = 26;
  await page.screenshot({
    path: path.join(SITE, file), omitBackground: true,
    clip: { x: box.x - side, y: box.y - 10, width: box.width + 2 * side, height: box.height + 54 },
  });
}

async function shootExtension(): Promise<void> {
  const extension = await buildShotExtension();
  try {
    const harness = await openExtension(extension.dir, LETTER_PAGE, { viewport: { width: 760, height: 460 } });
    try {
      const { page } = harness;
      await page.getByLabel("Message").click();
      await page.getByLabel("Message").pressSequentially(LETTER, { delay: 5 });
      await waitForRed(page, 4);
      // The lines keep the order of the text: feedbacks, untill, has, too.
      const line = (await underlines(page).nth(2).boundingBox())!;
      await page.mouse.move(line.x + line.width / 2, line.y - 6);
      await card(page).waitFor();
      expectShown(await card(page).innerText(), ["Fix the grammar", "has", "have"], "The card in check.png");
      await page.waitForTimeout(400);
      await waitForRed(page, 4);
      if (!(await badge(page).isVisible())) throw new Error("The badge is not on the picture");
      await page.screenshot({ path: path.join(README, "check.png") });
      await shootCard(page, "tile-check.png");
    } finally { await harness.close(); }
    const saved = await openExtension(extension.dir, LETTER_PAGE, { viewport: { width: 760, height: 460 }, api: savedWordApi });
    try {
      const { page } = saved;
      await page.getByLabel("Message").click();
      await page.getByLabel("Message").pressSequentially(SAVED_WORD.sentence, { delay: 5 });
      const line = page.locator("gloss-ui .gs-line.is-learning").first();
      await line.waitFor();
      const box = (await line.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y - 6);
      await card(page).waitFor();
      expectShown(await card(page).innerText(), [SAVED_WORD.phrase, SAVED_WORD.text, SAVED_WORD.meaning, "Open in My words"], "The card in tile-words.png");
      // A word to use is advice: it is never counted as a mistake.
      await waitForRed(page, 0);
      await shootCard(page, "tile-words.png");
    } finally { await saved.close(); }
  } finally { await extension.remove(); }
}

async function shootDictation(browser: Browser): Promise<void> {
  const bar = await openDictationBar(browser);
  try {
    // Raw words, before gloss tidies them up: that is what the bar shows while a person speaks.
    await bar.show({ phase: "recording", text: "um send me the the notes" });
    const box = (await bar.page.locator("#island").boundingBox())!;
    expectShown(await bar.page.locator("#island").innerText(), ["um send me the the notes", "00:05"], "The dictation bar");
    const side = 21;
    await bar.page.screenshot({
      path: path.join(SITE, "tile-dictate.png"), omitBackground: true,
      clip: { x: box.x - side, y: box.y - 19, width: box.width + 2 * side, height: Math.min(box.height + 27, 152 - box.y + 19) },
    });
  } finally { await bar.close(); }
}

async function waitForServer(server: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`The server stopped with code ${server.exitCode}; is port ${PORT} free?`);
    if (await fetch(`${BASE}/api/health`).then((response) => response.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The server did not start");
}

// The words of a learner after a few days. They are saved through the same
// request the extension sends; only the passed time is written directly.
const WORDS = [
  { text: "bottleneck", meaning: "A stage that slows down the rest of a process.", sentence: "The review step is a bottleneck for the whole team." },
  { text: "meticulous", meaning: "Very careful about every detail.", sentence: "Her notes from the meeting were meticulous." },
  { text: "reluctant", meaning: "Not willing to do something.", sentence: "He was reluctant to change the date again." },
] as const;

async function saveWords(page: Page, databasePath: string): Promise<void> {
  for (const word of WORDS) {
    const status = await page.evaluate(async (body) => (await fetch("/api/expressions/capture", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).status, word);
    if (status !== 200) throw new Error(`Saving ${word.text} answered ${status}`);
  }
  const db = new DatabaseSync(databasePath);
  try {
    const row = (text: string) => db.prepare("SELECT id, learner_id FROM expressions WHERE text = ?").get(text) as { id: string; learner_id: string };
    db.prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE text IN ('reluctant', 'meticulous', 'bottleneck')").run();
    const used = row("meticulous");
    db.prepare(`INSERT INTO evidence_events (id, learner_id, expression_id, kind, created_at, document_id)
      VALUES (?, ?, ?, 'independent_writing', ?, ?)`)
      .run(crypto.randomUUID(), used.learner_id, used.id, new Date(Date.now() - 4 * 86_400_000).toISOString(), crypto.randomUUID());
  } finally { db.close(); }
}

async function shootScreens(browser: Browser): Promise<void> {
  const data = await mkdtemp(path.join(tmpdir(), "gloss-shots-data-"));
  const databasePath = path.join(data, "gloss.db");
  const env = { ...process.env, ...serverEnv(), GLOSSY_DATABASE_PATH: databasePath, GLOSSY_PUBLIC_URL: BASE };
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(PORT)], { env, stdio: "ignore" });
  try {
    await waitForServer(server);
    const invite = spawnSync(process.execPath, ["--import", "tsx", "scripts/invite.ts", "--label", "screenshots", "--uses", "1", "--profile", "pilot"], { env, encoding: "utf8" });
    const context = await browser.newContext({ viewport: { width: 1000, height: 675 }, deviceScaleFactor: 2, colorScheme: "light", reducedMotion: "reduce" });
    // Every machine has other voices; the buttons look as they do on a Mac.
    await context.addInitScript(() => { speechSynthesis.getVoices = () => [{ lang: "en-US", localService: true, name: "Samantha", default: true, voiceURI: "Samantha" }]; });
    const page = await context.newPage();
    await page.goto(invite.stdout.trim());
    await page.getByRole("button", { name: "Continue" }).click();
    await page.waitForURL("**/onboarding");
    await saveWords(page, databasePath);

    await page.setViewportSize({ width: 1000, height: 900 });
    await page.goto(`${BASE}/expressions`);
    const nextUp = page.getByRole("region", { name: "Next up" });
    await nextUp.waitFor();
    expectShown(await nextUp.innerText(), [...WORDS.flatMap((word) => [word.text, word.meaning]), "1 of 2", "US IPA", "Practice these words"], "my-words.png");
    const list = (await nextUp.boundingBox())!;
    await page.screenshot({ path: path.join(README, "my-words.png"), clip: { x: 0, y: 0, width: 1000, height: Math.ceil(list.y + list.height) + 24 } });

    await page.goto(`${BASE}/practice?fixture=model-feedback`);
    const session = page.getByRole("region", { name: "Practice session" });
    await session.getByText("Almost", { exact: true }).waitFor();
    expectShown(await session.innerText(), ["Almost", "Got it", "Fix", "bottleneck", "US IPA", "Meaning", "Example", "Continue"], "practice.png");
    await page.waitForTimeout(400);
    const answer = (await page.locator(".practice-session-answer-screen").boundingBox())!;
    await page.screenshot({
      path: path.join(README, "practice.png"),
      clip: { x: answer.x - 60, y: answer.y - 41, width: answer.width + 120, height: answer.height + 90 },
    });
  } finally {
    server.kill();
    await rm(data, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  // The pictures must show this checkout, so an earlier build is not trusted.
  const built = spawnSync("npm", ["run", "build"], { stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) throw new Error("The build failed");
  const browser = await chromium.launch();
  try {
    // All three finish and clean up after themselves before a failure is reported.
    const results = await Promise.allSettled([shootExtension(), shootDictation(browser), shootScreens(browser)]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  } finally { await browser.close(); }
  console.log(`Pictures written to ${path.relative(process.cwd(), README) || "."} and ${path.relative(process.cwd(), SITE)}. Look at them before you commit.`);
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
