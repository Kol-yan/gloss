export type IslandPhase = "starting" | "recording" | "processing" | "copied" | "error" | "cancelled" | "inserted";
export type IslandMode = "stream" | "afterStop";
export interface DictationWordUse {
  word: string;
  useCount: number;
}

export interface IslandAnchor {
  appPid: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TodayWord {
  text: string;
  usedToday: boolean;
}

export interface IslandState {
  recordingId: number;
  phase: IslandPhase;
  text: string;
  level: number;
  elapsedMs: number;
  maxDurationSeconds: number;
  appName: string;
  appIcon: string | null;
  mode: IslandMode;
  anchor: IslandAnchor | null;
  todayWords?: TodayWord[];
  /** Plain one-line error note; the spoken words stay in `text`. */
  errorDetail?: string;
  countedWords?: DictationWordUse[];
}

const PHASE_RANK: Record<IslandPhase, number> = {
  starting: 0,
  recording: 1,
  processing: 2,
  copied: 3,
  error: 3,
  cancelled: 3,
  inserted: 3,
};

function isTerminal(phase: IslandPhase): boolean {
  return phase === "copied" || phase === "error" || phase === "cancelled" || phase === "inserted";
}

/** Rejects old recording ids, backward phases, and updates after a final state. */
export function reduceIslandState(current: IslandState | null, next: IslandState): IslandState | null {
  if (!Number.isSafeInteger(next.recordingId) || next.recordingId <= 0) return current;
  if (!current || next.recordingId > current.recordingId) return next;
  if (next.recordingId < current.recordingId || isTerminal(current.phase)) return current;
  if (PHASE_RANK[next.phase] < PHASE_RANK[current.phase]) return current;
  return next;
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function lastTranscriptLines(text: string): string {
  return text.split(/\r?\n/).slice(-3).join("\n");
}

/** One muted line with the words of the day not used yet, or null when blank. */
export function todayWordsLine(todayWords: TodayWord[] | undefined): string | null {
  if (!todayWords) return null;
  const words = todayWords
    .slice(0, 3)
    .map((entry) => entry.text.replace(/\s+/gu, " ").trim())
    .filter((word, index) => word.length > 0 && todayWords[index]?.usedToday === false);
  if (words.length === 0) return null;
  return `Today: ${words.join(" · ")}`;
}
