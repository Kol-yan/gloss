import { isSingleLexicalWord } from "@/lib/pronunciation";
import { selectLocalEnglishVoice } from "@/shared/writing/voice-selection";

export { selectLocalEnglishVoice } from "@/shared/writing/voice-selection";

type PronunciationState = {
  availability: "loading" | "ready" | "unavailable";
  voiceLanguage: string | null;
  microphoneActive: boolean;
  activeOwner: symbol | null;
  errorOwner: symbol | null;
};

const INITIAL: PronunciationState = {
  availability: "loading", voiceLanguage: null, microphoneActive: false, activeOwner: null, errorOwner: null,
};
let state = INITIAL;
let synth: SpeechSynthesis | null = null;
let voice: SpeechSynthesisVoice | null = null;
let connected = false;
let voiceTimer: ReturnType<typeof setTimeout> | null = null;
let loadingExpired = false;
let active: { owner: symbol; utterance: SpeechSynthesisUtterance } | null = null;
const listeners = new Set<() => void>();
const microphoneLocks = new Set<symbol>();

function update(patch: Partial<PronunciationState>) {
  const next = { ...state, ...patch };
  if (next.availability === state.availability && next.microphoneActive === state.microphoneActive
      && next.voiceLanguage === state.voiceLanguage
      && next.activeOwner === state.activeOwner && next.errorOwner === state.errorOwner) return;
  state = next;
  for (const listener of listeners) listener();
}

function browserSynth(): SpeechSynthesis | null {
  if (typeof window === "undefined") return null;
  const candidate = window.speechSynthesis;
  return candidate && typeof candidate.getVoices === "function" && typeof candidate.cancel === "function"
    && typeof candidate.speak === "function" ? candidate : null;
}

function refreshVoices() {
  if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
    voice = null;
    update({ availability: "unavailable", voiceLanguage: null });
    return;
  }
  try {
    const available = synth.getVoices();
    voice = selectLocalEnglishVoice(available);
    if (voice) loadingExpired = false;
    update({ availability: voice ? "ready" : available.length === 0 && !loadingExpired ? "loading" : "unavailable", voiceLanguage: voice?.lang ?? null });
    if (state.availability === "loading" && voiceTimer === null) {
      voiceTimer = setTimeout(() => {
        voiceTimer = null;
        loadingExpired = true;
        refreshVoices();
      }, 2000);
    } else if (state.availability !== "loading" && voiceTimer !== null) {
      clearTimeout(voiceTimer);
      voiceTimer = null;
    }
  } catch {
    voice = null;
    update({ availability: "unavailable", voiceLanguage: null });
  }
}

function connect() {
  if (connected) return;
  synth = browserSynth();
  if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
    update({ availability: "unavailable", voiceLanguage: null });
    return;
  }
  connected = true;
  loadingExpired = false;
  try {
    synth.addEventListener("voiceschanged", refreshVoices);
  } catch {
    connected = false;
    voice = null;
    update({ availability: "unavailable", voiceLanguage: null });
    return;
  }
  refreshVoices();
}

export function subscribePronunciation(listener: () => void) {
  listeners.add(listener);
  connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      synth?.removeEventListener("voiceschanged", refreshVoices);
      if (voiceTimer !== null) clearTimeout(voiceTimer);
      voiceTimer = null;
      connected = false;
    }
  };
}

export function getPronunciationState() {
  return state;
}

export function getServerPronunciationState() {
  return INITIAL;
}

function cancelCurrent() {
  active = null;
  update({ activeOwner: null, errorOwner: null });
  synth?.cancel();
}

export function stopOwnedPronunciation(owner: symbol) {
  if (active?.owner !== owner) return;
  try {
    cancelCurrent();
  } catch {
    update({ errorOwner: owner });
  }
}

function speakWithLocalEnglishVoice(text: string, owner: symbol): boolean {
  if (microphoneLocks.size > 0) return false;
  connect();
  refreshVoices();
  if (!synth || !voice || typeof SpeechSynthesisUtterance === "undefined") return false;
  try {
    cancelCurrent();
    const utterance = new SpeechSynthesisUtterance(text.trim());
    utterance.voice = voice;
    utterance.lang = voice.lang;
    const playback = { owner, utterance };
    active = playback;
    update({ activeOwner: owner, errorOwner: null });
    utterance.onend = () => {
      if (active !== playback) return;
      active = null;
      update({ activeOwner: null });
    };
    utterance.onerror = () => {
      if (active !== playback) return;
      active = null;
      update({ activeOwner: null, errorOwner: owner });
    };
    synth.speak(utterance);
    return true;
  } catch {
    active = null;
    update({ activeOwner: null, errorOwner: owner });
    return false;
  }
}

// Called only by an explicit button press. Never let the browser choose a default voice.
export function pronounceWord(text: string, owner: symbol): boolean {
  if (!isSingleLexicalWord(text)) return false;
  return speakWithLocalEnglishVoice(text.trim(), owner);
}

// Practice sometimes teaches short expressions; those can be spoken only from
// its explicit, labeled audio control. Other vocabulary surfaces stay word-only.
export function pronouncePhrase(text: string, owner: symbol): boolean {
  const phrase = text.normalize("NFC").trim();
  if (phrase.length < 1 || phrase.length > 120 || !/\p{L}/u.test(phrase)
      || !/^[\p{L}\p{M}\p{N}'’ -]+$/u.test(phrase)) return false;
  return speakWithLocalEnglishVoice(phrase, owner);
}

// The recorder owns this lock from before getUserMedia until tracks are released.
export function blockPronunciationForMicrophone(): () => void {
  const lock = Symbol("microphone");
  microphoneLocks.add(lock);
  active = null;
  update({ microphoneActive: true, activeOwner: null, errorOwner: null });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    microphoneLocks.delete(lock);
    update({ microphoneActive: microphoneLocks.size > 0 });
  };
  try {
    // Cancel the whole queue before requesting the microphone, including pending speech.
    browserSynth()?.cancel();
  } catch {
    release();
    throw new Error("Device speech could not be stopped before recording.");
  }
  return release;
}
