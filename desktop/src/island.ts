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

function fitWindow() {
  // The pill grows with the transcript; the backend clamps the height and
  // keeps the bottom edge above the Dock.
  const height = Math.ceil(island.scrollHeight);
  if (Number.isFinite(height) && height > 0) {
    void tauri().core.invoke("fit_dictation_island", { height }).catch(() => undefined);
  }
}

function scheduleDismiss(state: IslandState, delay: number) {
  clearTimeout(dismissTimer);
  dismissTimer = setTimeout(() => {
    void tauri().core.invoke("dismiss_dictation_island", { recordingId: state.recordingId });
  }, delay);
}

function render(state: IslandState) {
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
  stop.hidden = state.phase !== "recording";
  cancel.hidden = !["starting", "recording", "processing"].includes(state.phase);
  recordingMeta.hidden = state.phase !== "recording";
  wave.hidden = state.phase !== "recording";
  status.hidden = state.phase === "recording";
  ownUses.hidden = true;
  transcript.hidden = true;
  transcript.textContent = "";
  transcript.classList.remove("interim");

  switch (state.phase) {
    case "starting":
      status.textContent = "Starting microphone…";
      break;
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
      status.textContent = "Working…";
      if (state.text.trim().length > 0) {
        transcript.textContent = state.text;
        transcript.hidden = false;
      }
      break;
    case "copied":
      status.textContent = "Copied";
      delay = 2000;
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
      status.textContent = "Cancelled";
      delay = 1100;
      break;
    case "inserted":
      status.textContent = "Inserted";
      setOwnUses(state);
      status.hidden = !ownUses.hidden;
      delay = ownUses.hidden ? 1100 : 2000;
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
