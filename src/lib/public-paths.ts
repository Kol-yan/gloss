// Pages of the hosted demo. They are hidden on a public site (see isDemoEnabled in
// server/config.ts) and everything else, including a mistyped address, is public.
const DEMO_PREFIXES = [
  "/onboarding",
  "/editor",
  "/practice",
  "/words",
  "/expressions",
  "/settings",
  "/join",
  "/dev",
] as const;

// Page routes only. API routes keep working for the extension and the desktop app.
export function isDemoPath(pathname: string): boolean {
  return DEMO_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

// Pages of the public site, 404 pages included. None of them needs a session or links into the demo.
export function isPublicPath(pathname: string): boolean {
  return !isDemoPath(pathname);
}
