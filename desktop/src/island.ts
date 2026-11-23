import { byId, errorMessage } from "./bridge";
import { formatDuration, lastTranscriptLines, reduceIslandState, type IslandState } from "./island-state";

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

const appIcon = byId<HTMLImageElement>("app-icon");
const appIconFallback = byId<HTMLSpanElement>("app-icon-fallback");
const appName = byId<HTMLSpanElement>("app-name");
const status = byId<HTMLParagraphElement>("island-status");
const mode = byId<HTMLSpanElement>("island-mode");
const ownUses = byId<HTMLDivElement>("island-own-uses");
const recordingMeta = byId<HTMLDivElement>("island-recording-meta");
const elapsed = byId<HTMLSpanElement>("island-elapsed");
const limit = byId<HTMLSpanElement>("island-limit");
const wave = byId<HTMLDivElement>("island-wave");
const bars = Array.from(document.querySelectorAll<HTMLElement>(".wave-bar"));
const transcript = byId<HTMLPreElement>("island-transcript");
const copyError = byId<HTMLParagraphElement>("island-copy-error");
const stop = byId<HTMLButtonElement>("island-stop");
const cancel = byId<HTMLButtonElement>("island-cancel");
const copy = byId<HTMLButtonElement>("island-copy");
const microphoneSettings = byId<HTMLButtonElement>("island-mic-settings");
const close = byId<HTMLButtonElement>("island-close");

let current: IslandState | null = null;
let receivedEvent = false;
let insertedTimer: ReturnType<typeof setTimeout> | undefined;

function tauri(): TauriIslandApi {
  const api = window.__TAURI__;
  if (!api) throw new Error("This page only works inside the gloss desktop app.");
  return api;
}

function setTranscript(state: IslandState) {
  const showText = Boolean(state.text.trim()) && state.phase !== "error" && !(state.mode === "afterStop" && state.phase === "recording");
  if (transcript.hidden === showText) transcript.hidden = !showText;
  if (!showText) return;
  const displayText = state.phase === "ready" ? state.text : lastTranscriptLines(state.text);
  if (transcript.textContent !== displayText) {
    transcript.textContent = displayText;
    transcript.scrollTop = transcript.scrollHeight;
  }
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

function render(state: IslandState) {
  document.body.dataset.phase = state.phase;
  appName.textContent = state.appName || "Your app";
  if (state.appIcon) {
    appIcon.src = state.appIcon;
    appIcon.hidden = false;
    appIconFallback.hidden = true;
  } else {
    appIcon.removeAttribute("src");
    appIcon.hidden = true;
    appIconFallback.hidden = false;
  }

  copyError.textContent = "";
  switch (state.phase) {
    case "starting":
      status.textContent = "Starting microphone…";
      break;
    case "recording":
      status.textContent = "Listening";
      break;
    case "processing":
      status.textContent = state.mode === "afterStop" ? "Recognizing speech…" : "Finishing transcript…";
      break;
    case "ready":
      status.textContent = "Text is ready";
      break;
    case "error":
      status.textContent = state.text || "Dictation didn't work. Try again.";
      break;
    case "cancelled":
      status.textContent = "Cancelled";
      break;
    case "inserted":
      status.textContent = "Inserted";
      break;
  }

  const isRecording = state.phase === "recording";
  recordingMeta.hidden = !isRecording;
  elapsed.textContent = formatDuration(state.elapsedMs);
  limit.textContent = state.maxDurationSeconds > 0 ? `Max ${formatDuration(state.maxDurationSeconds * 1000)}` : "";
  wave.hidden = !isRecording;
  const level = Number.isFinite(state.level) ? Math.max(0, Math.min(1, state.level)) : 0;
  for (const [index, bar] of bars.entries()) {
    const phase = [0.42, 0.72, 1, 0.62, 0.34][index] ?? 0.5;
    bar.style.transform = `scaleY(${Math.max(0.12, Math.min(1, level * phase * 2.5))})`;
  }

  mode.hidden = state.mode !== "afterStop";
  mode.textContent = state.mode === "afterStop" ? "Recognize after stopping" : "";
  setTranscript(state);
  setOwnUses(state);

  stop.hidden = !isRecording;
  cancel.hidden = !["starting", "recording", "processing"].includes(state.phase);
  copy.hidden = state.phase !== "ready";
  microphoneSettings.hidden = !(state.phase === "error" && /microphone/i.test(state.text));

  if (state.phase === "inserted") {
    clearTimeout(insertedTimer);
    const hasOwnUses = !ownUses.hidden;
    insertedTimer = setTimeout(() => {
      void tauri().core.invoke("dismiss_dictation_island", { recordingId: state.recordingId });
    }, hasOwnUses ? 2000 : 1100);
  } else {
    clearTimeout(insertedTimer);
  }
}

function receive(next: IslandState) {
  const reduced = reduceIslandState(current, next);
  if (!reduced || reduced === current) return;
  receivedEvent = true;
  current = reduced;
  render(reduced);
}

stop.addEventListener("click", () => {
  void tauri().core.invoke("stop_dictation").catch((failure) => {
    copyError.textContent = errorMessage(failure);
  });
});

cancel.addEventListener("click", () => {
  if (!current) return;
  void tauri().core.invoke("dismiss_dictation_island", { recordingId: current.recordingId }).catch((failure) => {
    copyError.textContent = errorMessage(failure);
  });
});

copy.addEventListener("click", () => {
  if (!current || current.phase !== "ready") return;
  copy.disabled = true;
  void tauri().core.invoke("copy_dictation_text", { recordingId: current.recordingId }).then(
    () => {
      status.textContent = "Copied";
    },
    (failure) => {
      copyError.textContent = errorMessage(failure);
    },
  ).finally(() => {
    copy.disabled = false;
  });
});

close.addEventListener("click", () => {
  if (!current) return;
  void tauri().core.invoke("dismiss_dictation_island", { recordingId: current.recordingId });
});

microphoneSettings.addEventListener("click", () => {
  void tauri().core.invoke("open_microphone_settings").catch((failure) => {
    copyError.textContent = errorMessage(failure);
  });
});

const activeWindow = tauri().webviewWindow.getCurrentWebviewWindow();
void (async () => {
  await activeWindow.listen<IslandState>("dictation-island-state", (event) => receive(event.payload));
  const snapshot = await tauri().core.invoke<IslandState | null>("dictation_island_state");
  if (!receivedEvent && snapshot) receive(snapshot);
})().catch(() => undefined);
