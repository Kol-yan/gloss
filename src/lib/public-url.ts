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
  return new URL("https://gloss.li");
}
