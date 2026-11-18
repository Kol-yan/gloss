// Word matching for "Highlight my words". Pure functions only, published as
// globalThis.glossWords for the content scripts loaded after this one; the
// tests load this file on its own.
(() => {
  // A word is a run of letters, marks, digits or underscores, joined across
  // inner apostrophes, so "don't" is one word and "don" never matches inside it.
  const TOKEN = /[\p{L}\p{M}\p{N}_]+(?:['’ʼ][\p{L}\p{M}\p{N}_]+)*/gu;
  const APOSTROPHES = /['’ʼ]/gu;
  const MAX_WORDS = 5000;
  const MAX_WORD_LENGTH = 80;
  const MAX_TOKENS = 12;
  const MAX_CAPTURE_SENTENCE_LENGTH = 200;

  // Text inside these elements is not prose a learner reads: scripts, styles,
  // form controls, code and embedded documents.
  const SKIPPED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT", "OPTION",
    "IFRAME", "OBJECT", "EMBED", "CANVAS", "SVG", "MATH", "CODE", "PRE", "KBD", "SAMP", "VAR",
  ]);

  function isSkippedTag(tagName) {
    return typeof tagName === "string" && SKIPPED_TAGS.has(tagName.toUpperCase());
  }

  function normalizeToken(token) {
    return token.replace(APOSTROPHES, "'").toLowerCase();
  }

  // What separates two words, compared loosely: any run of whitespace is one space.
  function normalizeGap(gap) {
    return gap.replace(APOSTROPHES, "'").replace(/\s+/gu, " ");
  }

  function tokensOf(text) {
    return Array.from(text.matchAll(TOKEN), (m) => ({ start: m.index, end: m.index + m[0].length, value: m[0] }));
  }

  // Builds an index from the first word of each entry to the entries that
  // start with it, longest first, so "get the ball rolling" wins over "get".
  function buildWordMatcher(words) {
    const index = new Map();
    const seen = new Set();
    let size = 0;
    for (const word of Array.isArray(words) ? words : []) {
      if (!word || typeof word.text !== "string") continue;
      const text = word.text.normalize("NFC").replace(/\s+/gu, " ").trim();
      const key = normalizeGap(text).toLowerCase();
      if (!key || key.length > MAX_WORD_LENGTH || seen.has(key)) continue;
      const tokens = tokensOf(key);
      if (tokens.length === 0 || tokens.length > MAX_TOKENS || !/\p{L}/u.test(key)) continue;
      seen.add(key);
      const entry = {
        tokens: tokens.map((t) => normalizeToken(t.value)),
        gaps: tokens.slice(1).map((t, i) => normalizeGap(key.slice(tokens[i].end, t.start))),
        word: { text, meaning: typeof word.meaning === "string" ? word.meaning.trim() : "" },
      };
      const list = index.get(entry.tokens[0]) ?? [];
      list.push(entry);
      index.set(entry.tokens[0], list);
      if (++size >= MAX_WORDS) break;
    }
    if (size === 0) return null;
    for (const list of index.values()) list.sort((a, b) => b.tokens.length - a.tokens.length);
    return { index, size };
  }

  // Whole-word, case-insensitive matches of the learner's words in one piece
  // of text, as UTF-16 ranges into that text. Matches never overlap.
  function findWordMatches(matcher, text, limit = 500) {
    if (!matcher || typeof text !== "string" || !text) return [];
    const tokens = tokensOf(text);
    const matches = [];
    for (let i = 0; i < tokens.length && matches.length < limit; i += 1) {
      const candidates = matcher.index.get(normalizeToken(tokens[i].value));
      if (!candidates) continue;
      for (const entry of candidates) {
        const last = i + entry.tokens.length - 1;
        if (last >= tokens.length) continue;
        let same = true;
        for (let j = 1; same && j < entry.tokens.length; j += 1) {
          same = normalizeToken(tokens[i + j].value) === entry.tokens[j]
            && normalizeGap(text.slice(tokens[i + j - 1].end, tokens[i + j].start)) === entry.gaps[j - 1];
        }
        if (!same) continue;
        matches.push({ start: tokens[i].start, end: tokens[last].end, word: entry.word });
        i = last;
        break;
      }
    }
    return matches;
  }

  function normalizeCaptureText(text) {
    return typeof text === "string" ? text.normalize("NFC").replace(/\s+/gu, " ") : "";
  }

  function sentenceAroundSelection(text, start, end) {
    if (typeof text !== "string" || !Number.isInteger(start) || !Number.isInteger(end)
      || start < 0 || end <= start || end > text.length || typeof Intl.Segmenter !== "function") return null;
    try {
      for (const segment of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
        const segmentEnd = segment.index + segment.segment.length;
        if (start < segment.index || end > segmentEnd) continue;
        const sentence = segment.segment.trim();
        return sentence && sentence.length <= MAX_CAPTURE_SENTENCE_LENGTH ? sentence : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  const SENTENCE_BLOCK_TAGS = new Set([
    "P", "LI", "BLOCKQUOTE", "DD", "DT", "H1", "H2", "H3", "H4", "H5", "H6", "DIV", "SECTION", "ARTICLE",
  ]);

  function sentenceBlock(node) {
    let element = node?.nodeType === 1 ? node : node?.parentElement;
    while (element && element !== document.body && element !== document.documentElement) {
      if (SENTENCE_BLOCK_TAGS.has(element.tagName)) return element;
      element = element.parentElement;
    }
    return null;
  }

  function editableHost(node) {
    let element = node?.nodeType === 1 ? node : node?.parentElement;
    while (element) {
      if (element.hasAttribute?.("contenteditable")) return element.isContentEditable ? element : false;
      element = element.parentElement;
    }
    return null;
  }

  function hiddenElement(element) {
    if (element.hidden || element.getAttribute("aria-hidden") === "true") return true;
    try {
      const style = globalThis.getComputedStyle?.(element);
      return style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse";
    } catch {
      return true;
    }
  }

  function selectionTextAndOffsets(block, range) {
    if (hiddenElement(block)) return null;
    let text = "";
    let start = null;
    let end = null;

    function visit(node) {
      if (node.nodeType === 3) {
        if (node === range.startContainer) start = text.length + range.startOffset;
        if (node === range.endContainer) end = text.length + range.endOffset;
        text += node.nodeValue ?? "";
        return;
      }
      if (node.nodeType !== 1) return;

      const element = node;
      if (element !== block && hiddenElement(element)) return;
      if (element.tagName === "BR") {
        text += "\n";
        return;
      }

      for (let index = 0; index <= element.childNodes.length; index += 1) {
        if (element === range.startContainer && index === range.startOffset) start = text.length;
        if (element === range.endContainer && index === range.endOffset) end = text.length;
        if (index < element.childNodes.length) visit(element.childNodes[index]);
      }
    }

    visit(block);
    if (start === null || end === null || end <= start) return null;
    return { text, start, end };
  }

  function sentenceForSelection(expectedText) {
    try {
      const expected = normalizeCaptureText(expectedText);
      if (!expected.trim()) return null;

      const active = document.activeElement;
      if (active?.tagName === "INPUT" || active?.tagName === "TEXTAREA") {
        if (active.tagName === "INPUT" && !["text", "search", "email", "url", "tel"].includes(active.type)) return null;
        const start = active.selectionStart;
        const end = active.selectionEnd;
        if (typeof start !== "number" || typeof end !== "number"
          || normalizeCaptureText(active.value.slice(start, end)) !== expected) return null;
        return sentenceAroundSelection(active.value, start, end);
      }

      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
      const range = selection.getRangeAt(0);
      if (normalizeCaptureText(selection.toString()) !== expected) return null;
      const startBlock = sentenceBlock(range.startContainer);
      const endBlock = sentenceBlock(range.endContainer);
      if (!startBlock || startBlock !== endBlock) return null;
      const startHost = editableHost(range.startContainer);
      const endHost = editableHost(range.endContainer);
      if (startHost === false || endHost === false || startHost !== endHost) return null;

      const selectedText = selectionTextAndOffsets(startBlock, range);
      if (!selectedText || normalizeCaptureText(selectedText.text.slice(selectedText.start, selectedText.end)) !== expected) return null;
      const text = normalizeCaptureText(selectedText.text);
      const start = normalizeCaptureText(selectedText.text.slice(0, selectedText.start)).length;
      const end = normalizeCaptureText(selectedText.text.slice(0, selectedText.end)).length;
      if (text.slice(start, end) !== expected) return null;
      return sentenceAroundSelection(text, start, end);
    } catch {
      return null;
    }
  }

  const extension = globalThis.browser ?? globalThis.chrome;
  extension?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
    if (sender?.id !== extension.runtime.id || message?.type !== "capture-sentence") return false;
    sendResponse({ sentence: sentenceForSelection(message.selectionText) });
    return false;
  });

  globalThis.glossWords = Object.freeze({
    buildWordMatcher,
    findWordMatches,
    isSkippedTag,
    sentenceAroundSelection,
    sentenceForSelection,
  });
})();
