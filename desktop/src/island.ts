import { byId } from "./bridge";
import { formatDuration, reduceIslandState, type IslandState } from "./island-state";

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
const appIcon = byId<HTMLImageElement>("app-icon");
const appIconFallback = byId<HTMLSpanElement>("app-icon-fallback");
const status = byId<HTMLParagraphElement>("island-status");
const ownUses = byId<HTMLDivElement>("island-own-uses");
const bottom = byId<HTMLElement>("island-bottom");
const recordingMeta = byId<HTMLDivElement>("island-recording-meta");
const transcript = byId<HTMLParagraphElement>("island-transcript");
const elapsed = byId<HTMLSpanElement>("island-elapsed");
const limit = byId<HTMLSpanElement>("island-limit");
const wave = byId<HTMLDivElement>("island-wave");
const bars = Array.from(document.querySelectorAll<HTMLElement>(".wave-bar"));
const actions = byId<HTMLElement>("island-actions");
const stop = byId<HTMLButtonElement>("island-stop");
const cancel = byId<HTMLButtonElement>("island-cancel");
const settings = byId<HTMLButtonElement>("island-settings");

let current: IslandState | null = null;
let receivedEvent = false;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let settingsPage: "providers" | "models" | null = null;
let pointerInsideIsland = false;

function tauri(): TauriIslandApi {
  const api = window.__TAURI__;
  if (!api) throw new Error("This page only works inside the gloss desktop app.");
  return api;
}

function setOwnUses(state: IslandState) {
  const lines = state.phase === "inserted"
    ? (state.countedWords ?? []).slice(0, 2).flatMap(({ word, useCount }) => {
      const safeWord = word.replace(/\s+/gu, " ").trim();
      if (!safeWord || !Number.isFinite(useCount)) return [];
      return [`✓ ${safeWord} · your own use, ${Math.max(1, Math.min(2, Math.floor(useCount)))} of 2`];
    })
    : [];
  ownUses.textContent = lines.join("\n");
  ownUses.hidden = lines.length === 0;
}

function errorPresentation(text: string): { message: string; page: "providers" | "models" | null; microphone: boolean } {
  const normalized = text.toLowerCase();
  if (/microphone|mic permission/u.test(normalized)) {
    return { message: "Allow microphone access.", page: null, microphone: true };
  }
  if (/clipboard/u.test(normalized)) {
    return { message: "Couldn't copy dictation.", page: null, microphone: false };
  }
  if (/model/u.test(normalized)) {
    return { message: "Choose a dictation model.", page: "models", microphone: false };
  }
  if (/provider key|api key|providers/u.test(normalized)) {
    return { message: "Check your dictation settings.", page: "providers", microphone: false };
  }
  if (/connection|server|network|offline/u.test(normalized)) {
    return { message: "Check your connection and try again.", page: null, microphone: false };
  }
  return { message: "Dictation couldn't finish. Try again.", page: null, microphone: false };
}

function updateActions() {
  const hasAction = !stop.hidden || !cancel.hidden || !settings.hidden;
  const visible = pointerInsideIsland && hasAction;
  actions.setAttribute("aria-hidden", String(!visible));
  if (visible) actions.removeAttribute("inert");
  else actions.setAttribute("inert", "");
  fitWindow();
}

const ISLAND_MIN_WIDTH = 180;
const ISLAND_MAX_WIDTH = 420;
const ISLAND_MAX_LINES = 6;

