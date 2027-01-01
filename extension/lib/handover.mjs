// Moving from a copy installed by hand to the one from the Chrome Web Store.
// The two have different IDs, so the browser treats them as two extensions with
// separate storage. The store copy asks the other one for the person's
// settings, keeps them, reads them back, and only then the other copy removes
// itself. Until that is confirmed the copy installed by hand checks the fields
// and the store copy is silent; from then on it is the other way round.
//
// The store copy asks for nothing before the person has turned checks on in it:
// an answer given to the other copy does not count here. Until then, and after
// "Not now", the other copy goes on as before.
//
// The browser names the sender of every message, and each copy answers only the
// other one. Nothing is sent anywhere else. Firefox has one ID everywhere and
// needs none of this.

import { DEFAULT_ORIGIN, parseAppOrigin } from "../capture.mjs";
import { mergeDictionary, dictionaryKey } from "./dictionary.mjs";
import { mergeDismissed } from "./dismissals.mjs";
import { consentGiven, displaySite, readPausedSites, readSettings } from "./settings.mjs";
import { queueStorageWrite } from "./storage-queue.mjs";

/** The ID of every build with the permanent key (packaging/build.ts). */
export const MANUAL_ID = "eopbffapghhildghekakcmpejicjnfib";
/** The ID the Chrome Web Store gives the listing. Empty until there is a draft,
 * and everything in this file stays off. Write the same ID into
 * `CHROME_STORE_ID` in desktop/src-tauri/src/browser_link/hosts.rs; see
 * docs/releasing.md. */
export const CHROME_STORE_ID = "";

const TYPE = "gloss-handover";
const WAIT_MS = 3_000;
const RETRY_MS = 30_000;
// Open pages take the marks of the leaving copy away before it goes.
const LEAVE_MS = 1_000;
const MAX_ROUNDS = 3;
const KEYS = Object.freeze(["appOrigin", "checksEnabled", "checksOffSites", "checksPausedSites", "appearance",
  "dictionaryWords", "dictionarySync", "dictionaryBackup", "dismissedFindings"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** What the store copy writes: its own values joined with the other copy's.
 * The switch is not among them: it is the person's answer to this copy. */
export function mergeStored(own, theirs, now = Date.now()) {
  const mine = readSettings(own);
  const other = readSettings(theirs);
  const pauses = { ...mine.checksPausedSites };
  for (const [host, until] of Object.entries(readPausedSites(theirs, now))) pauses[host] = Math.max(until, pauses[host] ?? 0);
  const known = new Set(mine.checksOffSites.map(displaySite));
  const dismissed = mergeDismissed(own.dismissedFindings, theirs.dismissedFindings);
  return {
    appOrigin: mine.appOrigin && mine.appOrigin !== DEFAULT_ORIGIN ? mine.appOrigin : other.appOrigin ?? DEFAULT_ORIGIN,
    checksOffSites: [...mine.checksOffSites, ...other.checksOffSites.filter((site) => !known.has(displaySite(site)))].sort(),
    checksPausedSites: pauses,
    ...(own.appearance === undefined && ["system", "light", "dark"].includes(theirs.appearance) ? { appearance: theirs.appearance } : {}),
    ...mergeDictionary(own, theirs),
    ...(dismissed ? { dismissedFindings: dismissed } : {}),
  };
}

/** Whether everything of the other copy can be read back from `stored`. */
export function holdsAll(stored, theirs, now = Date.now()) {
  const kept = readSettings(stored);
  const other = readSettings(theirs);
  const sites = new Set(kept.checksOffSites.map(displaySite));
  const words = new Set((stored.dictionaryWords ?? []).map(dictionaryKey));
  const removed = new Set((stored.dictionarySync?.unsent ?? []).filter((change) => !change.add).map((change) => dictionaryKey(change.word)));
  const list = mergeDictionary({}, theirs);
  // When both follow one list on the Mac, only what it does not have yet counts.
  const wanted = list.dictionarySync?.id && list.dictionarySync.id === stored.dictionarySync?.id
    ? list.dictionarySync.unsent.filter((change) => change.add).map((change) => change.word) : list.dictionaryWords;
  const hashes = new Set([stored.dismissedFindings, stored.dismissedFindings?.earlier].flatMap((list) => list?.hashes ?? []));
  return kept.appOrigin !== null
    && (other.appOrigin === null || other.appOrigin === DEFAULT_ORIGIN || kept.appOrigin !== DEFAULT_ORIGIN)
    && other.checksOffSites.every((site) => sites.has(displaySite(site)))
    && Object.entries(readPausedSites(theirs, now)).every(([host, until]) => kept.checksPausedSites[host] >= until || until <= Date.now())
    && wanted.every((word) => words.has(dictionaryKey(word)) || removed.has(dictionaryKey(word)))
    && (mergeDismissed(null, theirs.dismissedFindings)?.hashes ?? []).every((hash) => hashes.has(hash));
}

async function markOf(data) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(KEYS.map((key) => data[key] ?? null))));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The part of this copy, or null when there is nothing to move: no store ID
 * yet, a build with another ID, or Firefox.
 * @param {{ runtime: any, management?: any, storage: any, storeId?: string, setTimer?: (run: () => void, ms: number) => unknown }} options */
