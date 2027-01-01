// Wires each matching http(s) frame to the background and toolbar popup.
// Site-level settings follow the visible top-level tab; field text is read
// only for writing checks in that frame, and Highlight reads page text only
// after the learner switches it on.
(() => {
  if (globalThis.glossStarted) return;
  const ext = globalThis.GlossExtensionApi?.api;
  // A page can finish loading just after the extension was reloaded or updated.
  // This copy is cut off before it starts, and the new one has the page.
  if (!ext?.runtime?.id) return;
  globalThis.glossStarted = true;

  const ui = globalThis.glossUi;
  const highlight = globalThis.glossHighlight;
  // A missing writing controller disables checks instead of falling back to
  // a broader cloud request.
  const checks = globalThis.glossWritingChecks ?? {
    setEnabled() {}, setDictionary() {}, refreshLocalChecks() {}, resumeAutoCheck() {}, isEnabled: () => false, unsupportedEditorOnPage: () => null,
  };
  let pageChecks = { on: false, offHere: false, globalOff: false, isApp: false };
  let checksGeneration = 0;
  // One pending "ask again when the pause ends" timer; replaced on every refresh.
  let resumeTimer = null;
  // The longest delay setTimeout accepts; pauses are at most 24 hours.
  const MAX_TIMER_MS = 2_147_483_647;

  function cancelResume() {
    if (resumeTimer === null) return;
    clearTimeout(resumeTimer);
    resumeTimer = null;
  }

  // A reload or an update of the extension leaves this script in the page with
  // no way to reach gloss. It must draw nothing: a new copy takes over.
  const TAKEOVER = "gloss-extension-started";
  const orphaned = () => !ext.runtime?.id;

  function retire() {
    document.removeEventListener(TAKEOVER, onTakeover);
    cancelResume();
    checksGeneration += 1;
    checks.setEnabled(false);
    globalThis.glossEarlyTyping?.forget();
    highlight.stop();
    ui.hideToast?.();
    globalThis.glossBrowserOwnership?.stop?.();
  }

  // The page can send this event too; it stops only a copy that is cut off.
  function onTakeover() {
    if (orphaned()) retire();
  }

  document.dispatchEvent(new Event(TAKEOVER));
  // Whatever a cut-off copy could not take away itself.
  for (const left of document.querySelectorAll("gloss-ui, gloss-writing-panel")) left.remove();
  document.addEventListener(TAKEOVER, onTakeover);

  async function send(message) {
    try {
      return (await ext.runtime.sendMessage(message)) ?? { ok: false, error: "unavailable" };
    } catch {
      // The extension was reloaded or removed; this page's copy is orphaned.
      if (orphaned()) retire();
      return { ok: false, error: "unavailable" };
    }
  }

  const loadWords = (force) => send({ type: "words", force });

  const handlers = {
    open: (target) => void send({ type: "open", target }),
    saveMeaning: async (word, meaning) => (await send({ type: "save", text: word, meaning })).ok === true,
  };

  // When a pause is still running, ask again at its end, so an open tab
  // resumes without a reload. The background decides the answer each time,
  // so a site that is also off stays off. A reply computed just before the
  // end can arrive after it: that one asks again at once.
  function scheduleResume(pausedUntil) {
    cancelResume();
    if (!Number.isFinite(pausedUntil)) return;
    const delay = Math.min(Math.max(pausedUntil - Date.now(), 0), MAX_TIMER_MS);
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      void refreshChecks();
    }, delay);
  }

  // `restart` forgets everything first: another server, or the browser-wide
  // switch. A change in the list of sites only asks whether this page is in it.
  async function refreshChecks(restart = true) {
    const generation = ++checksGeneration;
    cancelResume();
    if (restart) {
      pageChecks = { ...pageChecks, on: false };
      checks.setEnabled(false, send, handlers);
    }
    const answer = await send({ type: "page", host: location.hostname, origin: location.origin });
    if (generation !== checksGeneration) return;
    pageChecks = answer.ok ? answer.checks : { ...pageChecks, on: false };
    if (!answer.ok) highlight.stop();
    // From here the writing checks see the keys themselves. With checks off on
    // this page, what was typed before is forgotten.
    if (pageChecks.on) globalThis.glossEarlyTyping?.stop();
    else globalThis.glossEarlyTyping?.forget();
    checks.setEnabled(pageChecks.on, send, handlers);
    scheduleResume(answer.ok ? answer.checks?.pausedUntil : null);
  }

  ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id !== ext.runtime.id || !message || typeof message.type !== "string") return false;
    if (message.type === "toast") {
      ui.showToast(message.toast ?? {}, handlers);
      if (message.toast?.tone === "success") void highlight.refresh(loadWords);
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "resume-check") {
      checks.resumeAutoCheck?.();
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
        refused: checks.refusedFieldOnPage?.() ?? null,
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

  // Whether this very site was just turned off: then checks stop at once and do
  // not wait for the answer.
  function turnedOffHere({ checksOffSites: off, checksPausedSites: paused }) {
    const own = location.hostname.replace(/^www\./, "");
    return [...(Array.isArray(off?.newValue) ? off.newValue : []), ...Object.entries(paused?.newValue ?? {}).filter(([, until]) => until > Date.now()).map(([host]) => host)]
      .some((host) => host.replace(/^www\./, "") === own);
  }

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "appearance")) globalThis.glossUi?.setTheme?.(changes.appearance?.newValue);
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "dictionaryWords")) {
      dictionaryChanged = true;
      checks.setDictionary?.(changes.dictionaryWords?.newValue);
      checks.refreshLocalChecks();
    }
    const changed = (...keys) => keys.some((key) => Object.hasOwn(changes ?? {}, key));
    if (!changed("appOrigin", "checksEnabled", "checksOffSites", "checksPausedSites")) return;
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "appOrigin")) highlight.stop();
    void refreshChecks(changed("appOrigin", "checksEnabled") || !pageChecks.on || turnedOffHere(changes));
  });

  // AI answers do not know the learner's dictionary, so the page takes its words
  // out of them itself.
  let dictionaryChanged = false;
  Promise.resolve(ext.storage.local?.get?.({ dictionaryWords: [], appearance: "system" })).then((stored) => {
    globalThis.glossUi?.setTheme?.(stored?.appearance);
    if (!dictionaryChanged) checks.setDictionary?.(stored?.dictionaryWords);
  }).catch(() => undefined);

  // The ownership marker follows the browser-wide switch only. It stays set
  // while this site is off or paused, so the Mac app does not enter fields the
  // extension's browser owns.
  void globalThis.glossBrowserOwnership?.start?.();
  void refreshChecks();
})();
