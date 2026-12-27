/** The public site. OpenRouter names the app behind a request, and shows its icon, by this
 * address; a copy on localhost or a Mac has no address of its own that would show gloss. */
export const PRODUCT_SITE = "https://gloss.li";

/** Absolute base so og:image and twitter:image resolve to the public site, not localhost. */
export function resolveMetadataBase(env: string | undefined = process.env.GLOSSY_PUBLIC_URL): URL {
  const raw = env?.trim();
  if (raw) {
    try {
      return new URL(raw);
    } catch {
      // fall through to the default
    }
  }
  return new URL(PRODUCT_SITE);
}