let measureContext: CanvasRenderingContext2D | null | undefined;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function parseCssPx(value: string | undefined, fallback: number): number {
  const parsed = value === undefined ? Number.NaN : Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function computedOf(element: Element): CSSStyleDeclaration | null {
  try {
    return typeof getComputedStyle === "function" ? getComputedStyle(element) : null;
  } catch {
    return null;
  }
}

function measureLineWidth(line: string, font: string, fontSize: number): number {
  try {
    if (measureContext === undefined) {
      measureContext = document.createElement("canvas").getContext("2d");
    }
  } catch {
    measureContext = null;
  }
  if (measureContext) {
    try {
      measureContext.font = font;
      return measureContext.measureText(line).width;
    } catch {
      measureContext = null;
    }
  }
  return line.length * fontSize * 0.52;
}

/** The pill's natural width: the widest of the bottom row and the words. */
function desiredWidth(font: string, fontSize: number, paddingX: number): number {
  let natural = Number.NaN;
  try {
    const previous = island.style.width;
    island.style.width = "max-content";
    natural = island.offsetWidth;
    island.style.width = previous;
  } catch {
    natural = Number.NaN;
  }
  if (!Number.isFinite(natural)) {
    natural = ISLAND_MIN_WIDTH;
    if (!transcript.hidden && transcript.textContent) {
      for (const line of transcript.textContent.split("\n")) {
        natural = Math.max(natural, measureLineWidth(line, font, fontSize) + paddingX);
      }
    }
  }
  return Math.min(ISLAND_MAX_WIDTH, Math.max(ISLAND_MIN_WIDTH, Math.ceil(natural)));
}

/** Lines the visible text needs at the given pill width, capped at six. */
function desiredHeight(width: number, font: string, fontSize: number, lineH: number, padding: { x: number; y: number }): number {
  let top = 0;
  const transcriptStyle = computedOf(transcript);
  const transcriptMargin = parseCssPx(transcriptStyle?.marginBottom, 7.2);
  const statusStyle = computedOf(status);
  const statusMargin = parseCssPx(statusStyle?.marginBottom, 5.6);
  if (!status.hidden && status.textContent) {
    top += finiteOr(status.offsetHeight, lineH) + statusMargin;
  }
  if (!ownUses.hidden && ownUses.textContent) {
    top += finiteOr(ownUses.offsetHeight, lineH) + statusMargin;
  }
  if (!transcript.hidden && transcript.textContent) {
    const available = Math.max(40, width - padding.x);
    let lines = 0;
    for (const line of transcript.textContent.split("\n")) {
      lines += Math.max(1, Math.ceil(measureLineWidth(line, font, fontSize) / available));
    }
    top += Math.min(lines, ISLAND_MAX_LINES) * lineH + transcriptMargin;
  }
  return Math.ceil(top + finiteOr(bottom.offsetHeight, 26) + padding.y);
}

function fitWindow() {
  // The pill widens with the words up to 420 points, then grows upward line
  // by line; the backend clamps both axes and keeps the bottom edge above
  // the Dock. Older lines scroll away inside the pill past six lines.
  const transcriptStyle = computedOf(transcript);
  const fontSize = parseCssPx(transcriptStyle?.fontSize, 15);
  const lineH = parseCssPx(transcriptStyle?.lineHeight, fontSize * 1.45);
  const islandStyle = computedOf(island);
  const padding = {
    x: parseCssPx(islandStyle?.paddingLeft, 13.6) + parseCssPx(islandStyle?.paddingRight, 13.6) + 2,
    y: parseCssPx(islandStyle?.paddingTop, 8) + parseCssPx(islandStyle?.paddingBottom, 8) + 2,
  };
  const font = transcriptStyle
    ? `${transcriptStyle.fontStyle} ${transcriptStyle.fontWeight} ${transcriptStyle.fontSize} ${transcriptStyle.fontFamily}`
    : `${fontSize}px system-ui`;
  const width = desiredWidth(font, fontSize, padding.x);
  const height = desiredHeight(width, font, fontSize, lineH, padding);
  if (Number.isFinite(width) && Number.isFinite(height) && height > 0) {
    void tauri().core.invoke("fit_dictation_island", { width, height }).catch(() => undefined);
  }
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
  if (state.appIcon) {
    appIcon.src = state.appIcon;
    appIcon.hidden = false;
    appIconFallback.hidden = true;
  } else {
    appIcon.removeAttribute("src");
    appIcon.hidden = true;
    appIconFallback.hidden = false;
  }

  let delay: number | undefined;
  settingsPage = null;
  settings.hidden = true;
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
  transcript.hidden = true;
  transcript.textContent = "";
  transcript.classList.remove("interim");

  switch (state.phase) {
    case "starting":
    case "recording": {
      status.textContent = "";
      // Live words appear while speaking. With a live model everything on
      // screen is still being recognized, hence the lighter interim style;
      // an after-stop model shows no text until it finishes.
      if (state.text.trim().length > 0) {
        transcript.textContent = state.text;
        transcript.hidden = false;
        if (state.mode === "stream") transcript.classList.add("interim");
      }
      elapsed.textContent = formatDuration(state.elapsedMs);
      const remaining = state.maxDurationSeconds - state.elapsedMs / 1000;
      if (state.maxDurationSeconds > 0 && remaining <= 30 && remaining >= 0) {
        limit.textContent = formatDuration(Math.ceil(remaining) * 1000);
        limit.hidden = false;
      } else {
        limit.textContent = "";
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
      status.textContent = "";
      if (state.text.trim().length > 0) {
        transcript.textContent = state.text;
        transcript.hidden = false;
      }
      break;
    case "copied":
      // Only when gloss could not paste (a password field, another app in
      // front): the words wait on the clipboard.
      status.textContent = "Copied. Press ⌘V to paste.";
      delay = 2500;
      break;
    case "error": {
      // Nothing dictated is ever lost: the words stay visible, the plain
      // reason goes underneath on its own line.
      const detail = (state.errorDetail ?? "").trim();
      const reason = detail.length > 0 ? detail : state.text;
      const presentation = errorPresentation(reason);
      if (state.text.trim().length > 0 && detail.length > 0) {
        transcript.textContent = state.text;
        transcript.hidden = false;
      }
      status.textContent = presentation.message;
      status.hidden = false;
      settings.hidden = !(presentation.page || presentation.microphone);
      settings.textContent = "Open settings";
      settingsPage = presentation.page;
      settings.dataset.microphone = String(presentation.microphone);
      delay = 8000;
      break;
    }
    case "cancelled":
      // The person pressed Esc or Cancel: the pill just goes away.
      dismissNow(state);
      return;
    case "inserted":
      // The words are in the app; the pill goes away at once unless the
      // person used one of their learning words.
      setOwnUses(state);
      if (ownUses.hidden) {
        dismissNow(state);
        return;
      }
      status.textContent = "";
      status.hidden = true;
      delay = 2000;
      break;
  }

  updateActions();
  if (delay === undefined) clearTimeout(dismissTimer);
  else scheduleDismiss(state, delay);
  if (!transcript.hidden) transcript.scrollTop = transcript.scrollHeight;
  fitWindow();
}

function receive(next: IslandState) {
  const reduced = reduceIslandState(current, next);
  if (!reduced || reduced === current) return;
  receivedEvent = true;
  current = reduced;
  render(reduced);
}

island.addEventListener("pointerenter", () => {
  pointerInsideIsland = true;
  updateActions();
});
island.addEventListener("pointerleave", () => {
  pointerInsideIsland = false;
  updateActions();
});

stop.addEventListener("click", () => {
  void tauri().core.invoke("stop_dictation");
});

cancel.addEventListener("click", () => {
  if (!current) return;
  void tauri().core.invoke("dismiss_dictation_island", { recordingId: current.recordingId });
});

settings.addEventListener("click", () => {
  if (settings.dataset.microphone === "true") {
    void tauri().core.invoke("open_microphone_settings");
  } else if (settingsPage) {
    void tauri().core.invoke("open_settings_page", { page: settingsPage });
  }
});

const activeWindow = tauri().webviewWindow.getCurrentWebviewWindow();
void (async () => {
  await activeWindow.listen<IslandState>("dictation-island-state", (event) => receive(event.payload));
  const snapshot = await tauri().core.invoke<IslandState | null>("dictation_island_state");
  if (!receivedEvent && snapshot) receive(snapshot);
})().catch(() => undefined);
