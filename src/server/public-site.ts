// The public site is a landing page. Pages that belong to the hosted demo are
// hidden behind one switch (GLOSS_DEMO_ROUTES, see isDemoEnabled in config.ts);
// their code stays so the owner can bring them back.

const HIDDEN_PREFIXES = [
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
export function isHiddenDemoPath(pathname: string): boolean {
  return HIDDEN_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
