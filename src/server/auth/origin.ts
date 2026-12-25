import { getConfig, isEmbeddedLocalModeActive, type AppConfig } from "../config";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// The changing calls of the browser extension. It is not a page of this site,
// so it is let in by its own origin, and only here: sessions, provider keys
// and settings stay with the website and the Mac app.
const EXTENSION_WRITES = [
  "/api/ai-settings/check-languages",
  "/api/ai-settings/dictionary",
  "/api/check-memory/applied",
  "/api/check-memory/dismissed",
  "/api/detect",
  "/api/expressions/capture",
  "/api/expressions/writing",
  "/api/learning",
  "/api/privacy/forget-texts",
  "/api/proofread",
  "/api/words/today",
];

function isExtensionWrite(pathname: string): boolean {
  return EXTENSION_WRITES.includes(pathname) || /^\/api\/suggestions\/[^/]+$/.test(pathname);
}

// The one check of who sends a request that changes something. `src/proxy.ts`
// runs it before every route, so a new route is covered without asking.
//
// - The website: the browser names the site itself in Origin and Sec-Fetch-Site.
// - The extension: the browser sets its origin; no page can claim one.
// - The Mac app: its own HTTP client sends no Sec-Fetch-Site and either no
//   Origin or this server's. No browser request looks like that from elsewhere.
export function isAllowedSender(request: Request): boolean {
  if (READ_METHODS.has(request.method)) return true;
  const origin = request.headers.get("origin");
  if (origin !== null && isBrowserExtensionOrigin(origin)) return isExtensionWrite(new URL(request.url).pathname);
  return isSameOriginPost(request);
}

// Is this POST a same-origin request from our own page? An invite is redeemed
// by a form POST, which makes it a login-CSRF target: without a check, any
// site could sign a visitor into an account the attacker controls (an invite
// they hold) and then read what the visitor writes there.
//
// Browsers label the request's relationship to the page in `Sec-Fetch-Site`
// and send `Origin` on form POSTs. `Sec-Fetch-Site` may be absent (old
// browsers, scripts), but when present it must say same-origin. When `Origin`
// is present it must be one of this server's own origins.
export function isSameOriginPost(request: Request): boolean {
  const config = getConfig();
  if (isEmbeddedLocalModeActive(config)) {
    if (!isEmbeddedLocalRequestAllowed(request, config)) return false;
    const site = request.headers.get("sec-fetch-site");
    return site === null || site === "same-origin";
  }

  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;

  const origin = request.headers.get("origin");
  if (origin === null) return true;
  // A page with a no-referrer policy (the invite page keeps its token out of
  // Referer) makes the browser send `Origin: null` on its own form POST. Pages
  // cannot set Sec-Fetch-Site, so "same-origin" vouches for that opaque origin.
  if (origin === "null") return site === "same-origin";
  return ownOrigins(request, config).has(origin);
}

// Embedded requests can come through only the engine's configured loopback
// origin. Forwarded host headers never select an origin in this mode.
export function isEmbeddedLocalRequestAllowed(request: Request, config: AppConfig = getConfig()): boolean {
  if (!isEmbeddedLocalModeActive(config)) return false;
  try {
    const configured = new URL(config.publicUrl);
    const port = configured.port || (configured.protocol === "https:" ? "443" : "80");
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const host = request.headers.get("host")?.trim().toLowerCase();
    const forwardedHost = request.headers.get("x-forwarded-host")?.trim().toLowerCase();
    if (!host || !allowedHosts.has(host) || (forwardedHost !== undefined && forwardedHost !== host)) return false;

    const origin = request.headers.get("origin");
    if (origin === null) return true;
    return origin === `http://127.0.0.1:${port}`
      || origin === `http://localhost:${port}`
      || isBrowserExtensionOrigin(origin);
  } catch {
    return false;
  }
}

function isBrowserExtensionOrigin(value: string): boolean {
  try {
    const origin = new URL(value);
    return (origin.protocol === "chrome-extension:" || origin.protocol === "moz-extension:")
      && Boolean(origin.hostname)
      && origin.username === ""
      && origin.password === ""
      && (origin.pathname === "" || origin.pathname === "/")
      && origin.search === ""
      && origin.hash === "";
  } catch {
    return false;
  }
}

// The origins this server answers on. Behind a proxy the URL Next sees can
// differ from the one the browser used (scheme, host), so the forwarded
// headers and the configured public URL count too. A cross-site page cannot
// forge `Origin`, so trusting these headers does not weaken the check.
function ownOrigins(request: Request, config = getConfig()): Set<string> {
  const origins = new Set<string>();
  const url = new URL(request.url);
  origins.add(url.origin);

  const first = (name: string) => request.headers.get(name)?.split(",")[0]?.trim() || null;
  const host = first("x-forwarded-host") ?? request.headers.get("host");
  const proto = first("x-forwarded-proto") ?? url.protocol.replace(":", "");
  if (host) origins.add(`${proto}://${host}`);

  try {
    origins.add(new URL(config.publicUrl).origin);
  } catch {
    // An unusable configuration still leaves the request's own origin.
  }
  return origins;
}
