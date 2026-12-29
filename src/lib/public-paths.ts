// Pages of the app itself. The Mac app's engine and a copy run from source
// serve them; the public site does not (see servesApp in server/config.ts).
// Everything else, including a mistyped address, is public.
const APP_PREFIXES = [
  "/onboarding",
  "/editor",
  "/practice",
  "/words",
  "/expressions",
  "/settings",
  "/dev",
] as const;

export function isAppPath(pathname: string): boolean {
  return APP_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

// Pages of the public site, 404 pages included. None of them needs a session or links into the app.
export function isPublicPath(pathname: string): boolean {
  return !isAppPath(pathname);
}
