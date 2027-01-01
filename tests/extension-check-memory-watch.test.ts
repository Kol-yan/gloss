import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApi, readSuggestions } from "../extension/lib/api.mjs";
import { readSettings } from "../extension/lib/settings.mjs";
import {
  createRouter, DECISIONS_POLL_MS, DECISIONS_DELIVERY_BUDGET_MS, DECISIONS_WATCH_GRACE_MS, EXTENSION_DECISIONS_READ_MS,
} from "../extension/lib/router.mjs";

// Production content module is a classic script; load it the way the page does.
new Function(readFileSync(new URL("../extension/content/check-memory-watch.js", import.meta.url), "utf8"))();
type WatchDeps = Record<string, unknown>;
type Watch = { setActive: (on: boolean) => void; handleResult: (m: unknown) => void; stop: () => void };
const { createWatch } = (globalThis as unknown as { glossCheckMemoryWatch: { createWatch: (deps: WatchDeps) => Watch } }).glossCheckMemoryWatch;

const KEY = "dismissed-key-1";
const settings = readSettings({ appOrigin: "http://localhost:3000", checksEnabled: true });

type Actor = { timers: Map<number, { at: number; fn: () => void }>; nextId: number; stopped: boolean };

class Clock {
  t = 0;
  actors: Actor[] = [];
  actor(): Actor { const a: Actor = { timers: new Map(), nextId: 1, stopped: false }; this.actors.push(a); return a; }
  after(actor: Actor, ms: number, fn: () => void) {
    const id = actor.nextId++;
    actor.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  stop(actor: Actor) { actor.stopped = true; actor.timers.clear(); }
  async flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve(); }
  async advanceTo(target: number) {
    for (;;) {
      let best: { actor: Actor; id: number; at: number; fn: () => void } | null = null;
      for (const actor of this.actors) for (const [id, timer] of actor.timers) {
        if (timer.at <= target && (!best || timer.at < best.at)) best = { actor, id, ...timer };
      }
      if (!best) break;
      this.actors.forEach((a) => { if (a === best!.actor) a.timers.delete(best!.id); });
      this.t = Math.max(this.t, best.at);
      best.fn();
      await this.flush();
    }
    this.t = target;
    await this.flush();
  }
  later(actor: Actor, ms: number) {
    return new Promise<void>((resolve) => { this.after(actor, ms, resolve); });
  }
}

interface CaseSpec { msg: number; http: number; restart: number }
const CASES: Record<string, CaseSpec> = {
  Z: { msg: 0, http: 0, restart: 0 },
  S: { msg: 50, http: 150, restart: 300 },
  L: { msg: 80, http: 300, restart: 140 },
};

