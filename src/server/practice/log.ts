// One structured line per failure inside practice. It names the step, the ids
// and the error class only: messages, stacks, words, answers and model output
// can hold the learner's text, so they are never written.
export interface PracticeFailureIds {
  sessionId?: string;
  itemId?: string;
}

const SAFE_CODE = /^[A-Za-z0-9_-]{1,64}$/;

function safeCode(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" && SAFE_CODE.test(value) ? value : undefined;
}

export function logPracticeFailure(step: string, error: unknown, ids: PracticeFailureIds = {}): void {
  const details = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
  console.warn("[gloss] practice failure", JSON.stringify({
    step,
    ...(ids.sessionId ? { sessionId: ids.sessionId } : {}),
    ...(ids.itemId ? { itemId: ids.itemId } : {}),
    error: error instanceof Error ? safeCode(error.name) ?? "Error" : typeof error,
    // Fixed codes set by our own error classes and by SQLite.
    reason: safeCode(details.reason),
    status: safeCode(details.status),
    code: safeCode(details.code),
  }));
}

// Why a prepared task was not shown, as fixed codes of our own: the task kind
// and the rule it broke, never the task, the word or the model's answer.
export function logPracticeRejection(
  step: "drop_generated" | "quality_check" | "stand_in_used",
  details: { taskType?: string; rung?: number; reasons: readonly string[] },
  ids: PracticeFailureIds = {},
): void {
  console.info("[gloss] practice task not shown", JSON.stringify({
    step,
    ...(ids.sessionId ? { sessionId: ids.sessionId } : {}),
    ...(ids.itemId ? { itemId: ids.itemId } : {}),
    taskType: safeCode(details.taskType),
    rung: safeCode(details.rung),
    reasons: details.reasons.map(safeCode).filter((reason) => reason !== undefined),
  }));
}