export function createHandover({ runtime, management, storage, storeId = CHROME_STORE_ID, setTimer = (run, ms) => setTimeout(run, ms) }) {
  if (!storeId || (runtime?.id !== storeId && runtime?.id !== MANUAL_ID)) return null;
  const store = runtime.id === storeId;
  const otherId = store ? MANUAL_ID : storeId;

  // null when the other copy is not here, is turned off or does not know this;
  // {} when it is here and slow.
  const ask = (step, more = {}) => Promise.race([
    Promise.resolve(runtime.sendMessage(otherId, { type: TYPE, step, ...more })).then((answer) => answer ?? null, () => null),
    new Promise((resolve) => setTimer(() => resolve({}), WAIT_MS)),
  ]);

  const side = store ? storeSide() : manualSide();
  runtime.onMessageExternal?.addListener((message, sender, respond) => {
    if (sender?.id !== otherId || message?.type !== TYPE) return false;
    side.answer(message).then(respond, () => respond({ ok: false }));
    return true;
  });
  const ready = () => side.ready().catch(() => undefined);
  void ready();
  return { ready, silent: side.silent, refresh: side.refresh, replaced: side.replaced };

  function storeSide() {
    // True while the other copy still has the fields.
    let silent = true;
    let moving = null;
    let retrying = false;

    async function move() {
      let theirs = await ask("take");
      if (!theirs) {
        // Asked again when that copy starts, so one that is updated or turned
        // on later is moved too.
        silent = false;
        return;
      }
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        if (!isObject(theirs?.data) || typeof theirs.mark !== "string") break;
        const { data, mark } = theirs;
        const kept = await queueStorageWrite(async () => {
          await storage.set(mergeStored(await storage.get([...KEYS]), data));
          return holdsAll(await storage.get([...KEYS]), data);
        }).catch(() => false);
        if (!kept) break;
        // Something changed there in between: it answers with the new state.
        theirs = await ask("kept", { mark });
        if (theirs?.ok === true || theirs === null) {
          await storage.set({ handover: "done" });
          silent = false;
          return;
        }
      }
      retrying = true;
      setTimer(() => { retrying = false; void start(); }, RETRY_MS);
    }

    async function start() {
      if (!await consentGiven(storage)) return;
      if ((await storage.get({ handover: null })).handover === "done") {
        silent = false;
        return;
      }
      moving ??= move().finally(() => { moving = null; });
      await moving;
    }

    return {
      // Asked before every answer to a page, so the move that follows
      // "Turn on checks" is over before a page hears that checks are on.
      ready: async () => { if (silent && !retrying) await start(); },
      silent: () => silent,
      refresh: () => undefined,
      replaced: () => false,
      async answer(message) {
        if (message.step !== "hello") return { ok: false };
        await start();
        return { ok: true, active: !silent };
      },
    };
  }

  function manualSide() {
    // { checksEnabled, moved }: the person's own switch while this copy is
    // silent, and whether the settings are confirmed in the store copy.
    let replaced = null;

    async function read() {
      const stored = await storage.get([...KEYS, "replaced"]);
      const data = Object.fromEntries(KEYS.filter((key) => stored[key] !== undefined).map((key) => [key, stored[key]]));
      if (isObject(stored.replaced)) data.checksEnabled = stored.replaced.checksEnabled ?? undefined;
      return { data, mark: await markOf(data) };
    }

    // The browser switch of this copy does the work: pages, the marks for the
    // Mac app and the link to it all follow it already.
    const stepBack = (moved) => queueStorageWrite(async () => {
      const stored = await storage.get({ checksEnabled: null, replaced: null });
      // null: nobody has turned this copy on yet, and its question stays open.
      const own = (stored.replaced ?? stored).checksEnabled ?? null;
      replaced = { checksEnabled: own, moved: moved || stored.replaced?.moved === true };
      await storage.set({ replaced, ...(own === null ? {} : { checksEnabled: false }) });
    });

    const comeBack = () => queueStorageWrite(async () => {
      const stored = await storage.get({ replaced: null });
      const own = stored.replaced?.checksEnabled ?? null;
      if (isObject(stored.replaced)) await storage.set({ replaced: null, ...(own === null ? {} : { checksEnabled: own }) });
      replaced = null;
    });

    const leave = () => setTimer(() => {
      void Promise.resolve(management?.uninstallSelf?.({ showConfirmDialog: false })).catch(() => undefined);
    }, LEAVE_MS);

    async function start() {
      replaced = (await storage.get({ replaced: null })).replaced ?? null;
      const answer = await ask("hello");
      if (answer?.active !== true) {
        // The store copy is gone or turned off, or it is about to take over.
        if (replaced && !answer) await comeBack();
        return;
      }
      if (replaced?.moved) leave();
      else await stepBack(false);
    }

    let asking = null;
    let started = null;
    return {
      ready: () => (started ??= start()),
      silent: () => false,
      replaced: () => replaced !== null,
      refresh() {
        if (replaced) asking ??= start().catch(() => undefined).finally(() => { asking = null; });
      },
      async answer(message) {
        if (message.step === "take") return { ok: true, ...await read() };
        if (message.step !== "kept") return { ok: false };
        const now = await read();
        if (now.mark !== message.mark) return { ok: false, ...now };
        await stepBack(true);
        leave();
        return { ok: true };
      },
    };
  }
}
