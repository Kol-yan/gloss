import { getDb, immediate } from "../db";
import { generateToken, hashToken, looksLikeToken } from "./tokens";

// The pages the Mac app may open in the system browser. The tray names these
// routes directly because the engine root is the public landing.
export const EMBEDDED_BROWSER_HANDOFF_TARGETS = ["/practice", "/expressions", "/editor"] as const;
export type EmbeddedBrowserHandoffTarget = (typeof EMBEDDED_BROWSER_HANDOFF_TARGETS)[number];

const HANDOFF_SETTING_PREFIX = "embedded_browser_handoff:";
const HANDOFF_TTL_MS = 120_000;

function isHandoffTarget(value: unknown): value is EmbeddedBrowserHandoffTarget {
  return EMBEDDED_BROWSER_HANDOFF_TARGETS.includes(value as EmbeddedBrowserHandoffTarget);
}

// A handoff code is minted only by the desktop app, which proves possession
// of the launch secret to the mint route. The server stores just its hash
// with the target and a short expiry, so the code in the browser URL is a
// one-time, two-minute credential — never the long-lived session token.
export function createEmbeddedBrowserHandoff(
  target: EmbeddedBrowserHandoffTarget,
  now: Date = new Date(),
): string {
  const code = generateToken();
  const expiresAt = new Date(now.getTime() + HANDOFF_TTL_MS).toISOString();
  getDb().prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
    `${HANDOFF_SETTING_PREFIX}${hashToken(code)}`,
    JSON.stringify({ to: target, expiresAt }),
  );
  return code;
}

export function redeemEmbeddedBrowserHandoff(
  code: string | null,
  target: string | null,
  now: Date = new Date(),
): EmbeddedBrowserHandoffTarget | null {
  if (!looksLikeToken(code) || !isHandoffTarget(target)) return null;
  const key = `${HANDOFF_SETTING_PREFIX}${hashToken(code)}`;
  return immediate((tx) => {
    // A redeemed or expired code never survives its first presentation.
    const row = tx.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    tx.prepare("DELETE FROM settings WHERE key = ?").run(key);
    deleteExpiredHandoffs(tx, now);
    if (!row) return null;
    try {
      const stored = JSON.parse(row.value) as { to?: unknown; expiresAt?: unknown };
      if (stored.to !== target || typeof stored.expiresAt !== "string") return null;
      if (new Date(stored.expiresAt).getTime() <= now.getTime()) return null;
      return target;
    } catch {
      return null;
    }
  }, getDb());
}

function deleteExpiredHandoffs(tx: ReturnType<typeof getDb>, now: Date): void {
  const rows = tx.prepare("SELECT key, value FROM settings WHERE key LIKE ?").all(`${HANDOFF_SETTING_PREFIX}%`) as
    { key: string; value: string }[];
  for (const row of rows) {
    try {
      const stored = JSON.parse(row.value) as { expiresAt?: unknown };
      if (typeof stored.expiresAt !== "string" || new Date(stored.expiresAt).getTime() <= now.getTime()) {
        tx.prepare("DELETE FROM settings WHERE key = ?").run(row.key);
      }
    } catch {
      tx.prepare("DELETE FROM settings WHERE key = ?").run(row.key);
    }
  }
}
