// The text in the editor survives an error screen, a reload and a visit to
// another page. It stays in this tab (session storage) and belongs to one
// learner: another learner in the same tab never sees it.
const DRAFT_KEY = "gloss-editor-draft-v1";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    // Blocked storage only means that there is no draft.
    return null;
  }
}

export function saveDraft(learnerId: string, text: string): void {
  try {
    if (text === "") storage()?.removeItem(DRAFT_KEY);
    else storage()?.setItem(DRAFT_KEY, JSON.stringify({ learnerId, text }));
  } catch {
    // A full or blocked storage must never get in the way of writing.
  }
}

/** The learner's draft, or null. A draft of someone else is removed. */
export function readDraft(learnerId: string): string | null {
  try {
    const raw = storage()?.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw) as { learnerId?: unknown; text?: unknown } | null;
    if (draft?.learnerId === learnerId && typeof draft.text === "string") return draft.text;
  } catch {
    // Damaged: removed below.
  }
  clearDraft();
  return null;
}

export function clearDraft(): void {
  try {
    storage()?.removeItem(DRAFT_KEY);
  } catch {
    // Nothing was kept.
  }
}