function runScenario(spec: CaseSpec, opts: { lastCycleAgo: number; stopAt?: number; orphanAt?: number; hideA?: boolean }) {
  const clock = new Clock();
  clock.t = -opts.lastCycleAgo - 7000;
  const server = { decisionsRevision: 4, dismissals: [] as { rev: number; key: string }[], stateStarts: [] as number[], dismissedStarts: [] as number[], proofreadCalls: 0 };
  const sessionStore = new Map<string, unknown>([["check-memory-watch", {
    readAt: -opts.lastCycleAgo - 8000, textEpoch: 0, decisionsRevision: 4, settingsRevision: "settings-a",
    identity: { origin: settings.appOrigin, learnerId: "learner-a" },
  }]]);
  const sessionStorage = {
    get: async (key: string) => ({ [key]: sessionStore.get(key) }),
    set: async (values: Record<string, unknown>) => { for (const [k, v] of Object.entries(values)) sessionStore.set(k, v); },
  };

  let workerActor: Actor | null = null;
  let workerRouter: ReturnType<typeof createRouter> | null = null;
  let workerStopped = true;
  let restartAt: number | null = null;

  interface Tab {
    id: number; actor: Actor; watch: { setActive: (on: boolean) => void; handleResult: (m: unknown) => void; stop: () => void };
    heartbeats: number[]; hiddenAt: number | null; goneAt: number | null; orphaned: boolean;
  }
  const tabs: Tab[] = [];

  function makeTab(id: number): Tab {
    const actor = clock.actor();
    const tab: Tab = {
      id, actor, heartbeats: [], hiddenAt: null, goneAt: null, orphaned: false,
      watch: null as unknown as Tab["watch"],
    };
    tab.watch = createWatch({
      send: (message: { type: string }) => deliverToWorker(tab, message),
      onResult: (result: { keys?: string[] }) => {
        if (result?.keys?.includes(KEY) && tab.hiddenAt === null) tab.hiddenAt = clock.t;
      },
      onContextGone: () => { if (tab.goneAt === null) tab.goneAt = clock.t; },
      isActive: () => !tab.orphaned,
      now: () => clock.t,
      setTimer: (fn: () => void, ms: number) => clock.after(actor, ms, fn),
      clearTimer: (handle: number) => { actor.timers.delete(handle); },
      contextValid: () => !tab.orphaned,
      decisionsRevision: 4,
    });
    tabs.push(tab);
    return tab;
  }

  function deliverToWorker(tab: Tab, message: { type: string }): Promise<unknown> {
    if (message.type === "check-memory.watch") tab.heartbeats.push(clock.t);
    return new Promise((resolve) => {
      const arrive = () => {
        if (workerStopped || !workerRouter) {
          if (restartAt === null) {
            restartAt = clock.t + spec.restart;
            clock.after(tab.actor, spec.restart, () => { restartAt = null; startWorker(); });
          }
          clock.after(tab.actor, Math.max(0, restartAt - clock.t), () => {
            if (!workerRouter) startWorker();
            void workerRouter!.handle(message, senderFor(tab)).then((reply) => {
              clock.after(tab.actor, spec.msg, () => resolve(reply));
            });
          });
          return;
        }
        void workerRouter.handle(message, senderFor(tab)).then((reply) => {
          clock.after(tab.actor, spec.msg, () => resolve(reply));
        });
      };
      clock.after(tab.actor, spec.msg, arrive);
    });
  }

  function senderFor(tab: Tab) {
    return {
      id: "gloss-extension", frameId: 0, documentId: `doc-${tab.id}`,
      url: "https://mail.example/editor",
      tab: { id: tab.id, url: "https://mail.example/editor" },
    };
  }

  const api = {
    me: async () => ({ ok: true, learnerId: "learner-a", origin: settings.appOrigin, textEpoch: 0, decisionsRevision: server.decisionsRevision, settingsRevision: "settings-a", aiEnabled: true, byok: false, checks: null }),
    checkMemoryState: async () => {
      server.stateStarts.push(clock.t);
      const rev = server.decisionsRevision;
      if (workerActor) await clock.later(workerActor, spec.http);
      return { ok: true, textEpoch: 0, decisionsRevision: rev, settingsRevision: "settings-a" };
    },
    checkMemoryDismissals: async (since: number) => {
      server.dismissedStarts.push(clock.t);
      const rev = server.decisionsRevision;
      const keys = server.dismissals.filter((d) => d.rev > since).map((d) => d.key);
      if (workerActor) await clock.later(workerActor, spec.http);
      return { ok: true, textEpoch: 0, decisionsRevision: rev, keys };
    },
    check: async () => { server.proofreadCalls += 1; return { ok: false, error: "unavailable" }; },
  };

  function startWorker() {
    workerActor = clock.actor();
    workerStopped = false;
    const actor = workerActor;
    workerRouter = createRouter({
      api, extensionId: "gloss-extension", getSettings: async () => settings,
      now: () => clock.t, randomToken: () => crypto.randomUUID(),
      sessionStorage, epochStorage: undefined,
      sendToTab: async (tabId: number, frameId: number, message: Record<string, unknown>) => {
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab || !actor || actor.stopped) throw new Error("worker stopped");
        await clock.later(actor, spec.msg);
        if (actor.stopped) throw new Error("worker stopped");
        tab.watch.handleResult(message);
      },
      scheduleTimer: ((fn: () => void, ms: number) => clock.after(actor, ms, fn)) as unknown as (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
      cancelTimer: (handle: number) => { actor.timers.delete(handle); },
    });
  }

  function stopWorker() {
    if (workerActor) clock.stop(workerActor);
    restartAt = null;
    workerStopped = true;
    workerRouter = null;
  }

  const tabA = makeTab(1);
  const tabB = makeTab(2);
  const tabC = makeTab(3);
  startWorker();

  const setup = (async () => {
    await workerRouter!.handle({ type: "status" }, senderFor(tabA));
    tabA.watch.setActive(true);
    await clock.advanceTo(-opts.lastCycleAgo - 4000);
    tabB.watch.setActive(true);
    await clock.advanceTo(0);
    server.decisionsRevision = 5;
    server.dismissals.push({ rev: 5, key: KEY });
    if (opts.hideA) clock.after(clock.actor(), 500, () => tabA.watch.setActive(false));
    if (opts.stopAt !== undefined) clock.after(clock.actor(), opts.stopAt, () => stopWorker());
    if (opts.orphanAt !== undefined) clock.after(clock.actor(), opts.orphanAt, () => { tabA.orphaned = true; tabB.orphaned = true; });
    await clock.advanceTo(20_000);
    server.stateStarts = server.stateStarts.filter((at) => at > 0);
    server.dismissedStarts = server.dismissedStarts.filter((at) => at > 0);
  })();

  return { clock, server, tabs, tabA, tabB, tabC, done: setup };
}

