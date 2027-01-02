import { byId } from "./bridge";
import { PILL, formatDuration, pillActionKind, pillCopiedStatus, pillRect, pillSize, pillStatus, reduceIslandState, todayWordsLine, UNEDITED_NOTE, withHoverRoom, type IslandState, type PillActionKind, type PillSize, type StatusLineModel } from "./island-state";

interface TauriWindowEvent<T> {
  payload: T;
}

interface TauriWebviewWindow {
  listen<T>(event: string, handler: (event: TauriWindowEvent<T>) => void): Promise<() => void>;
}

interface TauriIslandApi {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  };
  event?: {
    emit(event: string, payload?: unknown): Promise<void>;
  };
  webviewWindow: {
    getCurrentWebviewWindow(): TauriWebviewWindow;
  };
}

declare global {
  interface Window {
    __TAURI__?: TauriIslandApi;
  }
}

const island = byId<HTMLElement>("island");
const status = byId<HTMLParagraphElement>("island-status");
const ownUses = byId<HTMLDivElement>("island-own-uses");
const recordingMeta = byId<HTMLDivElement>("island-recording-meta");
const transcript = byId<HTMLParagraphElement>("island-transcript");
const today = byId<HTMLSpanElement>("island-today");
const measure = byId<HTMLParagraphElement>("island-measure");
const elapsed = byId<HTMLSpanElement>("island-elapsed");
const limit = byId<HTMLSpanElement>("island-limit");
const wave = byId<HTMLDivElement>("island-wave");
const bars = Array.from(document.querySelectorAll<HTMLElement>(".wave-bar"));
const actions = byId<HTMLElement>("island-actions");
const stop = byId<HTMLButtonElement>("island-stop");
const cancel = byId<HTMLButtonElement>("island-cancel");
const statusAction = byId<HTMLButtonElement>("island-status-action");
const statusWhy = byId<HTMLButtonElement>("island-status-why");

// The native window stays non-activating. If keyboard focus is already in
// this webview, give the pill a named entry point and expose its actions.
island.tabIndex = 0;
island.setAttribute("role", "group");
island.setAttribute("aria-label", "Dictation controls");
status.setAttribute("role", "status");
status.setAttribute("aria-live", "polite");
status.setAttribute("aria-atomic", "true");

let current: IslandState | null = null;
let receivedEvent = false;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let statusPage: "providers" | "models" | null = null;
let statusActionKind: PillActionKind = null;
let pointerInsideIsland = false;
let liveTextRecordingId = -1;
// The size already shown in this take; the pill never shrinks while the
// person speaks. Reset with every new recording.
let sizeRecordingId = -1;
let sizeFloor: PillSize | null = null;
let reportedBounds = "";
let measuredText = "";
let measured = { width: 0, lines: 0 };

function tauri(): TauriIslandApi {
  const api = window.__TAURI__;
  if (!api) throw new Error("This page only works inside the gloss desktop app.");
  return api;
}

