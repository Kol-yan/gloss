// Marks eligible fields with a metadata-only class. The Mac app reads the
// class through accessibility (Chromium exposes class names as
// AXDOMClassList) and stays out of fields the extension owns. The marker
// carries no text and no identifiers, and this script never reads field text.
(() => {
  const MARKER_CLASS = "gloss-extension-owned";
  const CANDIDATE_SELECTOR = "input, textarea, [contenteditable]";
  const ATTRIBUTE_FILTER = [
    "class", "type", "contenteditable", "readonly", "disabled", "hidden", "spellcheck",
    "autocomplete", "data-gloss", "data-gramm", "data-enable-grammarly",
    "name", "id", "aria-label", "aria-labelledby", "for", "placeholder",
  ];
  const OBSERVER_OPTIONS = Object.freeze({
    attributes: true, childList: true, subtree: true, attributeFilter: ATTRIBUTE_FILTER,
  });
  const ext = globalThis.GlossExtensionApi?.api;
  const marked = new Set();
  const observedRoots = new Set();
  let enabled = false;
  let started = false;
  let observer = null;
  let storageListener = null;
  let focusListener = null;
  let readVersion = 0;

  function orphaned() {
    return !ext?.runtime?.id;
  }

  function mark(element) {
    if (!element?.classList || element.classList.contains(MARKER_CLASS)) return false;
    if (orphaned()) return false;
    element.classList.add(MARKER_CLASS);
    return true;
  }

  function unmark(element) {
    if (!element?.classList) return;
    element.classList.remove(MARKER_CLASS);
  }

  // Share the field registry's exact eligibility: the same privacy rules,
  // opt-outs, read-only/disabled handling, and contenteditable roots.
  function eligible(element) {
    if (!element || element.isConnected !== true) return null;
    try {
      return globalThis.glossFields?.resolve?.(element)?.element ?? null;
    } catch {
      return null;
    }
  }

  function clearMarkers() {
    for (const element of marked) unmark(element);
    marked.clear();
  }

  function observeTarget(target) {
    if (!observer || !target || observedRoots.has(target)) return;
    try {
      observer.observe(target, OBSERVER_OPTIONS);
      observedRoots.add(target);
    } catch {
      // A detached or unusual root must not break ownership on the page.
    }
  }

  function observeFieldRoot(element) {
    let root = null;
    try {
      root = element?.getRootNode?.() ?? null;
    } catch {
      root = null;
    }
    if (root?.nodeType === 11) observeTarget(root);
  }

  function sync() {
    if (!enabled) return;
    if (orphaned()) {
      clearMarkers();
      stop();
      return;
    }
    let candidates = [];
    try {
      candidates = [...document.querySelectorAll(CANDIDATE_SELECTOR)];
    } catch {
      candidates = [];
    }
    // A page-authored class change can erase the marker or change eligibility
    // (for example an ancestor becoming .monaco-editor). Reconcile both with
    // idempotent add/remove; our own write queues one more pass that writes
    // nothing, so it cannot loop.
    for (const element of [...marked]) {
      if (eligible(element) === element) {
        mark(element);
        observeFieldRoot(element);
      } else {
        unmark(element);
        marked.delete(element);
      }
    }
    for (const candidate of candidates) {
      const field = eligible(candidate);
      if (!field) continue;
      mark(field);
      marked.add(field);
      observeFieldRoot(field);
    }
  }

  function onMutations() {
    sync();
  }

  function onFocusIn(event) {
    if (!enabled) return;
    if (orphaned()) {
      clearMarkers();
      stop();
      return;
    }
    // composedPath lets a field inside an open shadow root reach this listener.
    const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
    const target = path.find((node) => node instanceof Element) ?? event?.target;
    const field = eligible(target);
    if (!field) return;
    // The document observer cannot see inside a shadow root. Once focus finds
    // one, watch its root so page class/eligibility changes reach sync too.
    observeFieldRoot(field);
    mark(field);
    marked.add(field);
  }

  function attach() {
    if (typeof MutationObserver === "function" && !observer) {
      observer = new MutationObserver(onMutations);
      observeTarget(document.documentElement);
    }
    if (!focusListener) {
      focusListener = onFocusIn;
      document.addEventListener("focusin", focusListener, true);
    }
  }

  function detach() {
    observer?.disconnect();
    observer = null;
    observedRoots.clear();
    if (focusListener) {
      document.removeEventListener("focusin", focusListener, true);
      focusListener = null;
    }
  }

  function applyEnabled(value) {
    enabled = value === true;
    if (!enabled) {
      clearMarkers();
      detach();
      return;
    }
    if (orphaned()) {
      enabled = false;
      clearMarkers();
      detach();
      return;
    }
    attach();
    sync();
  }

  async function start() {
    if (started) return;
    started = true;
    const version = ++readVersion;
    if (!storageListener) {
      storageListener = (changes, area) => {
        if (area !== "local" || !Object.hasOwn(changes ?? {}, "checksEnabled")) return;
        // A real change always wins over an older initial read still in flight.
        readVersion += 1;
        applyEnabled(changes.checksEnabled?.newValue !== false);
      };
      ext?.storage?.onChanged?.addListener?.(storageListener);
    }
    let stored = null;
    try {
      stored = await ext?.storage?.local?.get?.({ checksEnabled: true });
    } catch {
      stored = null;
    }
    if (!started || version !== readVersion) return;
    applyEnabled(stored?.checksEnabled !== false);
  }

  function stop() {
    started = false;
    enabled = false;
    readVersion += 1;
    clearMarkers();
    detach();
    if (storageListener) {
      ext?.storage?.onChanged?.removeListener?.(storageListener);
      storageListener = null;
    }
  }

  globalThis.glossBrowserOwnership = Object.freeze({ MARKER_CLASS, start, stop, sync });
})();