describe("check-memory watch timing (T33b constants)", () => {
  it("pins 8 + 0.5 + 1.5 = 10 and the case delays inside the budget", () => {
    expect(EXTENSION_DECISIONS_READ_MS + DECISIONS_WATCH_GRACE_MS + DECISIONS_DELIVERY_BUDGET_MS).toBe(DECISIONS_POLL_MS);
    expect(2 * CASES.S.msg + CASES.S.restart + 4 * CASES.S.http).toBe(1000);
    expect(2 * CASES.L.msg + CASES.L.restart + 4 * CASES.L.http).toBe(1500);
  });
});

describe("T33b no-stop matrix", () => {
  it.each(["Z", "S"])("case %s with the first tab hidden at 0.5s", async (name) => {
    for (const ago of [10, 4000, 7990]) {
      const r = runScenario(CASES[name], { lastCycleAgo: ago, hideA: true });
      await r.done;
      expect(r.tabB.hiddenAt).not.toBeNull();
      expect(r.tabB.hiddenAt!).toBeLessThanOrEqual(8350);
      expect(r.tabA.heartbeats.filter((at) => at > 500)).toEqual([]);
      expect(r.tabC.heartbeats).toEqual([]);
      expect(r.server.dismissedStarts).toHaveLength(1);
      expect(r.server.proofreadCalls).toBe(0);
      for (let index = 1; index < r.server.stateStarts.length; index++) {
        expect(r.server.stateStarts[index] - r.server.stateStarts[index - 1]).toBeGreaterThanOrEqual(8000);
      }
    }
  });
  it.each([10, 4000, 7990])("case Z last cycle %yms before dismissal: hidden within 8.35s, one dismissed read", async (ago) => {
    const r = runScenario(CASES.Z, { lastCycleAgo: ago });
    await r.done;
    expect(r.tabA.hiddenAt).not.toBeNull();
    expect(r.tabB.hiddenAt).not.toBeNull();
    expect(Math.max(r.tabA.hiddenAt!, r.tabB.hiddenAt!)).toBeLessThanOrEqual(8350);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
    expect(r.server.proofreadCalls).toBe(0);
    for (let i = 1; i < r.server.stateStarts.length; i += 1) {
      expect(r.server.stateStarts[i] - r.server.stateStarts[i - 1]).toBeGreaterThanOrEqual(8000);
    }
  });

  it.each([10, 4000, 7990])("case S last cycle %yms before dismissal: hidden within 8.35s, one dismissed read", async (ago) => {
    const r = runScenario(CASES.S, { lastCycleAgo: ago });
    await r.done;
    expect(r.tabA.hiddenAt).not.toBeNull();
    expect(r.tabB.hiddenAt).not.toBeNull();
    expect(Math.max(r.tabA.hiddenAt!, r.tabB.hiddenAt!)).toBeLessThanOrEqual(8350);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
    expect(r.server.proofreadCalls).toBe(0);
  });

  it("case Z main timeline: exactly 2 state reads and 1 dismissed read in (0,20s], hidden tab C silent", async () => {
    const r = runScenario(CASES.Z, { lastCycleAgo: 10 });
    await r.done;
    expect(r.server.stateStarts.filter((t) => t > 0 && t <= 20000)).toEqual([7990, 15990]);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
    expect(r.tabC.heartbeats).toEqual([]);
    expect(r.tabC.hiddenAt).toBeNull();
    expect(r.tabA.hiddenAt).toBe(7990);
  });

  it("case S main timeline: hidden at 8.34s", async () => {
    const r = runScenario(CASES.S, { lastCycleAgo: 10 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(8340);
    expect(r.tabB.hiddenAt).toBe(8340);
  });

  it("case L without a stop: hidden at 8.67s, 2 state reads, 1 dismissed read", async () => {
    const r = runScenario(CASES.L, { lastCycleAgo: 10 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(8670);
    expect(r.server.stateStarts.filter((t) => t > 0 && t <= 20000)).toEqual([7990, 15990]);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
  });
});

describe("T33b worker-stop variants", () => {
  it("R1/R2 case S: catch-up on the 8.49s heartbeat, hidden at 9.19s, 2 state reads", async () => {
    for (const stopAt of [600, 7980]) {
      const r = runScenario(CASES.S, { lastCycleAgo: 10, stopAt });
      await r.done;
      expect(r.tabA.hiddenAt, `stop ${stopAt}`).toBe(9190);
      expect(r.tabB.hiddenAt).toBe(9190);
      expect(r.server.stateStarts).toEqual([8840, 16840]);
      expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
      expect(r.server.proofreadCalls).toBe(0);
    }
  });

  it("R3 case S: cut cycle writes no record, hidden at 9.19s, 3 state reads", async () => {
    const r = runScenario(CASES.S, { lastCycleAgo: 10, stopAt: 8100 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(9190);
    expect(r.server.stateStarts).toEqual([7990, 8840, 16840]);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
  });

  it("R4 case S: fresh record, keys-only catch-up, hidden at 9.04s, 2 state + 2 dismissed reads", async () => {
    const r = runScenario(CASES.S, { lastCycleAgo: 10, stopAt: 8295 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(9040);
    expect(r.server.stateStarts).toEqual([7990, 15990]);
    expect(r.server.dismissedStarts).toHaveLength(2);
  });

  it("R5 case L: stop after a running reply, fixed repeats hide at 9.89s with exact counts", async () => {
    const r = runScenario(CASES.L, { lastCycleAgo: 10, stopAt: 8575 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(9890);
    expect(r.tabB.hiddenAt).toBe(9890);
    expect(r.server.stateStarts).toEqual([7990, 9210, 17210]);
    expect(r.server.dismissedStarts.filter((t) => t > 0)).toEqual([8290, 9510]);
    expect(r.tabA.heartbeats.filter((t) => t > 0 && t <= 20000)).toEqual([490, 8490, 8990, 9490, 17710]);
    expect(r.tabB.heartbeats.filter((t) => t > 0 && t <= 20000)).toEqual([490, 8490, 8990, 9490, 17710]);
  });

  it("R1/R2 case L: hidden at 9.39s, 2 state reads, 1 dismissed read", async () => {
    for (const stopAt of [700, 7980]) {
      const r = runScenario(CASES.L, { lastCycleAgo: 10, stopAt });
      await r.done;
      expect(r.tabA.hiddenAt, `stop ${stopAt}`).toBe(9390);
      expect(r.server.stateStarts).toHaveLength(2);
      expect(r.server.dismissedStarts.filter((t) => t > 0)).toHaveLength(1);
    }
  });

  it("R4 case L: keys-only catch-up hidden at 9.59s", async () => {
    const r = runScenario(CASES.L, { lastCycleAgo: 10, stopAt: 8600 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(9590);
    expect(r.server.stateStarts).toEqual([7990, 15990]);
    expect(r.server.dismissedStarts).toHaveLength(2);
  });

  it("R3 case L: the interrupted state read is followed by two reads", async () => {
    const r = runScenario(CASES.L, { lastCycleAgo: 10, stopAt: 8100 });
    await r.done;
    expect(r.tabA.hiddenAt).toBe(9390);
    expect(r.tabB.hiddenAt).toBe(9390);
    expect(r.server.stateStarts).toEqual([7990, 8710, 16710]);
    expect(r.server.dismissedStarts).toHaveLength(1);
  });
});

describe("T33b sweep and orphan", () => {
  it("case L: one stop every 5ms in (0,10s] never hides later than 10s", { timeout: 600_000 }, async () => {
    let latest = 0;
    for (const ago of [10, 4000, 7990]) {
      const stops = Array.from({ length: 2_000 }, (_, index) => (index + 1) * 5);
      stops.push(8601 - ago);
      for (const stopAt of stops) {
        const r = runScenario(CASES.L, { lastCycleAgo: ago, stopAt });
        await r.done;
        expect(r.tabA.hiddenAt, `ago=${ago} stop=${stopAt}`).not.toBeNull();
        expect(r.tabB.hiddenAt, `ago=${ago} stop=${stopAt}`).not.toBeNull();
        latest = Math.max(latest, r.tabA.hiddenAt!, r.tabB.hiddenAt!);
        expect(r.server.proofreadCalls).toBe(0);
      }
    }
    expect(latest).toBeLessThanOrEqual(10_000);
    expect(latest).toBe(9890);
  });

  it("U: orphaned content scripts remove fixes at their heartbeat, no tab HTTP", async () => {
    const r = runScenario(CASES.L, { lastCycleAgo: 10, orphanAt: 1000 });
    await r.done;
    expect(r.tabA.goneAt).not.toBeNull();
    expect(r.tabA.goneAt).toBe(8490);
    expect(r.tabB.goneAt).toBe(8490);
  });
});

describe("check-memory API client and router fencing", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("retains the engine's decision key when decoding a proofread answer", () => {
    const fix = { id: "one", source: "ai", category: "error", start: 0, end: 4,
      original: "Thsi", replacement: "This", decisionKey: "a".repeat(64) };
    expect(readSuggestions("Thsi is it.", [fix])).toMatchObject([fix]);
  });

  it("reads state and dismissals with the learner fence, like proofread", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = async (input: string, init: RequestInit) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith("/api/check-memory/state")) {
        return json({ textEpoch: 2, decisionsRevision: 5, settingsRevision: "s1" });
      }
      return json({ textEpoch: 2, decisionsRevision: 5, keys: [KEY] });
    };
    const api = createApi({
      fetch: fetchFn as never, resolveOrigin: async () => ({ origin: "http://localhost:3000" }),
      randomId: () => "11111111-1111-4111-8111-111111111111",
    });
    const ctx = { learnerId: "learner-a", origin: "http://localhost:3000" };
    await expect(api.checkMemoryState(ctx)).resolves.toEqual({ ok: true, textEpoch: 2, decisionsRevision: 5, settingsRevision: "s1" });
    await expect(api.checkMemoryDismissals(4, ctx)).resolves.toEqual({ ok: true, textEpoch: 2, decisionsRevision: 5, keys: [KEY] });
    expect(calls[0].url).toBe("http://localhost:3000/api/check-memory/state");
    expect(calls[1].url).toBe("http://localhost:3000/api/check-memory/dismissed?since=4");
    for (const call of calls) {
      expect(new Headers(call.init.headers).get("X-Gloss-Learner")).toBe("learner-a");
      expect(call.init.credentials).toBe("include");
    }
  });

  it("fences an in-flight proofread when settingsRevision changes and never replays dismissed keys from cache", async () => {
    let settingsRev = "settings-a";
    let checkCalls = 0;
    let resolveCheck: (value: unknown) => void = () => undefined;
    const api = {
      me: async (ctx?: { origin?: string }) => ({
        ok: true, learnerId: "learner-a", origin: ctx?.origin ?? settings.appOrigin,
        textEpoch: 0, decisionsRevision: 4, settingsRevision: settingsRev, aiEnabled: true, byok: false, checks: null,
      }),
      check: vi_check(),
      checkMemoryState: async () => ({ ok: true, textEpoch: 0, decisionsRevision: 5, settingsRevision: settingsRev }),
      checkMemoryDismissals: async () => ({ ok: true, textEpoch: 0, decisionsRevision: 5, keys: [KEY] }),
    };
    function vi_check() {
      const fn = () => { checkCalls += 1; return new Promise((resolve) => { resolveCheck = resolve; }); };
      return fn;
    }
    const router = createRouter({
      api, extensionId: "gloss-extension", getSettings: async () => settings,
      randomToken: (() => { let n = 0; return () => `ctx-${++n}`; })(),
      sessionStorage: { get: async () => ({}), set: async () => undefined },
      epochStorage: { get: async () => ({}), set: async () => undefined },
    });
    const sender = {
      id: "gloss-extension", frameId: 0, documentId: "doc-1", url: "https://mail.example/editor",
      tab: { id: 1, url: "https://mail.example/editor" },
    };
    const msg = {
      type: "analyze", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1",
      text: "Thsi is it.", expectedIdentity: { learnerId: "learner-a", origin: settings.appOrigin },
    };
    const pending = router.handle(msg, sender);
    for (let i = 0; i < 500 && checkCalls === 0; i += 1) await Promise.resolve();
    expect(checkCalls).toBe(1);
    settingsRev = "settings-b";
    await router.handle({ type: "status" }, sender);
    resolveCheck({
      ok: true, textHash: "a".repeat(64), settingsRevision: "settings-a", decisionsRevision: 4,
      suggestions: [{ id: "s1", source: "ai", category: "error", start: 0, end: 4, original: "Thsi", replacement: "This", reason: "", meaningChange: false, meaning: null, decisionKey: KEY }],
    });
    const answered = await pending as { ok: boolean; error?: string };
    expect(answered.ok).toBe(false); // stale under the old settings: fenced, not cached
  });
});

describe("check-memory dismiss/applied actions through the router", () => {
  const origin = "http://localhost:3000";
  const sender = {
    id: "gloss-extension", frameId: 0, documentId: "doc-1", url: "https://mail.example/editor",
    tab: { id: 1, url: "https://mail.example/editor" },
  };
  const identity = { learnerId: "learner-a", origin };

  function setupRouter() {
    const calls = { dismissed: [] as string[], applied: [] as unknown[] };
    const api = {
      me: async (ctx?: { origin?: string }) => ({
        ok: true, learnerId: identity.learnerId, origin: ctx?.origin ?? origin,
        textEpoch: 0, decisionsRevision: 4, settingsRevision: "settings-a", aiEnabled: true, byok: false, checks: null,
      }),
      check: async () => ({
        ok: true, textHash: "a".repeat(64), decisionsRevision: 4, settingsRevision: "settings-a",
        suggestions: [{
          id: "s1", source: "ai", category: "error", start: 0, end: 4, original: "Thsi",
          replacement: "This", reason: "", meaningChange: false, meaning: null, decisionKey: KEY,
        }],
      }),
      checkMemoryState: async () => ({ ok: true, textEpoch: 0, decisionsRevision: 5, settingsRevision: "settings-a" }),
      checkMemoryDismissals: async () => ({ ok: true, textEpoch: 0, decisionsRevision: 5, keys: [KEY] }),
      checkMemoryDismissed: async (key: string) => { calls.dismissed.push(key); return { ok: true, decisionsRevision: 5, settingsRevision: "settings-a" }; },
      checkMemoryApplied: async (payload: unknown) => { calls.applied.push(payload); return { ok: true, derived: true, decisionsRevision: 4, settingsRevision: "settings-a" }; },
    };
    let token = 0;
    const router = createRouter({
      api, extensionId: "gloss-extension",
      getSettings: async () => ({ appOrigin: origin, checksEnabled: true, checksOffSites: [], checksPausedSites: [] }),
      randomToken: () => `ctx-${++token}`,
      epochStorage: { get: async () => ({}), set: async () => undefined },
      sessionStorage: { get: async () => ({}), set: async () => undefined },
    });
    return { router, api, calls };
  }

  const checkMessage = {
    type: "analyze", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1",
    text: "Thsi is it.", expectedIdentity: identity,
  };

  it("rejects a dismissal key the router never served and posts a served one", async () => {
    const { router, calls } = setupRouter();
    expect(await router.handle({ type: "check-memory.dismiss", decisionKey: KEY, expectedIdentity: identity }, sender))
      .toMatchObject({ ok: false, error: "invalid" });
    expect(calls.dismissed).toEqual([]);
    const checked = await router.handle(checkMessage, sender) as { ok: boolean; suggestions?: { decisionKey?: string }[] };
    expect(checked.ok).toBe(true);
    expect(checked.suggestions?.[0]?.decisionKey).toBe(KEY);
    expect(await router.handle({ type: "check-memory.dismiss", decisionKey: KEY, expectedIdentity: identity }, sender))
      .toMatchObject({ ok: true });
    expect(calls.dismissed).toEqual([KEY]);
    const cached = await router.handle(checkMessage, sender) as { suggestions?: unknown[] };
    expect(cached.suggestions).toEqual([]);
  });

  it("posts an applied fix with the sentence-relative payload", async () => {
    const { router, calls } = setupRouter();
    await router.handle(checkMessage, sender);
    const answered = await router.handle({
      type: "check-memory.applied", before: "Thsi is it.",
      edits: [{ start: 0, end: 4, replacement: "This" }], expectedIdentity: identity,
    }, sender);
    expect(answered).toMatchObject({ ok: true, derived: true });
    expect(calls.applied).toEqual([{ before: "Thsi is it.", edits: [{ start: 0, end: 4, replacement: "This" }] }]);
    expect(await router.handle({ type: "check-memory.applied", before: "Thsi is it.", edits: [{ start: 0, end: 99, replacement: "x" }], expectedIdentity: identity }, sender))
      .toMatchObject({ ok: false, error: "invalid" });
  });

  it("sends dismissal and applied posts with the learner fence and epoch", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchFn = async (input: string, init: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ derived: true }), { status: 200 });
    };
    const api = createApi({
      fetch: fetchFn as never, resolveOrigin: async () => ({ origin }),
      randomId: () => "11111111-1111-4111-8111-111111111111",
    });
    const ctx = { learnerId: "learner-a", origin, knownEpoch: 2 };
    await api.checkMemoryDismissed(KEY, ctx);
    await api.checkMemoryApplied({ before: "Thsi is it.", edits: [{ start: 0, end: 4, replacement: "This" }], settingsRevision: "s1" }, ctx);
    expect(seen[0].url).toBe(`${origin}/api/check-memory/dismissed`);
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ knownEpoch: 2, decisionKey: KEY });
    expect(seen[1].url).toBe(`${origin}/api/check-memory/applied`);
    expect(JSON.parse(String(seen[1].init.body))).toEqual({
      knownEpoch: 2, settingsRevision: "s1", before: "Thsi is it.", edits: [{ start: 0, end: 4, replacement: "This" }],
    });
    for (const call of seen) {
      expect(new Headers(call.init.headers).get("X-Gloss-Learner")).toBe("learner-a");
      expect(call.init.method).toBe("POST");
    }
    await expect(api.checkMemoryApplied({ before: "", edits: [] }, ctx)).resolves.toMatchObject({ ok: false, error: "invalid" });
    expect(seen).toHaveLength(2);
  });
});

describe("applied provenance at a positive epoch", () => {
  it("requires a served source sentence, matching context and a plausible occurrence", async () => {
    const origin = "http://localhost:3000";
    const sender = {
      id: "gloss-extension", frameId: 0, documentId: "doc-1", url: "https://mail.example/editor",
      tab: { id: 1, url: "https://mail.example/editor" },
    };
    const identity = { learnerId: "learner-a", origin };
    const applied: unknown[] = [];
    const api = {
      me: async (ctx?: { origin?: string }) => ({
        ok: true, learnerId: identity.learnerId, origin: ctx?.origin ?? origin,
        textEpoch: 1, decisionsRevision: 4, settingsRevision: "settings-a", aiEnabled: true, byok: false, checks: null,
      }),
      check: async () => ({
        ok: true, textHash: "a".repeat(64), decisionsRevision: 4, settingsRevision: "settings-a",
        suggestions: [{
          id: "s1", source: "ai", category: "error", start: 0, end: 4, original: "Thsi",
          replacement: "This", reason: "", meaningChange: false, meaning: null, decisionKey: KEY,
        }],
      }),
      checkMemoryApplied: async (payload: unknown) => { applied.push(payload); return { ok: true, derived: true }; },
    };
    let token = 0;
    const router = createRouter({
      api, extensionId: "gloss-extension",
      getSettings: async () => ({ appOrigin: origin, checksEnabled: true, checksOffSites: [], checksPausedSites: [] }),
      randomToken: () => `ctx-${++token}`,
      epochStorage: { get: async () => ({}), set: async () => undefined },
      sessionStorage: { get: async () => ({}), set: async () => undefined },
    });
    const checked = await router.handle({
      type: "analyze", intent: { kind: "human-edit", epoch: 1 },
      sentences: ["Thsi is it."], text: "Thsi is it.", fieldId: "field-1", expectedIdentity: identity,
    }, sender) as { ok: boolean; contextToken?: string };
    expect(checked.ok).toBe(true);
    const base = {
      type: "check-memory.applied", before: "Thsi is it.",
      knownEpoch: 1,
      edits: [{ start: 0, end: 4, replacement: "This" }], expectedIdentity: identity, fieldId: "field-1",
    };
    expect(await router.handle({ ...base, sourceOccurrence: 0 }, sender)).toMatchObject({ ok: false, error: "invalid" });
    expect(await router.handle({ ...base, sourceOccurrence: 5, contextToken: checked.contextToken }, sender)).toMatchObject({ ok: false, error: "invalid" });
    expect(await router.handle({ ...base, before: "Never served.", sourceOccurrence: 0, contextToken: checked.contextToken }, sender)).toMatchObject({ ok: false, error: "invalid" });
    expect(applied).toEqual([]);
    expect(await router.handle({ ...base, knownEpoch: 0, sourceOccurrence: 0, contextToken: checked.contextToken }, sender))
      .toMatchObject({ ok: false, error: "texts_forgotten", textEpoch: 1 });
    expect(await router.handle({ ...base, sourceOccurrence: 0, contextToken: checked.contextToken }, sender)).toMatchObject({ ok: true, derived: true });
    expect(applied).toHaveLength(1);
  });
});