function setText(node: Element, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

function setAttribute(node: Element, name: string, value: string) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function clearHiddenText() {
  if (transcript.hidden) setText(transcript, "");
  if (today.hidden) setText(today, "");
  // The same message in the next take is then a new one for a screen reader.
  if (status.hidden) setText(status, "");
}

function setOwnUses(state: IslandState) {
  const lines = state.phase === "inserted"
    ? (state.countedWords ?? []).slice(0, 2).flatMap(({ word, useCount }) => {
      const safeWord = word.replace(/\s+/gu, " ").trim();
      if (!safeWord || !Number.isFinite(useCount)) return [];
      return [`✓ ${safeWord} · your own use, ${Math.max(1, Math.min(2, Math.floor(useCount)))} of 2`];
    })
    : [];
  // One quiet line, first, when the edit was refused or came too late.
  const unedited = state.phase === "inserted" && state.unedited === true;
  // The row has room for two lines.
  if (unedited) lines.splice(0, lines.length, UNEDITED_NOTE, ...lines.slice(0, 1));
  ownUses.toggleAttribute("data-unedited", unedited);
  setText(ownUses, lines.join("\n"));
  ownUses.hidden = lines.length === 0;
}

/** Draws one status line in the pill: dot colour, text, one action, "?". */
function showStatus(line: StatusLineModel, page: "providers" | "models" | null) {
  setText(status, line.text);
  status.dataset.severity = line.severity;
  status.hidden = false;
  statusPage = page;
  statusActionKind = pillActionKind(line.action?.id, page);
  statusAction.hidden = line.action === null;
  setText(statusAction, line.action?.label ?? "");
  statusWhy.hidden = line.reason === "";
  setText(statusWhy, line.reason === "" ? "" : "?");
  setAttribute(statusWhy, "title", line.reason);
  setAttribute(statusWhy, "aria-label", `Why: ${line.reason}`);
}

function actionsShown(): boolean {
  const hasAction = !stop.hidden || !cancel.hidden;
  const active = document.activeElement;
  const keyboardFocused = active instanceof HTMLElement && active.matches(":focus-visible") && island.contains(active);
  return (pointerInsideIsland || keyboardFocused) && hasAction;
}

function updateActions() {
  const visible = actionsShown();
  actions.setAttribute("aria-hidden", String(!visible));
  if (visible) actions.removeAttribute("inert");
  else actions.setAttribute("inert", "");
}

/**
 * One-line width (capped at the text column) and line count of the words.
 * The level meter re-renders about fifty times a second, so the last
 * measurement is kept until the words change.
 */
function measureWords(text: string): { width: number; lines: number } {
  if (text.trim().length === 0) return { width: 0, lines: 0 };
  if (text === measuredText) return measured;
  setText(measure, text);
  const box = measure.getBoundingClientRect();
  measuredText = text;
  measured = { width: box.width, lines: Math.max(1, Math.round(box.height / PILL.lineHeight)) };
  return measured;
}

function timerWidth(): number {
  return Math.max(PILL.timer, elapsed.scrollWidth);
}

/** Natural width of the bottom row: icon, then a note or the recording meta. */
function rowWidth(): number {
  if (!ownUses.hidden) return PILL.rowLead + ownUses.scrollWidth + PILL.noteSlack + PILL.rowTrail;
  if (!status.hidden) {
    const action = statusAction.hidden ? 0 : statusAction.scrollWidth + PILL.rowGap;
    const why = statusWhy.hidden ? 0 : statusWhy.scrollWidth + PILL.rowGap;
    // A recoverable error keeps Cancel in the row itself, so its measured
    // width is part of the row from the start and nothing is covered.
    const flow = actions.classList.contains("in-flow") ? actions.scrollWidth + PILL.rowGap : 0;
    return PILL.rowLead + PILL.statusDot + status.scrollWidth + action + why + flow + PILL.noteSlack + PILL.rowTrail;
  }
  if (recordingMeta.hidden) return PILL.minWidth;
  let width = PILL.rowLead + timerWidth() + PILL.rowGap + PILL.meter + PILL.rowTrail;
  if (!limit.hidden) width += limit.scrollWidth + PILL.rowGap;
  if (!today.hidden) width += today.scrollWidth + PILL.noteSlack + PILL.rowGap;
  return width;
}

/** Row width with the hover buttons over its right end, or 0 without them. */
function hoverWidth(): number {
  // In-flow actions are already measured into the row; widening for them
  // again on hover would only push the row against the pill's edge.
  if (actions.classList.contains("in-flow")) return 0;
  if (!actionsShown()) return 0;
  // The timer, or the start of a note, stays readable left of the buttons;
  // the buttons' own left padding is the gap.
  const kept = recordingMeta.hidden ? 60 : timerWidth();
  return PILL.rowLead + kept + actions.scrollWidth + PILL.rowTrail;
}

/** Tells the app where the visible pill is, so clicks elsewhere pass through. */
function reportBounds(size: PillSize) {
  const rect = pillRect(size, window.innerWidth || PILL.windowWidth, window.innerHeight || PILL.windowHeight);
  const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
  if (key === reportedBounds) return;
  reportedBounds = key;
  void tauri().event?.emit("dictation-pill-bounds", rect).catch(() => undefined);
}

/**
 * Sizes the pill for what it shows now. The native window never moves or
 * resizes during a take: the pill grows inside it from the bottom centre
 * with a short CSS transition, and snaps without one when a new take starts.
 */
function layout(state: IslandState) {
  const fresh = state.recordingId !== sizeRecordingId;
  if (fresh) {
    sizeRecordingId = state.recordingId;
    sizeFloor = null;
    // The app forgets the pill when its window hides; report it again.
    reportedBounds = "";
  }
  const growing = state.phase === "starting" || state.phase === "recording" || state.phase === "processing";
  const words = transcript.hidden ? { width: 0, lines: 0 } : measureWords(transcript.textContent ?? "");
  const base = pillSize({ textWidth: words.width, textLines: words.lines, rowWidth: rowWidth() }, growing ? sizeFloor : null);
  if (growing) sizeFloor = base;
  const size = withHoverRoom(base, hoverWidth());
  if (fresh) island.classList.add("no-motion");
  island.style.width = `${size.width}px`;
  island.style.height = `${size.height}px`;
  transcript.style.width = `${Math.max(0, size.width - PILL.frame)}px`;
  island.dataset.lines = String(size.lines);
  island.dataset.scrolled = String(size.scrolled);
  if (fresh) {
    void island.offsetWidth;
    island.classList.remove("no-motion");
    transcript.scrollTop = 0;
  }
  // Past four lines the oldest scroll out at the top; the newest stay in view.
  if (!transcript.hidden && size.scrolled) transcript.scrollTop = transcript.scrollHeight;
  reportBounds(size);
}

function setPointerInside(inside: boolean) {
  if (pointerInsideIsland === inside) return;
  pointerInsideIsland = inside;
  updateActions();
  if (current) layout(current);
}

function dismissNow(state: IslandState) {
  clearTimeout(dismissTimer);
  island.style.visibility = "hidden";
  void tauri().core.invoke("dismiss_dictation_island", { recordingId: state.recordingId });
}

function scheduleDismiss(state: IslandState, delay: number) {
  clearTimeout(dismissTimer);
  dismissTimer = setTimeout(() => {
    void tauri().core.invoke("dismiss_dictation_island", { recordingId: state.recordingId });
  }, delay);
}

function render(state: IslandState) {
  island.style.visibility = "";
  document.body.dataset.phase = state.phase;
  // The mark in the markup is the gloss round mark in every phase. The pill
  // never draws the receiving app's icon: the backend still sends one, and
  // showing it made a failed take look like another app's message.

  let delay: number | undefined;
  statusPage = null;
  statusActionKind = null;
  statusAction.hidden = true;
  statusWhy.hidden = true;
  actions.classList.remove("in-flow");
  delete status.dataset.severity;
  // The microphone is already open while the stream connects, so the pill
  // looks the same from the key press on. After the key is released the row
  // stays as it is until the words land; no status text in between.
  const live = state.phase === "starting" || state.phase === "recording";
  const quiet = live || state.phase === "processing";
  stop.hidden = !live;
  cancel.hidden = !quiet;
  recordingMeta.hidden = !quiet;
  wave.hidden = !quiet;
  status.hidden = quiet;
  ownUses.hidden = true;
  today.hidden = true;
  transcript.hidden = true;
  transcript.classList.remove("interim");

  switch (state.phase) {
    case "starting":
    case "recording": {
      // Live words appear while speaking. With a live model everything on
      // screen is still being recognized, hence the lighter interim style;
      // an after-stop model shows no text until it finishes.
      if (state.text.trim().length > 0) {
        liveTextRecordingId = state.recordingId;
        setText(transcript, state.text);
        transcript.hidden = false;
        if (state.mode === "stream") transcript.classList.add("interim");
      } else {
        // Blank so far: the words of the day not used yet, as one muted
        // note inside the row, so the pill stays one row high. It goes away
        // with the first live text and never returns in this take.
        const hint = state.recordingId === liveTextRecordingId ? null : todayWordsLine(state.todayWords);
        if (hint !== null) {
          setText(today, hint);
          today.hidden = false;
        }
      }
      setText(elapsed, formatDuration(state.elapsedMs));
      const remaining = state.maxDurationSeconds - state.elapsedMs / 1000;
      if (state.maxDurationSeconds > 0 && remaining <= 30 && remaining >= 0) {
        setText(limit, formatDuration(Math.ceil(remaining) * 1000));
        limit.hidden = false;
      } else {
        setText(limit, "");
        limit.hidden = true;
      }
      const level = Number.isFinite(state.level) ? Math.max(0, Math.min(1, state.level)) : 0;
      for (const [index, bar] of bars.entries()) {
        const phase = [0.42, 0.72, 1, 0.62, 0.34][index] ?? 0.5;
        bar.style.transform = `scaleY(${Math.max(0.12, Math.min(1, level * phase * 2.5))})`;
      }
      break;
    }
    case "processing":
      if (state.text.trim().length > 0) {
        setText(transcript, state.text);
        transcript.hidden = false;
      }
      break;
    case "copied":
      // Only when gloss could not paste (a password field, another app in
      // front): the words wait on the clipboard.
      showStatus(pillCopiedStatus(), null);
      delay = 4000;
      break;
    case "error": {
      // The words stay visible and the plain reason goes underneath, in the
      // row next to the app icon. When the native side retained the audio,
      // the pill stays open: Try again and Cancel are the person's way out,
      // with no automatic dismissal.
      const detail = (state.errorDetail ?? "").trim();
      const reason = detail.length > 0 ? detail : state.text;
      const recoverable = state.recoverable === true;
      const presentation = pillStatus(reason, recoverable);
      if (state.text.trim().length > 0 && detail.length > 0) {
        setText(transcript, state.text);
        transcript.hidden = false;
      }
      showStatus(presentation.line, presentation.page);
      if (recoverable) {
        // The pill stays open until the person chooses, so Cancel takes its
        // own place in the row instead of covering Try again and "?" on hover.
        actions.classList.add("in-flow");
        cancel.hidden = false;
      } else delay = 8000;
      break;
    }
    case "cancelled":
      // The person pressed Esc or Cancel: the pill just goes away.
      clearHiddenText();
      dismissNow(state);
      return;
    case "inserted":
      // The words are in the app; the pill goes away at once unless there is
      // something to say: a learning word they used, or an edit left out.
      setOwnUses(state);
      if (ownUses.hidden) {
        clearHiddenText();
        dismissNow(state);
        return;
      }
      status.textContent = "";
      status.hidden = true;
      delay = state.unedited ? 3000 : 2000;
      break;
  }

  // A blank/new take must not leave the previous transcript in a hidden node.
  // setText avoids repeated mutations while the live meter keeps updating.
  clearHiddenText();
  updateActions();
  if (delay === undefined) clearTimeout(dismissTimer);
  else scheduleDismiss(state, delay);
  layout(state);
}

function receive(next: IslandState) {
  const reduced = reduceIslandState(current, next);
  if (!reduced || reduced === current) return;
  receivedEvent = true;
  current = reduced;
  render(reduced);
}

// Outside the pill the window lets clicks through, so the app reports the
// pointer itself (windows.rs); the page's own events still count when they
// arrive first.
island.addEventListener("pointerenter", () => setPointerInside(true));
island.addEventListener("pointerleave", () => setPointerInside(false));
island.addEventListener("focusin", () => {
  // WebKit can update :focus-visible after focusin. Read it once focus settles
  // so Tab exposes the actions before the next key press.
  Promise.resolve().then(() => {
    updateActions();
    if (current) layout(current);
  });
});
island.addEventListener("focusout", (event) => {
  // focusout fires before the next element becomes active during Tab. Read the
  // settled target so tabbing between the pill and its buttons never flickers.
  if (event.relatedTarget instanceof Node && island.contains(event.relatedTarget)) return;
  queueMicrotask(() => {
    updateActions();
    if (current) layout(current);
  });
});

// The app hides the window after a take; the next take must not show the
// old pill for a frame before its first state arrives.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "hidden") return;
  island.style.visibility = "hidden";
  setPointerInside(false);
});

stop.addEventListener("click", () => {
  void tauri().core.invoke("stop_dictation");
});

cancel.addEventListener("click", () => {
  if (!current) return;
  void tauri().core.invoke("dismiss_dictation_island", { recordingId: current.recordingId });
});

statusAction.addEventListener("click", () => {
  if (statusActionKind === "microphone") {
    void tauri().core.invoke("open_microphone_settings");
  } else if (statusActionKind === "settings-page" && statusPage) {
    void tauri().core.invoke("open_settings_page", { page: statusPage });
  } else if (statusActionKind === "retry" && current) {
    // Closes the pill and starts a new take.
    void tauri().core.invoke("retry_dictation", { recordingId: current.recordingId });
  }
});

const activeWindow = tauri().webviewWindow.getCurrentWebviewWindow();
void (async () => {
  await activeWindow.listen<IslandState>("dictation-island-state", (event) => receive(event.payload));
  await activeWindow.listen<boolean>("dictation-island-pointer", (event) => setPointerInside(event.payload === true));
  const snapshot = await tauri().core.invoke<IslandState | null>("dictation_island_state");
  if (!receivedEvent && snapshot) receive(snapshot);
})().catch(() => undefined);
