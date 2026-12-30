import Link from "next/link";
import { CaptureHandoff } from "./capture-handoff";

// Shown at "/" only when this copy is the desktop app's local engine
// (embedded local mode on a loopback address). The public gloss.li root
// stays the landing; here the learner needs the way into the app pages.
const LOCAL_LINKS = [
  { href: "/editor", label: "Editor" },
  { href: "/practice", label: "Practice" },
  { href: "/expressions", label: "My words" },
  { href: "/settings", label: "Settings" },
] as const;

export function LocalRoot() {
  return (
    <main className="landing">
      {/* "Check with gloss" in the browser extension opens this address with the text. */}
      <CaptureHandoff />
      <section className="landing-hero" aria-labelledby="local-root-title">
        <div className="landing-inner">
          <h1 id="local-root-title">gloss on this computer</h1>
          <p className="landing-lede">
            Write, save the words you meet, then practice them from memory.
          </p>
          <nav aria-label="gloss pages" className="landing-actions">
            {LOCAL_LINKS.map((link) => (
              <Link key={link.href} href={link.href} className="landing-tool-link">
                {link.label}
              </Link>
            ))}
          </nav>
        </div>
      </section>
    </main>
  );
}
