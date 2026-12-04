// Wires each matching http(s) frame to the background and toolbar popup.
// Site-level settings follow the visible top-level tab; field text is read
// only for writing checks in that frame, and Highlight reads page text only
// after the learner switches it on.
(() => {
  if (globalThis.glossStarted) return;
  globalThis.glossStarted = true;

  const ext = globalThis.GlossExtensionApi?.api;
  const ui = globalThis.glossUi;
  const highlight = globalThis.glossHighlight;
  // A missing writing controller disables checks instead of falling back to
  // a broader cloud request.
  const checks = globalThis.glossWritingChecks ?? {
    setEnabled() {}, refreshLocalChecks() {}, isEnabled: () => false, unsupportedEditorOnPage: () => null,
  };
  let pageChecks = { on: false, offHere: false, globalOff: false, isApp: false };
  let checksGeneration = 0;

  async function send(message) {
    try {
      return (await ext.runtime.sendMessage(message)) ?? { ok: false, error: "unavailable" };
    } catch {
      // The extension was reloaded or removed; this page's copy is orphaned.
      if (!ext.runtime?.id) {
        checks.setEnabled(false);
        highlight.stop();
        globalThis.glossBrowserOwnership?.stop?.();
      }
      return { ok: false, error: "unavailable" };
    }
  }

  const loadWords = (force) => send({ type: "words", force });

  const handlers = {
    open: (target) => void send({ type: "open", target }),
    saveMeaning: async (word, meaning) => (await send({ type: "save", text: word, meaning })).ok === true,
  };

  async function refreshChecks() {
    const generation = ++checksGeneration;
    pageChecks = { ...pageChecks, on: false };
    checks.setEnabled(false, send, handlers);
    const answer = await send({ type: "page", host: location.hostname, origin: location.origin });
    if (generation !== checksGeneration) return;
    pageChecks = answer.ok ? answer.checks : { ...pageChecks, on: false };
    if (!answer.ok) highlight.stop();
    checks.setEnabled(pageChecks.on, send, handlers);
  }

  ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id !== ext.runtime.id || !message || typeof message.type !== "string") return false;
    if (message.type === "toast") {
      ui.showToast(message.toast ?? {}, handlers);
      if (message.toast?.tone === "success") void highlight.refresh(loadWords);
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "page-state") {
      sendResponse({
        ok: true,
        host: location.hostname,
        highlight: highlight.state(),
        checks: pageChecks,
        editor: checks.unsupportedEditorOnPage(),
      });
      return false;
    }
    if (message.type === "highlight") {
      if (message.on !== true) {
        highlight.stop();
        sendResponse({ ok: true, highlight: highlight.state() });
        return false;
      }
      highlight.start(loadWords).then(
        (state) => sendResponse({ ok: true, highlight: state }),
        () => sendResponse({ ok: false }),
      );
      return true;
    }
    return false;
  });

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "dictionaryWords")) {
      checks.refreshLocalChecks();
    }
    if (!["appOrigin", "checksEnabled", "checksOffSites", "checksPausedSites"].some((key) => Object.hasOwn(changes ?? {}, key))) return;
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "appOrigin")) highlight.stop();
    void refreshChecks();
  });

  // The ownership marker follows the browser-wide switch only. It stays set
  // while this site is off or paused, so the Mac app does not enter fields the
  // extension's browser owns.
  void globalThis.glossBrowserOwnership?.start?.();
  void refreshChecks();
})();
