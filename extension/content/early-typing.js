// Notes what the person types before the rest of gloss has started on the page:
// a slow page, or a browser that has just opened. It runs from the first moment
// of the page, reads only the field being typed in, and keeps two things in this
// page's memory: which text was there without the person, and what the field held
// after their last key. Nothing leaves from here. Once checks start, the writing
// controller takes the notes and this script stops; with checks off they are
// thrown away.
(() => {
  if (globalThis.glossEarlyTyping) return;
  const TYPED = new Set(["insertText", "insertCompositionText", "insertFromComposition", "insertLineBreak", "insertParagraph",
    "insertFromPaste", "insertFromDrop", "insertReplacementText"]);
  const MAX_LENGTH = 100_000;
  const MAX_PAGE_TEXTS = 20;
  let notes = new WeakMap();

  // The controller reads a rich field its own way, so spaces do not count here.
  const squash = (text) => text.normalize("NFC").replace(/\s+/gu, "");
  const byPerson = (type) => TYPED.has(type) || (typeof type === "string" && type.startsWith("delete"));

  function fieldOf(event) {
    let node = event.composedPath?.()[0] ?? event.target;
    if (node?.tagName === "TEXTAREA") return node;
    if (node?.tagName === "INPUT") return ["text", "search", "email", "url"].includes(node.type) ? node : null;
    if (!node?.isContentEditable) return null;
    while (node.parentElement?.isContentEditable && node !== document.body) node = node.parentElement;
    return node;
  }

  function read(element) {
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
    if (event.isTrusted !== true) return;
    const element = fieldOf(event);
    const now = element && read(element);
    if (typeof now !== "string") return;
    let note = notes.get(element);
    if (!note) notes.set(element, note = { page: [now], last: now, input: null });
    settle(note, now);
    if (byPerson(event.inputType)) note.input = { type: event.inputType, data: squash(event.data ?? event.dataTransfer?.getData?.("text/plain") ?? "") };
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
    document.removeEventListener("beforeinput", onBeforeInput, true);
    document.removeEventListener("input", onInput, true);
  }

  document.addEventListener("beforeinput", onBeforeInput, true);
  document.addEventListener("input", onInput, true);

  globalThis.glossEarlyTyping = Object.freeze({
    stop,
    forget() {
      stop();
      notes = new WeakMap();
    },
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
})();
