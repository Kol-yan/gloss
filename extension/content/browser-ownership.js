// Marks editable fields with a metadata-only ownership class. The Mac app reads the
// class through accessibility (Chromium exposes class names as
// AXDOMClassList) and stays out of fields the extension owns. The marker
// carries no text and no identifiers, and this script never reads field text.
(() => {
  const MARKER_CLASS = "gloss-extension-owned";
  const CANDIDATE_SELECTOR = "input, textarea, [contenteditable]";
  const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "number"]);
  const ATTRIBUTE_FILTER = ["class", "type", "contenteditable", "readonly", "disabled"];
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

  // Ownership also covers fields the extension refuses to read, so the Mac
  // does not take over a payment field, an opted-out field or a separate editor.
  function editable(element) {
    if (!element?.isConnected || globalThis.glossUi?.isOwnNode(element)) return null;
    if (element.tagName === "INPUT") {
      const type = element.type ?? (element.getAttribute("type") || "text").toLowerCase();
      if (!TEXT_INPUT_TYPES.has(type)) return null;
    }
    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
      return element.disabled || element.readOnly ? null : element;
    }
    if (!element.isContentEditable) return null;
    while (element.parentElement?.isContentEditable && element !== document.body) element = element.parentElement;
    return element;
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

  function reconcile(element) {
    const field = editable(element);
    if (field !== element && marked.delete(element)) unmark(element);
    if (!field) return;
    mark(field);
    marked.add(field);
    observeFieldRoot(field);
  }

  function reconcileSubtree(root) {
    if (!(root instanceof Element)) return;
    reconcile(root);
    for (const candidate of root.querySelectorAll(CANDIDATE_SELECTOR)) reconcile(candidate);
  }

  function active() {
    if (!enabled) return false;
    if (!orphaned()) return true;
    stop();
    return false;
  }

  function sync() {
    if (!active()) return;
    for (const element of [...marked]) reconcile(element);
    for (const candidate of document.querySelectorAll(CANDIDATE_SELECTOR)) reconcile(candidate);
  }

  function onMutations(records) {
    if (!active()) return;
    for (const record of records) {
      if (record.type === "childList") {
        for (const node of record.removedNodes) reconcileSubtree(node);
        for (const node of record.addedNodes) reconcileSubtree(node);
      } else if (record.attributeName === "contenteditable") {
        reconcileSubtree(record.target);
      } else if (record.attributeName !== "class" || marked.has(record.target)) {
        // Class churn elsewhere on the page cannot affect ownership. On a
        // marked field the page may replace the class list, so restore it.
        reconcile(record.target);
      }
    }
  }

  function onFocusIn(event) {
    if (!active()) return;
    // composedPath lets a field inside an open shadow root reach this listener.
    const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
    const target = path.find((node) => node instanceof Element) ?? event?.target;
    reconcile(target);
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
