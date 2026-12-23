import { isProviderKey } from "@/shared/provider-key";
export { isProviderKey } from "@/shared/provider-key";
import type { KeyCheck, MeResponse } from "@/shared/contracts";

const STORAGE_KEY = "gloss.openrouter-key";

type AccessSnapshot = {
  session: MeResponse | null;
  checked: boolean;
  hasKey: boolean;
  // The provider refused the key in this tab's last AI request.
  keyRejected: boolean;
  // Set in this tab when the key just entered could not be checked, or has no
  // credit; the first AI answer it gets clears it.
  keyDoubt: "no_credit" | "unverified" | null;
  storageNotice: string | null;
  sessionRevision: number;
  learnerRevision: number;
};

const INITIAL: AccessSnapshot = {
  session: null,
  checked: false,
  hasKey: false,
  keyRejected: false,
  keyDoubt: null,
  storageNotice: null,
  sessionRevision: 0,
  learnerRevision: 0,
};

let snapshot = INITIAL;
let providerKey = "";
let initialized = false;
let lastLearnerId: string | null = null;
const listeners = new Set<() => void>();

function publish(next: AccessSnapshot) {
  snapshot = { ...next, session: withBrowserKey(next.session, next.hasKey) };
  for (const listener of listeners) listener();
}

function readBrowserKey() {
  if (typeof window === "undefined") return;
  initialized = true;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)?.trim() ?? "";
    const before = providerKey;
    providerKey = isProviderKey(saved) ? saved : "";
    publish({ ...snapshot, hasKey: providerKey !== "", keyRejected: snapshot.keyRejected && providerKey === before, keyDoubt: providerKey === before ? snapshot.keyDoubt : null, storageNotice: null });
  } catch {
    publish({ ...snapshot, storageNotice: "Browser storage is unavailable. Your key will work in this tab only." });
  }
}

function onStorage(event: StorageEvent) {
  if (event.key === STORAGE_KEY || event.key === null) readBrowserKey();
}

export function subscribeAccess(listener: () => void) {
  listeners.add(listener);
  if (!initialized) readBrowserKey();
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function getAccessSnapshot() {
  return snapshot;
}

export function getServerAccessSnapshot() {
  return INITIAL;
}

// The server never sees this browser's key outside an AI request, so it cannot
// say whether the learner is ready. Here both halves are known.
function withBrowserKey(session: MeResponse | null, hasKey: boolean): MeResponse | null {
  if (session?.keySource !== "browser") return session;
  const ready = session.aiEnabled && hasKey;
  // The same object as long as nothing changed, so listeners are not disturbed.
  const { writing, practice } = session.aiTasks ?? {};
  if (session.aiReady === ready && writing?.ready === ready && practice?.ready === ready) return session;
  const task = {
    ready, provider: hasKey ? "openrouter" : null, model: null,
    reason: ready ? null : session.aiEnabled ? "missing_key" as const : "ai_disabled" as const,
  };
  return { ...session, aiReady: ready, aiTasks: { writing: task, practice: { ...task } } };
}

/** Remembers what the provider said about the key in the latest AI request. */
export function noteProviderKeyAnswer(rejected: boolean) {
  if (snapshot.keyRejected !== rejected || snapshot.keyDoubt !== null) publish({ ...snapshot, keyRejected: rejected, keyDoubt: null });
}

export function setCurrentSession(session: MeResponse | null) {
  const identityChanged = snapshot.session?.learner.id !== session?.learner.id
    || snapshot.session?.accessMode !== session?.accessMode;
  const learnerChanged = Boolean(session && lastLearnerId && lastLearnerId !== session.learner.id);
  if (session) lastLearnerId = session.learner.id;
  publish({
    ...snapshot,
    session,
    checked: true,
    keyRejected: snapshot.keyRejected && !identityChanged,
    sessionRevision: snapshot.sessionRevision + (identityChanged ? 1 : 0),
    learnerRevision: snapshot.learnerRevision + (learnerChanged ? 1 : 0),
  });
}

export function saveProviderKey(value: string, check?: KeyCheck) {
  providerKey = value.trim();
  initialized = true;
  let storageNotice: string | null = null;
  try {
    window.localStorage.setItem(STORAGE_KEY, providerKey);
  } catch {
    storageNotice = "Browser storage is unavailable. Your key will work in this tab only.";
  }
  publish({ ...snapshot, hasKey: providerKey !== "", keyRejected: false, keyDoubt: check && check !== "valid" ? check : null, storageNotice });
}

export function forgetProviderKey() {
  providerKey = "";
  initialized = true;
  let storageNotice: string | null = null;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    storageNotice = "The key was cleared from this tab. Browser storage could not be cleared; remove this site's saved data in your browser settings.";
  }
  publish({ ...snapshot, hasKey: false, keyRejected: false, keyDoubt: null, storageNotice });
}

// A saved visitor key must never be attached to a request that someone else
// pays for, or that the server answers with a key saved there.
export function getRequestProviderKey() {
  if (!initialized) readBrowserKey();
  return snapshot.session?.keySource === "browser" ? providerKey : "";
}
