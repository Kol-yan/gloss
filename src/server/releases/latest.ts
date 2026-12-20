// Finds the newest downloadable file of one product in the public GitHub releases.
// GitHub keeps a single "latest" release per repository, so a link cannot use
// releases/latest/download for two products: the list is read and filtered by
// tag prefix instead. No token; a timeout and a short cache keep the page fast
// and inside GitHub's anonymous rate limit.

export const REPOSITORY = "Kol-yan/gloss";
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;
const RELEASES_URL = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=30`;
const DOWNLOAD_PREFIX = `${REPOSITORY_URL}/releases/download/`;
const TIMEOUT_MS = 4_000;
const FRESH_MS = 5 * 60_000;
// After a failure the last good list may serve for a while; then the visitor sees the fallback page.
const STALE_MS = 60 * 60_000;
// A failed lookup is remembered briefly so a busy page does not hammer GitHub or wait on the timeout again.
const FAILURE_MS = 60_000;

export type Product = "mac" | "extension";

type Asset = { name?: unknown; browser_download_url?: unknown };
type Release = { tag_name?: unknown; draft?: unknown; assets?: unknown };

const PRODUCTS: Record<Product, { tagPrefix: string; pick: (names: string[]) => string | null }> = {
  mac: {
    tagPrefix: "desktop-v",
    // Apple Silicon first: it is what current Macs use.
    pick: (names) => {
      const dmgs = names.filter((name) => /\.dmg$/i.test(name));
      return dmgs.find((name) => /arm64|aarch64/i.test(name)) ?? dmgs[0] ?? null;
    },
  },
  extension: {
    tagPrefix: "extension-v",
    pick: (names) => names.find((name) => /^gloss-extension-.+\.zip$/i.test(name)) ?? null,
  },
};

export function isProduct(value: string): value is Product {
  return value === "mac" || value === "extension";
}

let cache: { at: number; releases: Release[] } | null = null;
let failedAt: number | null = null;

export function resetReleaseCache(): void {
  cache = null;
  failedAt = null;
}

async function loadReleases(now: number): Promise<Release[]> {
  if (cache && now - cache.at < FRESH_MS) return cache.releases;
  if (failedAt !== null && now - failedAt < FAILURE_MS) {
    if (cache && now - cache.at < STALE_MS) return cache.releases;
    throw new Error("github_recent_failure");
  }
  try {
    const response = await fetch(RELEASES_URL, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "gloss-site" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) throw new Error("github_status");
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new Error("github_shape");
    cache = { at: now, releases: body as Release[] };
    failedAt = null;
    return cache.releases;
  } catch (error) {
    failedAt = now;
    if (cache && now - cache.at < STALE_MS) return cache.releases;
    throw error;
  }
}

// Whether any published release exists at all, for the not-ready page link.
// False when GitHub cannot be reached, so the page never links to an empty list.
export async function hasAnyRelease(now = Date.now()): Promise<boolean> {
  try {
    const releases = await loadReleases(now);
    return releases.some((release) => release.draft !== true && typeof release.tag_name === "string");
  } catch {
    return false;
  }
}

// The download URL of the newest release of the product that has the right file,
// or null when there is none or GitHub cannot be reached.
export async function latestDownloadUrl(product: Product, now = Date.now()): Promise<string | null> {
  const { tagPrefix, pick } = PRODUCTS[product];
  let releases: Release[];
  try {
    releases = await loadReleases(now);
  } catch {
    return null;
  }
  for (const release of releases) {
    if (release.draft === true) continue;
    if (typeof release.tag_name !== "string" || !release.tag_name.startsWith(tagPrefix)) continue;
    if (!Array.isArray(release.assets)) continue;
    const assets = (release.assets as Asset[]).filter(
      (asset): asset is { name: string; browser_download_url: string } =>
        typeof asset.name === "string" && typeof asset.browser_download_url === "string",
    );
    const name = pick(assets.map((asset) => asset.name));
    const asset = assets.find((candidate) => candidate.name === name);
    // Only files of this repository's releases are ever linked.
    if (asset && asset.browser_download_url.startsWith(DOWNLOAD_PREFIX)) return asset.browser_download_url;
  }
  return null;
}
