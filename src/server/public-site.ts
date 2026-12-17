// The public site is a landing page. Pages that belong to the hosted demo are
// hidden behind one switch (GLOSS_DEMO_ROUTES, see isDemoEnabled in config.ts);
// their code stays so the owner can bring them back.
import { isDemoPath } from "@/lib/public-paths";

export function isHiddenDemoPath(pathname: string): boolean {
  return isDemoPath(pathname);
}
