// Pure variant-rotation chooser: least-shown first, least-recently-shown
// next, skipping variants inside the reuse cooldown unless all are inside.
export interface VariantCandidate {
  id: string;
  shownCount: number;
  lastShownAt: string | null;
}

export const DEFAULT_REUSE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function timeOf(iso: string | null, fallback: number): number {
  if (iso === null) return fallback;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? fallback : t;
}

export function pickVariant(
  candidates: readonly VariantCandidate[],
  now: number = Date.now(),
  reuseAfterMs: number = DEFAULT_REUSE_AFTER_MS,
): VariantCandidate | null {
  if (candidates.length === 0) return null;
  const eligible = candidates.filter((c) => {
    if (c.lastShownAt === null) return true;
    const t = Date.parse(c.lastShownAt);
    if (Number.isNaN(t)) return true;
    return now - t >= reuseAfterMs;
  });
  const pool = eligible.length > 0 ? eligible : [...candidates];
  let best = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    const cur = pool[i];
    if (cur.shownCount !== best.shownCount) {
      if (cur.shownCount < best.shownCount) best = cur;
      continue;
    }
    // Never-shown sorts before any shown timestamp; id makes full ties stable.
    const curLast = timeOf(cur.lastShownAt, Number.NEGATIVE_INFINITY);
    const bestLast = timeOf(best.lastShownAt, Number.NEGATIVE_INFINITY);
    if (curLast !== bestLast) {
      if (curLast < bestLast) best = cur;
      continue;
    }
    if (cur.id < best.id) best = cur;
  }
  return best;
}
