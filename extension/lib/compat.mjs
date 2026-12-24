// Whether this extension and the server it is connected to still work
// together. Released copies cannot be changed later, so a mismatch has to be
// explained by the copy itself.

// The range of server contracts (GLOSS_API_VERSION) this extension understands.
export const SUPPORTED_API = Object.freeze({ min: 1, max: 1 });

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:\.\d+)?(?:-([0-9A-Za-z.-]+))?$/;

// Semantic version order: 0.2.0-alpha.3 < 0.2.0-beta.1 < 0.2.0. The fourth
// number of a browser version is a build number and does not count. NaN when
// one of the two is not a version.
export function compareVersions(left, right) {
  const a = VERSION.exec(String(left));
  const b = VERSION.exec(String(right));
  if (!a || !b) return Number.NaN;
  for (const part of [1, 2, 3]) {
    if (Number(a[part]) !== Number(b[part])) return Math.sign(Number(a[part]) - Number(b[part]));
  }
  if (!a[4] || !b[4]) return a[4] ? -1 : b[4] ? 1 : 0;
  const x = a[4].split(".");
  const y = b[4].split(".");
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    if (x[index] === undefined || y[index] === undefined) return x[index] === undefined ? -1 : 1;
    if (x[index] === y[index]) continue;
    const numeric = [x[index], y[index]].map((part) => /^\d+$/.test(part));
    if (numeric[0] && numeric[1]) return Math.sign(Number(x[index]) - Number(y[index]));
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return x[index] < y[index] ? -1 : 1;
  }
  return 0;
}

// Reads GET /api/meta. Returns "server" or "client", whichever must be updated,
// or null when they fit. An answer that is missing or unreadable comes from a
// server older than this check, which works with the first contract.
export function outdatedSide(meta, clientVersion, kind = "extension") {
  const api = meta?.api;
  if (!Number.isSafeInteger(api)) return null;
  if (api < SUPPORTED_API.min) return "server";
  if (api > SUPPORTED_API.max) return "client";
  return compareVersions(clientVersion, meta.minClient?.[kind]) < 0 ? "client" : null;
}

// What to tell the person, by the error codes of lib/api.mjs.
export const UPDATE_MESSAGES = Object.freeze({
  update_extension: "Update the gloss extension",
  update_app: "Update gloss for Mac",
  update_server: "Update your gloss server",
  mac_unlinked: "This browser can't connect to gloss for Mac. Use Chrome, Edge, Brave, Arc, Dia, Vivaldi or Firefox.",
});

// The full version, such as 0.1.0-alpha.1. Firefox manifests cannot carry it, so
// the package build writes it into the background script.
export function extensionVersion(manifest) {
  return globalThis.__GLOSS_EXTENSION_VERSION__ ?? manifest?.version_name ?? manifest?.version ?? "";
}

// The version a person sees. Firefox has no `version_name`, only numbers.
export function displayVersion(manifest) {
  return `gloss ${manifest?.version_name ?? manifest?.version ?? ""}`.trim();
}
