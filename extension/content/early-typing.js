// Notes what the person types before the rest of gloss has started on the page:
// a slow page, or a browser that has just opened. It runs from the first moment
// of the page, reads only the field being typed in, and keeps two things in this
// page's memory: which text was there without the person, and what the field held
// after their last key. Nothing leaves from here. Once checks start, the writing
// controller takes the notes and this script stops; with checks off they are
// thrown away. Before the first read it asks whether checks are on for this page,
// and fields gloss never checks (passwords, cards, opted-out ones) are not read.
(() => {
  if (globalThis.glossEarlyTyping) return;
  const TYPED = new Set(["insertText", "insertCompositionText", "insertFromComposition", "insertLineBreak", "insertParagraph",
    "insertFromPaste", "insertFromDrop", "insertReplacementText"]);
  const MAX_LENGTH = 100_000;
  const MAX_PAGE_TEXTS = 20;
  const SETTINGS = { appOrigin: "https://gloss.li", checksEnabled: true, checksOffSites: [], checksPausedSites: {} };
  const ext = globalThis.GlossExtensionApi?.api;
  let notes = new WeakMap();
  let stopped = false;

  // The controller reads a rich field its own way, so spaces do not count here.
  const squash = (text) => text.normalize("NFC").replace(/\s+/gu, "");
  const byPerson = (type) => TYPED.has(type) || (typeof type === "string" && type.startsWith("delete"));

  function fieldOf(event) {
    let node = event.composedPath?.()[0] ?? event.target;
    if (node?.tagName === "TEXTAREA") return node;
    if (node?.tagName === "INPUT") return node;
    if (!node?.isContentEditable) return null;
    while (node.parentElement?.isContentEditable && node !== document.body) node = node.parentElement;
    return node;
  }

  function read(element) {
    if (!ext?.runtime?.id || !globalThis.glossFieldPolicy?.fieldKindForElement(element)
      || element.closest("[hidden], [inert], [aria-hidden='true']")
      || element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) {
      notes.delete(element);
      return null;
    }
    const text = element.isContentEditable ? element.textContent : element.value;
    return typeof text === "string" && text.length <= MAX_LENGTH ? squash(text) : null;
  }

  // Some editors draw a key themselves and send no input event. The change is
  // the person's when it is exactly what that key had to do.
  function madeBy(input, before, after) {
    if (!input) return false;
    let same = 0;
    while (same < before.length && same < after.length && before[same] === after[same]) same += 1;
    let tail = 0;
    while (tail < before.length - same && tail < after.length - same && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
    if (input.type.startsWith("delete")) return same + tail === after.length;
    return same + tail === before.length && after.slice(same, after.length - tail) === input.data;
  }

  // Whatever else changed the field: from then on its text counts as the page's.
  function settle(note, now) {
    if (now !== note.last && !madeBy(note.input, note.last, now)) note.page.push(now);
    note.last = now;
    note.input = null;
  }

  function onBeforeInput(event) {
    if (event.isTrusted !== true || !byPerson(event.inputType)) return;
    const element = fieldOf(event);
    const now = element && read(element);
    if (typeof now !== "string") return;
    let note = notes.get(element);
    if (!note) notes.set(element, note = { page: [now], last: now, input: null });
    settle(note, now);
    note.input = { type: event.inputType, data: squash(event.data ?? event.dataTransfer?.getData?.("text/plain") ?? "") };
  }

  function onInput(event) {
    const element = fieldOf(event);
    const note = element && notes.get(element);
    const now = note && read(element);
    if (typeof now !== "string") return;
    if (event.isTrusted === true && byPerson(event.inputType)) {
      note.last = now;
      note.input = null;
    } else settle(note, now);
  }

  function stop() {
    stopped = true;
    document.removeEventListener("beforeinput", onBeforeInput, true);
    document.removeEventListener("input", onInput, true);
  }

  function forget() {
    stop();
    notes = new WeakMap();
    ext?.storage?.onChanged?.removeListener?.(onSettings);
  }

  function onSettings(changes, area) {
    if (area === "local" && Object.keys(SETTINGS).some((key) => Object.hasOwn(changes, key))) forget();
  }

  // A frame of the site itself (a mail editor, for example) counts; what is
  // embedded from another site is left alone until full checks start there.
  function ownFrame() {
    try {
      return window.top.location.origin === location.origin;
    } catch {
      return false;
    }
  }

  // The same answer as `pageChecks` in lib/settings.mjs, which the full checks
  // ask for later. Anything unclear in the stored values means no.
  function checksOn(stored) {
    const site = (host) => String(host).trim().toLowerCase().replace(/\.$/, "");
    const bare = (host) => site(host).replace(/^www\./, "");
    const { appOrigin, checksEnabled, checksOffSites: off, checksPausedSites: paused } = stored;
    if (checksEnabled === false || location.origin === appOrigin) return false;
    if (!Array.isArray(off) || off.some((host) => bare(host) === bare(location.hostname))) return false;
    return Object.entries(paused ?? {}).every(([host, until]) => site(host) !== site(location.hostname) || !(until > Date.now()));
  }

  async function start() {
    if (!ownFrame() || !ext?.runtime?.id) return;
    ext.storage?.onChanged?.addListener?.(onSettings);
    try {
      // Straight from storage: the background may be asleep, and by the time it
      // wakes up a short sentence is already typed.
      const stored = await ext.storage.local.get(SETTINGS);
      if (stopped) return;
      if (!checksOn(stored)) {
        forget();
        return;
      }
      document.addEventListener("beforeinput", onBeforeInput, true);
      document.addEventListener("input", onInput, true);
    } catch {
      forget();
    }
  }

  globalThis.glossEarlyTyping = Object.freeze({
    stop,
    forget,
    // Tells for a sentence of this field whether the person wrote it. Asked once.
    take(element) {
      const note = notes.get(element);
      notes.delete(element);
      const now = note ? read(element) : null;
      if (typeof now !== "string") return null;
      settle(note, now);
      if (note.page.length > MAX_PAGE_TEXTS) return null;
      return (sentence) => {
        const text = squash(sentence);
        return text !== "" && now.includes(text) && !note.page.some((page) => page.includes(text));
      };
    },
  });
  void start();
})();
