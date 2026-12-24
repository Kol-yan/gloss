import { isDemoEnabled, isEmbeddedLocalModeActive, isLocalGuestAccessActive, type AppConfig } from "../config";
import { guestClientIp } from "./guest";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function turnstileCanBeUnconfigured(config: AppConfig): boolean {
  return process.env.NODE_ENV === "test"
    || isEmbeddedLocalModeActive(config)
    || isLocalGuestAccessActive(config);
}

export function guestAccessAvailability(config: AppConfig): {
  siteKey: string | null;
  available: boolean;
  action?: string;
  localDesktop?: boolean;
} {
  // Embedded mode is served by the gloss desktop app: a bare browser visit
  // has no session and must be told to open the page from the app, never
  // offered guest enrollment or a browser-entered provider key.
  if (isEmbeddedLocalModeActive(config)) return { siteKey: null, available: true, localDesktop: true };
  // With the demo hidden nobody can enroll, so anonymous traffic cannot fill the caps.
  if (!isDemoEnabled(config)) return { siteKey: null, available: false };
  const hasSiteKey = Boolean(config.turnstile.siteKey);
  const hasSecretKey = Boolean(config.turnstile.secretKey);
  const unconfiguredAllowed = !hasSiteKey && !hasSecretKey && turnstileCanBeUnconfigured(config);
  return {
    siteKey: config.turnstile.siteKey ?? null,
    available: unconfiguredAllowed || (hasSiteKey && hasSecretKey),
    action: config.turnstile.action,
  };
}

// Cloudflare Siteverify is fail-closed. A self-hosting operator may explicitly
// allow no-key guest access on a loopback public URL; request headers do not
// influence that setting. Tests keep their isolated fixture shortcut.
export async function verifyGuestTurnstile(
  token: string | undefined,
  request: Request,
  config: AppConfig,
): Promise<boolean> {
  const { siteKey, secretKey, action, hostname } = config.turnstile;
  if (!siteKey && !secretKey && turnstileCanBeUnconfigured(config)) return true;
  if (!siteKey || !secretKey || !token || token.length > 2048) return false;

  const ip = guestClientIp(request, config);
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: secretKey, response: token, ...(ip ? { remoteip: ip } : {}) }),
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    if (!response.ok) return false;
    const result: unknown = await response.json();
    if (result === null || typeof result !== "object") return false;
    const verification = result as { success?: unknown; action?: unknown; hostname?: unknown };
    return verification.success === true
      && (!action || verification.action === action)
      && (!hostname || verification.hostname === hostname);
  } catch {
    return false;
  }
}
