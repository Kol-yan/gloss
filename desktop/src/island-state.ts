import { statusLineFor, type StatusActionId, type StatusLineModel, type StatusProblem } from "../../src/shared/suggestions/ui/status-line";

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
  /**
   * The native side retained this generation's audio, so the words can be
   * recognized again. Only then may the pill say they are not lost, offer
   * Try again for any underlying error, and stay open until the person
   * chooses Cancel or Try again.
   */
  recoverable?: boolean;
  countedWords?: DictationWordUse[];
  /** Editing is switched on, but the words went in as heard. */
  unedited?: boolean;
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

export const UNEDITED_NOTE = "Inserted without editing";

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Geometry of the dictation pill, in CSS pixels (macOS points). The native
 * window keeps one frame for a whole dictation (windows.rs ISLAND_WINDOW_*);
 * only the visible pill inside it grows, from a fixed bottom-centre anchor.
 * The same numbers drive styles.css (.dictation-island) and the tests.
 */
export const PILL = {
  windowWidth: 440,
  windowHeight: 152,
  /** Clear space under the pill, so its soft shadow ends inside the window. */
  bottomGap: 8,
  minWidth: 180,
  maxWidth: 420,
  /** One row: app icon, timer and level meter (or a short note). */
  rowHeight: 40,
  /** Side padding and border of the pill around the words. */
  frame: 30,
  /** Space above the first line of words. */
  textTop: 9,
  lineHeight: 21,
  maxLines: 4,
  /** Border, left padding, app icon and its gap: where a row note starts. */
  rowLead: 45,
  /** Right padding and border after the last item of the row. */
  rowTrail: 15,
  /** Least width of the timer, and the level meter's width. */
  timer: 38,
  meter: 26,
  /** Gap between items of the bottom row. */
  rowGap: 10,
  /** Room for a note's measured width, which the page rounds to whole pixels. */
  noteSlack: 2,
  /** The status dot and its gap. */
  statusDot: 16,
} as const;

/** What the page measured for the current content. */
export interface PillMeasure {
  /** One-line width of the words, capped at the text column; 0 without words. */
  textWidth: number;
  /** Lines the words take in the widest text column; 0 without words. */
  textLines: number;
  /** Natural width of the bottom row's content. */
  rowWidth: number;
}

export interface PillSize {
  width: number;
  height: number;
  /** Visible lines of words above the row (0 to PILL.maxLines). */
  lines: number;
  /** True when older lines have scrolled out at the top. */
  scrolled: boolean;
}

export interface PillRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function evenCeil(value: number): number {
  const rounded = Math.ceil(Number.isFinite(value) ? Math.max(0, value) : 0);
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

/**
 * The pill size for the measured content. With no words it is one small row;
 * words widen it up to `maxWidth`, then add lines up to `maxLines`, after
 * which the text scrolls. `floor` is the size already shown in this take: the
 * pill never shrinks while the person speaks, so a revised partial cannot
 * make it jump back and forth.
 */
export function pillSize(measure: PillMeasure, floor: PillSize | null = null): PillSize {
  const textLines = Number.isFinite(measure.textLines) ? Math.max(0, Math.floor(measure.textLines)) : 0;
  const textBox = textLines > 1 ? PILL.maxWidth : textLines === 1 ? measure.textWidth + PILL.frame : 0;
  let width = Math.min(PILL.maxWidth, evenCeil(Math.max(PILL.minWidth, textBox, measure.rowWidth)));
  let lines = Math.min(textLines, PILL.maxLines);
  if (floor) {
    width = Math.max(width, floor.width);
    lines = Math.max(lines, floor.lines);
  }
  const height = PILL.rowHeight + (lines > 0 ? PILL.textTop + lines * PILL.lineHeight : 0);
  return { width, height, lines, scrolled: textLines > PILL.maxLines };
}

/** The size while the pointer is on the pill: wide enough for its buttons. */
export function withHoverRoom(size: PillSize, hoverWidth: number): PillSize {
  if (!(hoverWidth > 0)) return size;
  return { ...size, width: Math.min(PILL.maxWidth, Math.max(size.width, evenCeil(hoverWidth))) };
}

/** Where the pill sits in a window of the given size: bottom-centre. */
export function pillRect(size: PillSize, windowWidth: number, windowHeight: number): PillRect {
  const width = Math.min(size.width, Math.max(0, windowWidth));
  const height = Math.min(size.height, Math.max(0, windowHeight));
  return {
    x: Math.round((windowWidth - width) / 2),
    y: Math.max(0, windowHeight - PILL.bottomGap - height),
    width,
    height,
  };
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

// ---- Status line of the pill (shared notification system) ----

export type { StatusLineModel };

export type PillStatus = {
  line: StatusLineModel;
  /** The settings page the action opens, when it opens one. */
  page: "providers" | "models" | null;
};

/** Raw failure text from the app becomes one safe line; nothing raw is shown. */
export function pillProblem(text: string): { problem: StatusProblem; page: "providers" | "models" | null } {
  const normalized = text.toLowerCase();
  if (/microphone|mic permission/u.test(normalized)) return { problem: { kind: "microphone" }, page: null };
  if (/clipboard/u.test(normalized)) return { problem: { kind: "copy_failed" }, page: null };
  if (/model/u.test(normalized)) return { problem: { kind: "no_model" }, page: "models" };
  if (/provider key|api key|providers/u.test(normalized)) {
    return { problem: { kind: "key_rejected" }, page: "providers" };
  }
  if (/connection|server|network|offline|reach gloss/u.test(normalized)) return { problem: { kind: "offline" }, page: null };
  return { problem: { kind: "failed" }, page: null };
}

/** The kept-words sentence. It is true only while the audio is retained. */
const WORDS_NOT_LOST = "Your words are not lost.";

export function pillStatus(text: string, recoverable = false): PillStatus {
  const { problem, page } = pillProblem(text);
  const line = statusLineFor(problem);
  if (!line) throw new Error("A pill problem always has a line.");
  if (recoverable) {
    // The recording is still on this Mac, so the next step is always the
    // existing Try again, whatever made the first attempt fail. The line's
    // own words stay; only the action and the reason change.
    return {
      line: { ...line, action: { id: "retry", label: "Try again" }, reason: WORDS_NOT_LOST },
      page: null,
    };
  }
  // Without retained audio the shared line's assurance would be a promise
  // nobody keeps, so it comes out here; every other behaviour is unchanged.
  const reason = line.reason.replace(/\s*Your words are not lost\./u, "").trim();
  return { line: reason === line.reason ? line : { ...line, reason }, page };
}

export function pillCopiedStatus(): StatusLineModel {
  const line = statusLineFor({ kind: "copied", reason: "The words are on your clipboard. Press ⌘V to paste." });
  if (!line) throw new Error("Copied always has a line.");
  return line;
}

/** What the action button does in the pill, from the line's action id. */
export type PillActionKind = "microphone" | "settings-page" | "retry" | null;

export function pillActionKind(action: StatusActionId | undefined, page: PillStatus["page"]): PillActionKind {
  if (action === "open-microphone") return "microphone";
  if (action === "retry") return "retry";
  if ((action === "update-key" || action === "open-models") && page) return "settings-page";
  return null;
}
