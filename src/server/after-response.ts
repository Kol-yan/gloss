// Defers non-critical work until the response is finished. Next's `after`
// requires a request scope and throws synchronously outside one (route unit
// tests run the handler directly), so registration failures are swallowed:
// deferred evidence must never break the response it belongs to.
import { after } from "next/server";

export type AfterResponseTask = () => void | Promise<void>;

function defaultScheduler(task: AfterResponseTask): void {
  try {
    after(task);
  } catch {
    // No request scope: there is nowhere to defer to and no learner harm.
  }
}

let scheduler: (task: AfterResponseTask) => void = defaultScheduler;

export function scheduleAfterResponse(task: AfterResponseTask): void {
  try {
    scheduler(task);
  } catch {
    // A scheduler failure is never the response's problem.
  }
}

// Tests replace the scheduler with a queue so they can prove that the work is
// deferred and only runs when the queued task is executed.
export function installAfterResponseForTests(next?: (task: AfterResponseTask) => void): void {
  scheduler = next ?? defaultScheduler;
}
