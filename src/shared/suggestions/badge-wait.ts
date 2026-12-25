// When the field badge turns. The first check of a field shows at once; after
// that a wait shows only when it lasts, and a turn that began stays long
// enough to be seen. Typing starts and ends many short waits, and without this
// the badge would twitch with every letter. The extension and the Mac app use
// the same rule.
export const WAIT_SHOWS_AFTER_MS = 300;
export const WAIT_STAYS_MS = 600;

export type WaitTimers = {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
};

export class BadgeWait {
  private waiting = false;
  private first = true;
  private shownAt: number | null = null;
  private timer: unknown = null;

  /** `changed` runs when the badge has to be drawn again without new input. */
  constructor(private readonly timers: WaitTimers, private readonly changed: () => void) {}

  get spinning(): boolean {
    return this.shownAt !== null;
  }

  /** Reports whether an answer is awaited now. */
  update(waiting: boolean): void {
    if (waiting === this.waiting) return;
    this.waiting = waiting;
    this.stop();
    if (waiting) {
      if (this.shownAt !== null) return;
      if (this.first) this.show();
      else this.later(WAIT_SHOWS_AFTER_MS, () => this.show());
    } else {
      this.first = false;
      if (this.shownAt === null) return;
      const left = this.shownAt + WAIT_STAYS_MS - this.timers.now();
      if (left <= 0) this.shownAt = null;
      else this.later(left, () => { this.shownAt = null; });
    }
  }

  /** Another field: its first check shows at once again. */
  reset(): void {
    this.stop();
    this.waiting = false;
    this.first = true;
    this.shownAt = null;
  }

  private show(): void {
    this.shownAt = this.timers.now();
  }

  private later(ms: number, then: () => void): void {
    this.timer = this.timers.set(() => {
      this.timer = null;
      then();
      this.changed();
    }, ms);
  }

  private stop(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }
}
