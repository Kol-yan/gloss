// Adapter for ordinary text inputs and textareas. Selection and insertion are
// performed on the real field so the browser retains its native undo history.
(() => {
  globalThis.glossFieldRegistry.register({
    kind: "input",
    matches: (element) => element instanceof HTMLInputElement,
    read: (element) => ({ rawText: element.value, segments: [] }),
    rangeFor: (_element, _snapshot, start, end) => ({ start, end }),
  });

  globalThis.glossFieldRegistry.register({
    kind: "textarea",
    matches: (element) => element instanceof HTMLTextAreaElement,
    read: (element) => ({ rawText: element.value, segments: [] }),
    rangeFor: (_element, _snapshot, start, end) => ({ start, end }),
  });
})();
