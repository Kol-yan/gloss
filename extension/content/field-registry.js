// Field discovery and text snapshots shared by the writing controllers.
// Cloud ranges use UTF-16 offsets into NFC text with LF line endings. The
// adapter keeps those offsets separate from the page's actual DOM/value.
(() => {
  const adapters = [];
  const handles = new WeakMap();
  const versions = new WeakMap();
  const reads = new WeakMap();
  const EDITORS = [
    ["canvas", "Canvas"],
    [".ace_editor", "Ace"],
    [".monaco-editor", "Monaco"],
    [".cm-editor", "CodeMirror"],
    [".CodeMirror", "CodeMirror"],
  ];
  const NORMALIZE = (text) => text.normalize("NFC").replace(/\r\n?/g, "\n");
  const graphemes = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

  function register(adapter) {
    if (!adapter || typeof adapter.kind !== "string" || typeof adapter.matches !== "function"
      || typeof adapter.read !== "function" || typeof adapter.rangeFor !== "function") {
      throw new TypeError("Invalid field adapter");
    }
    if (!adapters.some((item) => item.kind === adapter.kind)) adapters.push(adapter);
  }

  function unsupportedEditorIn(node) {
    let element = node instanceof Element ? node : node?.parentElement ?? node?.host ?? null;
    while (element) {
      for (const [selector, name] of EDITORS) {
        if (element.matches(selector)) return { name, element };
      }
      element = element.parentElement ?? element.getRootNode?.().host ?? null;
    }
    return null;
  }

  function targetElement(target) {
    if (!(target instanceof Element) || globalThis.glossUi?.isOwnNode(target)) return null;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return target;
    if (!target.isContentEditable) return null;
    let root = target;
    while (root.parentElement?.isContentEditable && root !== document.body) root = root.parentElement;
    return root;
  }

  function kindFor(element) {
    const kind = globalThis.glossFieldPolicy?.fieldKindForElement(element);
    return adapters.find((adapter) => adapter.kind === kind && adapter.matches(element)) ?? null;
  }

  function resolve(target) {
    const element = targetElement(target);
    if (!element || !element.isConnected || unsupportedEditorIn(element)) return null;
    const adapter = kindFor(element);
    if (!adapter) return null;
    let field = handles.get(element);
    if (!field || field.adapter !== adapter) {
      field = Object.freeze({ element, kind: adapter.kind, adapter });
      handles.set(element, field);
    }
    return field;
  }

  // Letters, digits and common signs that are one character each, never join a
  // neighbor and are already in NFC. In such a text every offset is itself.
  const SIMPLE_TEXT = /^[\0-\f\x0e-\u02ff\u0400-\u0482\u048a-\u052f\u2010-\u2027\u20ac]*$/;
  let sameOffsets = [];

  function identityMap(length) {
    if (sameOffsets.length <= length) sameOffsets = Object.freeze(Array.from({ length: Math.max(1024, length * 2) }, (_, index) => index));
    return sameOffsets;
  }

  // Text is mapped line by line: nothing joins across a line break, so one emoji
  // does not make every other line of a long text slow.
  function normalizedMaps(rawText) {
    if (SIMPLE_TEXT.test(rawText)) {
      const same = identityMap(rawText.length);
      return { text: rawText, map: { normalizedToRaw: same, rawToNormalized: same } };
    }
    const normalizedToRaw = Array(rawText.length + 1).fill(null);
    const rawToNormalized = Array(rawText.length + 1).fill(null);
    let text = "";
    normalizedToRaw[0] = 0;
    rawToNormalized[0] = 0;

    if (graphemes) {
      let lineStart = 0;
      for (const [line] of rawText.matchAll(/[^\n]*\n|[^\n]+$/g)) {
        if (SIMPLE_TEXT.test(line)) {
          for (let index = 1; index <= line.length; index += 1) {
            normalizedToRaw[text.length + index] = lineStart + index;
            rawToNormalized[lineStart + index] = text.length + index;
          }
          text += line;
        } else {
          for (const part of graphemes.segment(line)) {
            const rawEnd = lineStart + part.index + part.segment.length;
            text += NORMALIZE(part.segment);
            normalizedToRaw[text.length] = rawEnd;
            rawToNormalized[rawEnd] = text.length;
          }
        }
        lineStart += line.length;
      }
    } else {
      // Older engines lack grapheme segmentation. Preserve only ASCII-safe
      // boundaries rather than guessing positions inside composed text.
      text = NORMALIZE(rawText);
      for (let index = 0; index <= rawText.length; index += 1) {
        if (index === 0 || index === rawText.length || (rawText.charCodeAt(index - 1) < 0x80 && rawText.charCodeAt(index) < 0x80)) {
          const normalized = NORMALIZE(rawText.slice(0, index));
          if (normalized.length <= text.length && text.slice(0, normalized.length) === normalized) {
            normalizedToRaw[normalized.length] = index;
            rawToNormalized[index] = normalized.length;
          }
        }
      }
    }

    // Segmented NFC must equal whole-string NFC. If a host exposes an unusual
    // normalization boundary, only unambiguous shared ends remain mappable.
    const whole = NORMALIZE(rawText);
    if (text !== whole) {
      text = whole;
      normalizedToRaw.fill(null);
      rawToNormalized.fill(null);
      normalizedToRaw[0] = 0;
      normalizedToRaw[text.length] = rawText.length;
      rawToNormalized[0] = 0;
      rawToNormalized[rawText.length] = text.length;
    }
    return { text, map: { normalizedToRaw, rawToNormalized } };
  }

  // Reading a rich editor walks all of it. The last reading is used again while
  // the browser reports no change inside the editor since then. A style sheet
  // can hide a part without such a change, so a check and a fix read `fresh`.
  function richRead(field, fresh) {
    if (typeof MutationObserver !== "function") return null;
    let entry = reads.get(field.element);
    if (!entry) {
      entry = { snapshot: null, observer: new MutationObserver(() => { entry.snapshot = null; }) };
      entry.observer.observe(field.element, { subtree: true, childList: true, characterData: true, attributes: true });
      reads.set(field.element, entry);
    }
    if (entry.observer.takeRecords().length || fresh) entry.snapshot = null;
    return entry;
  }

  // The page changed something around the field that can hide a part of it.
  function forgetRead(element) {
    const entry = reads.get(element);
    if (entry) entry.snapshot = null;
  }

  function release(element) {
    reads.get(element)?.observer.disconnect();
    reads.delete(element);
  }

  function snapshot(field, { fresh = false } = {}) {
    if (!field?.element?.isConnected || resolve(field.element)?.adapter !== field.adapter) return null;
    const rich = field.kind === "editable" ? richRead(field, fresh) : null;
    if (rich?.snapshot) return rich.snapshot;
    const read = field.adapter.read(field.element);
    const rawText = read?.rawText;
    if (typeof rawText !== "string") return null;
    const previous = versions.get(field.element);
    // A plain field is its value: the same value is the same snapshot.
    if (field.kind !== "editable" && previous?.rawText === rawText && previous.snapshot) return previous.snapshot;
    const version = previous ? previous.version + Number(previous.rawText !== rawText) : 1;
    const made = snapshotOf(field, rawText, read.segments, version);
    versions.set(field.element, { rawText, version, snapshot: rich ? null : made });
    if (rich) rich.snapshot = made;
    return made;
  }

  function snapshotOf(field, rawText, segments, version) {
    const normalized = normalizedMaps(rawText);
    return Object.freeze({
      element: field.element,
      kind: field.kind,
      rawText,
      text: normalized.text,
      version,
      map: Object.freeze({
        normalizedToRaw: Object.freeze(normalized.map.normalizedToRaw),
        rawToNormalized: Object.freeze(normalized.map.rawToNormalized),
      }),
      segments: Object.freeze((segments ?? []).map((segment) => Object.freeze({ ...segment }))),
    });
  }

  function currentSnapshot(field, expected) {
    const current = snapshot(field, { fresh: true });
    return current && current.rawText === expected.rawText && current.version === expected.version ? current : null;
  }

  function mappedRange(snapshotValue, range) {
    if (!Number.isInteger(range?.start) || !Number.isInteger(range?.end)
      || range.start < 0 || range.end < range.start || range.end > snapshotValue.text.length) return null;
    const start = snapshotValue.map.normalizedToRaw[range.start];
    const end = snapshotValue.map.normalizedToRaw[range.end];
    if (!Number.isInteger(start) || !Number.isInteger(end)
      || snapshotValue.map.rawToNormalized[start] !== range.start
      || snapshotValue.map.rawToNormalized[end] !== range.end) return null;
    if (typeof range.original === "string" && snapshotValue.text.slice(range.start, range.end) !== range.original) return null;
    return { start, end };
  }

  function settle() {
    return new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
  }

  function selectionOffset(field, snapshotValue) {
    if (!field || !snapshotValue || snapshotValue.element !== field.element) return null;
    let rawOffset = null;
    if (field.kind === "editable") {
      const selection = document.getSelection();
      if (!selection?.isCollapsed || !selection.anchorNode) return null;
      rawOffset = field.adapter.rawOffsetForPosition?.(snapshotValue, selection.anchorNode, selection.anchorOffset) ?? null;
    } else {
      const { selectionStart, selectionEnd } = field.element;
      if (selectionStart !== selectionEnd) return null;
      rawOffset = selectionStart;
    }
    const normalizedOffset = Number.isInteger(rawOffset) ? snapshotValue.map.rawToNormalized[rawOffset] : null;
    return Number.isInteger(normalizedOffset) ? normalizedOffset : null;
  }

  // The person's selection in the field's own offsets, or null when it is
  // somewhere else on the page.
  function rawSelection(field, snapshotValue) {
    if (field.kind !== "editable") {
      const { selectionStart: start, selectionEnd: end } = field.element;
      return Number.isInteger(start) && Number.isInteger(end) ? { start, end } : null;
    }
    const selection = document.getSelection();
    if (!selection?.anchorNode || !selection.focusNode || !field.element.contains(selection.anchorNode)) return null;
    const at = (node, offset) => field.adapter.rawOffsetForPosition?.(snapshotValue, node, offset) ?? null;
    const anchor = at(selection.anchorNode, selection.anchorOffset);
    const focus = at(selection.focusNode, selection.focusOffset);
    return Number.isInteger(anchor) && Number.isInteger(focus)
      ? { start: Math.min(anchor, focus), end: Math.max(anchor, focus) } : null;
  }

  // A replacement leaves the caret after the new words. Put it back where the
  // person was writing, moved by the change in length.
  function restoreSelection(field, saved, offsets, replacementLength, after) {
    const delta = replacementLength - (offsets.end - offsets.start);
    const moved = (at) => at <= offsets.start ? at : at >= offsets.end ? at + delta : offsets.start + replacementLength;
    const start = moved(saved.start);
    const end = moved(saved.end);
    if (field.kind !== "editable") {
      field.element.setSelectionRange(start, end);
      return;
    }
    const domRange = field.adapter.rangeFor(field.element, after, start, end);
    const selection = document.getSelection();
    if (!domRange || !selection) return;
    selection.removeAllRanges();
    selection.addRange(domRange);
  }

  // Puts the caret back after an undo, which editors finish by selecting the
  // word they brought back: the next typed letter would replace it.
  function selectionKeeper(field, before) {
    const saved = before ? rawSelection(field, before) : null;
    return (change) => {
      const now = snapshot(field, { fresh: true });
      if (!saved || !now) return;
      try {
        restoreSelection(field, saved, { start: change.start, end: change.oldEnd }, change.newEnd - change.start, now);
      } catch { /* The caret stays where the editor put it. */ }
    };
  }

  // Chrome sends no `beforeinput` for its editing commands. Slate changes its
  // own document only on that event, so a plain command would fix the page and
  // leave the old words in the text the site sends. Slate cancels the event
  // when it has done the edit; otherwise it expects the browser to do it.
  function editorTookOver(field, inputType, data = null, range = null) {
    if (field.kind !== "editable" || !field.element.matches("[data-slate-editor]")) return false;
    return !field.element.dispatchEvent(new InputEvent("beforeinput", {
      bubbles: true, cancelable: true, composed: true, inputType, data,
      targetRanges: range ? [new StaticRange({
        startContainer: range.startContainer, startOffset: range.startOffset,
        endContainer: range.endContainer, endOffset: range.endOffset,
      })] : [],
    }));
  }

  // One step of the editor's own undo. A Slate editor without a history of its
  // own must not get the browser's, which knows only the page.
  function undo(field) {
    if (field.kind === "editable" && field.element.matches("[data-slate-editor]")) return editorTookOver(field, "historyUndo");
    return document.execCommand("undo") === true;
  }

  async function apply(field, snapshotValue, range) {
    if (!field?.element?.isConnected || !snapshotValue || snapshotValue.element !== field.element
      || snapshotValue.kind !== field.kind || !currentSnapshot(field, snapshotValue)) {
      return { ok: false, reason: "stale" };
    }
    if (unsupportedEditorIn(field.element)) return { ok: false, reason: "unsupported" };
    const offsets = mappedRange(snapshotValue, range);
    if (!offsets) return { ok: false, reason: "boundary" };
    const replacement = NORMALIZE(String(range.replacement ?? ""));
    const expected = snapshotValue.text.slice(0, range.start) + replacement + snapshotValue.text.slice(range.end);
    if (expected === snapshotValue.text) return { ok: false, reason: "rejected" };
    const domRange = field.adapter.rangeFor(field.element, snapshotValue, offsets.start, offsets.end);
    if (!domRange) return { ok: false, reason: "boundary" };

    const saved = rawSelection(field, snapshotValue);
    // Only while the caret is still where the replacement left it: a person who
    // is already typing again keeps their own place. An editor may set the caret
    // once more when it draws the fix, so this is looked at until the text rests.
    const restore = () => {
      if (!saved) return;
      const now = snapshot(field, { fresh: true });
      if (now?.text !== expected) return;
      const caret = rawSelection(field, now);
      if (caret && (caret.start !== caret.end || caret.end !== offsets.start + replacement.length)) return;
      try { restoreSelection(field, saved, offsets, replacement.length, now); } catch { /* The caret stays after the fix. */ }
    };

    try {
      field.element.focus({ preventScroll: true });
      if (field.kind === "editable") {
        const selection = document.getSelection();
        if (!selection) return { ok: false, reason: "rejected" };
        selection.removeAllRanges();
        selection.addRange(domRange);
      } else {
        field.element.setSelectionRange(offsets.start, offsets.end);
      }
      const command = replacement ? "insertText" : "delete";
      const taken = editorTookOver(field, replacement ? "insertText" : "deleteByCut", replacement || null,
        field.kind === "editable" ? domRange : null);
      if (!taken && document.execCommand(command, false, replacement) !== true) return { ok: false, reason: "rejected" };
      restore();
    } catch {
      return { ok: false, reason: "rejected" };
    }

    // Give controlled editors time to render and reject a command, then require
    // the expected text to remain stable through a bounded confirmation window.
    let stableExpected = 0;
    let after = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await settle();
      after = snapshot(field, { fresh: true });
      if (!after) return { ok: false, reason: "rejected" };
      if (after.text === expected) {
        stableExpected += 1;
        restore();
      }
      else if (after.text === snapshotValue.text) stableExpected = 0;
      else return { ok: false, reason: "rejected" };
    }
    return after?.text === expected && stableExpected >= 2
      ? { ok: true, snapshot: after }
      : { ok: false, reason: "rejected" };
  }

  globalThis.glossFieldRegistry = Object.freeze({ register });
  globalThis.glossFields = Object.freeze({ apply, forgetRead, release, resolve, selectionKeeper, selectionOffset, snapshot, undo, unsupportedEditorIn });
})();
