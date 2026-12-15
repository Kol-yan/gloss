type PrivacyUpdate = { learnerId: string; epoch: number | null };

const CHANNEL = "gloss-writing-privacy";
const KEY_PREFIX = "gloss.text-epoch.";
const listeners = new Set<(update: PrivacyUpdate) => void>();
let channel: BroadcastChannel | undefined;

export function readTextEpoch(learnerId: string): number {
  try {
    const stored = Number(window.localStorage.getItem(KEY_PREFIX + learnerId));
    return Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
  } catch {
    return 0;
  }
}

export function rememberTextEpoch(learnerId: string, epoch: number): number {
  const current = Math.max(readTextEpoch(learnerId), epoch);
  try {
    if (current > 0) window.localStorage.setItem(KEY_PREFIX + learnerId, String(current));
  } catch {
    // A fresh authenticated response still protects clients without storage.
  }
  return current;
}

function accept(update: unknown) {
  if (!update || typeof update !== "object") return;
  const { learnerId, epoch } = update as Partial<PrivacyUpdate>;
  if (typeof learnerId !== "string" || (epoch !== null && (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0))) return;
  for (const listener of listeners) listener({ learnerId, epoch });
}

export function subscribeTextPrivacy(listener: (update: PrivacyUpdate) => void): () => void {
  listeners.add(listener);
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event) => accept(event.data);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      channel?.close();
      channel = undefined;
    }
  };
}

/** An unknown epoch is a temporary hold while an erase request is in flight. */
export function publishTextPrivacy(learnerId: string, epoch: number | null): void {
  const update = { learnerId, epoch: epoch === null ? null : rememberTextEpoch(learnerId, epoch) };
  accept(update);
  if (typeof BroadcastChannel === "undefined") return;
  const sender = channel ?? new BroadcastChannel(CHANNEL);
  sender.postMessage(update);
  if (sender !== channel) sender.close();
}
