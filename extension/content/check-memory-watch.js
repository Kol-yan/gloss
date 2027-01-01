// Watches the check memory from the page. Loaded before writing-controller.js,
// which uses exactly this surface:
//   const watch = glossCheckMemoryWatch.createWatch({ send, onResult, onContextGone, isActive });
//   watch.setActive(true/false)  -- active field shows a model fix and tab visible
//   ext.runtime.onMessage -> if (msg.type === "check-memory.result") watch.handleResult(msg)
//   watch.stop()                 -- field gone / page teardown
// `send(message)` posts "check-memory.watch"/"check-memory.unwatch" to the
// background and resolves with its reply. `onResult(result)` hides fixes by
// decisionKey (empty keys = revisions-only sync). `onContextGone()` removes
// fixes and overlay when the extension context is orphaned.
(() => {
  const READ_MS = 8000;
  const GRACE_MS = 500;

  function createWatch({ send, onResult, onContextGone, isActive, now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h),
    contextValid = () => true, decisionsRevision: initialRevision = 0 }) {
    let active = false;
    let stopped = false;
    let timer = null;
    let scheduledReadAt = null; // s: the read this tab is waiting for
    let heldReadAt = -1; // readAt of the newest result held
    let lastNextReadAt = null;
    let decisionsRevision = initialRevision;
    let repeatBase = null; // fixed s the repeats count from
    let pendingAt = null;
    let pendingKind = null;

    function cancel() { if (timer !== null) { clearTimer(timer); timer = null; pendingAt = null; pendingKind = null; } }

    function scheduleAt(when, kind = "watchdog") {
      cancel();
      if (stopped || !active) return;
      pendingAt = when; pendingKind = kind;
      const delay = Math.max(0, when - now());
      timer = setTimer(() => { timer = null; pendingAt = null; pendingKind = null; void heartbeat(true); }, delay);
    }

    function scheduleFromResult() {
      if (lastNextReadAt === null) return;
      repeatBase = null;
      scheduledReadAt = lastNextReadAt;
      scheduleAt(lastNextReadAt + GRACE_MS);
    }

    function noteResult(result) {
      if (!result || typeof result !== "object") return false;
      const readAt = Number.isSafeInteger(result.readAt) ? result.readAt : -1;
      const next = Number.isSafeInteger(result.nextReadAt) ? result.nextReadAt : null;
      if (next !== null) lastNextReadAt = next;
      if (Number.isSafeInteger(result.decisionsRevision)) {
        decisionsRevision = Math.max(decisionsRevision, result.decisionsRevision);
      }
      if (readAt > heldReadAt) heldReadAt = readAt;
      return readAt >= 0 && scheduledReadAt !== null && readAt >= scheduledReadAt;
    }

    function handleResult(result) {
      const keepWatchdog = pendingKind === "watchdog" && pendingAt !== null && lastNextReadAt !== null
        && pendingAt === lastNextReadAt + GRACE_MS
        && Number.isSafeInteger(result?.readAt) && result.readAt >= (scheduledReadAt ?? -1);
      const satisfied = noteResult(result);
      onResult?.(result);
      if (keepWatchdog && satisfied) {
        repeatBase = null;
        scheduledReadAt = lastNextReadAt;
        return;
      }
      if (satisfied && repeatBase !== null) scheduleFromResult();
      else if (satisfied && timer !== null && repeatBase === null && lastNextReadAt !== null
        && scheduledReadAt !== null && scheduledReadAt < lastNextReadAt) {
        // A fresh result for the pending read arrived before repeats started.
        scheduleFromResult();
      }
    }

    async function heartbeat(watchdog = false) {
      if (stopped) return;
      if (!contextValid()) { gone(); return; }
      if (!active || !isActive?.()) { setActive(false); return; }
      const s = scheduledReadAt ?? now();
      scheduledReadAt = s;
      if (repeatBase === null) repeatBase = s;
      let reply;
      try {
        reply = await send({ type: "check-memory.watch", decisionsRevision });
      } catch {
        gone();
        return;
      }
      if (stopped || !active) return;
      if (!contextValid()) { gone(); return; }
      // gloss did not answer. The fixes are still right for this text, so they
      // stay, and the next look comes at the usual pace.
      if (!reply || reply.ok === false) {
        repeatBase = null;
        scheduledReadAt = null;
        scheduleAt(now() + READ_MS);
        return;
      }
      if (Number.isSafeInteger(reply.nextReadAt)) lastNextReadAt = reply.nextReadAt;
      const hasKeys = Array.isArray(reply.keys) && reply.keys.length > 0;
      if (!watchdog) {
        if (lastNextReadAt !== null) { scheduledReadAt = lastNextReadAt; repeatBase = null; scheduleAt(lastNextReadAt + GRACE_MS); }
        return;
      }
      const satisfied = heldReadAt >= s;
      if (hasKeys) {
        handleResult({
          type: "check-memory.result",
          readAt: Number.isSafeInteger(reply.readAt) ? reply.readAt : heldReadAt,
          nextReadAt: lastNextReadAt,
          textEpoch: reply.textEpoch, decisionsRevision: reply.decisionsRevision,
          settingsRevision: reply.settingsRevision, keys: reply.keys,
        });
        return;
      }
      if (satisfied) { scheduleFromResult(); return; }
      // Late result: repeats at fixed times s+1000, s+1500, ... counted from
      // s (repeatBase). No reply, including a `running` one, moves them.
      const at = now();
      let t = repeatBase + GRACE_MS;
      while (t <= at) t += GRACE_MS;
      scheduleAt(t, "repeat");
    }

    function gone() {
      if (stopped) return;
      stopped = true;
      active = false;
      cancel();
      onContextGone?.();
    }

    function setActive(on) {
      if (stopped) return;
      const next = on === true && (isActive?.() ?? true);
      if (!next) {
        if (active) { active = false; cancel(); repeatBase = null; void Promise.resolve().then(() => send?.({ type: "check-memory.unwatch" })).catch(() => undefined); }
        return;
      }
      if (active) return;
      active = true;
      scheduledReadAt = lastNextReadAt;
      void heartbeat(false);
    }

    function stop() {
      if (stopped) return;
      stopped = true;
      active = false;
      cancel();
      void Promise.resolve().then(() => send?.({ type: "check-memory.unwatch" })).catch(() => undefined);
    }

    return Object.freeze({
      setActive, stop, handleResult,
      get decisionsRevision() { return decisionsRevision; },
      get nextReadAt() { return lastNextReadAt; },
    });
  }

  globalThis.glossCheckMemoryWatch = Object.freeze({ createWatch, READ_MS, GRACE_MS });
})();
