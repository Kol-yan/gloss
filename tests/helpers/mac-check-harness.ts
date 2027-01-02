import type { Suggestion } from "../../src/shared/contracts";
import { LOCAL_CHECK_EVENT, startAutomaticCheck, type AutomaticCheckDeps, type CheckWorker, type LocalCheckRequest } from "../../desktop/src/automatic-check";

// The real entry of the Mac check on a clock the test moves by hand. AI answers
// after `answerMs` on that clock, so a test sees every state in between.

export type AskedCheck = { sentences: string[]; memoryOnly?: boolean; reason?: string; text: string; at: number };
export type ShownCheck = {
  at: number; text: string; pending: boolean; aiWaits: boolean; notChecked: string | null; suggestions: Suggestion[];
};

export function macCheck(options: {
  answerMs?: number;
  lookupMs?: number;
  answer?: (asked: AskedCheck) => unknown;
  local?: (text: string) => Suggestion[];
  modelLoading?: () => Promise<boolean>;
} = {}) {
  const { answerMs = 2000, lookupMs = 50 } = options;
  const asked: AskedCheck[] = [];
  const answered: number[] = [];
  const shown: ShownCheck[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const queue = new Map<number, { run: () => void; at: number }>();
  let clock = 1_000_000;
  let lastTimer = 0;
  const setTimer = (run: () => void, ms: number) => {
    lastTimer += 1;
    queue.set(lastTimer, { run, at: clock + ms });
    return lastTimer;
  };
  const check = startAutomaticCheck({
    modelLoading: options.modelLoading,
    createWorker: () => {
      const worker: CheckWorker = {
        postMessage: ({ id, text }) => queueMicrotask(() => worker.onmessage?.({ data: { id, suggestions: options.local?.(text) ?? [] } })),
        terminate: () => undefined, onmessage: null, onerror: null,
      };
      return worker;
    },
    timers: { setTimer, clearTimer: (handle) => void queue.delete(handle as number), now: () => clock },
    listen: ((event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    }) as AutomaticCheckDeps["listen"],
    invoke: ((command: string, args: Record<string, unknown> = {}) => {
      if (command === "complete_auto_check") shown.push({ ...args, at: clock } as unknown as ShownCheck);
      if (command !== "proofread_auto_check") return Promise.resolve(undefined);
      const request = { ...args, at: clock } as unknown as AskedCheck;
      asked.push(request);
      return new Promise<unknown>((resolve) => setTimer(() => {
        if (!request.memoryOnly) answered.push(clock);
        resolve(options.answer?.(request) ?? {
          status: "ready", suggestions: [], textHash: "h", ...(request.memoryOnly ? { unknown: request.sentences.map((_, index) => index) } : {}),
        });
      }, request.memoryOnly ? lookupMs : answerMs));
    }) as AutomaticCheckDeps["invoke"],
  });
  const flush = async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    asked, answered, shown,
    now: () => clock,
    paid: () => asked.filter(({ memoryOnly }) => !memoryOnly),
    last: () => shown[shown.length - 1],
    async advance(ms: number) {
      const through = clock + ms;
      for (;;) {
        const [next] = [...queue].sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!next || next[1].at > through) break;
        queue.delete(next[0]);
        clock = Math.max(clock, next[1].at);
        next[1].run();
        await flush();
      }
      clock = through;
    },
    /** What the Mac app sends once a text has been still for `elapsedMs`. */
    async field(text: string, over: Partial<LocalCheckRequest> = {}) {
      handlers.get(LOCAL_CHECK_EVENT)?.({ token: 5, generation: 1, text, elapsedMs: 0, origin: "typing", caret: text.length, ...over });
      await flush();
    },
    async emit(event: string, payload: unknown) {
      handlers.get(event)?.(payload);
      await flush();
    },
    stop: () => check.dispose(),
  };
}
