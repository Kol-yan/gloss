// Pages of the public site. None of them needs a session or links into the demo.
export function isPublicPath(pathname: string): boolean {
  return pathname === "/privacy" || pathname === "/install" || pathname === "/download" || pathname.startsWith("/download/");
}
