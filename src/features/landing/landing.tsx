import Link from "next/link";
import { BrandLockup, BrandedText } from "@/components/brand";
import { WordLine } from "@/features/onboarding/word-line";
import { ToolIcon } from "@/features/onboarding/tool-icon";
import { buttonClasses } from "@/components/ui/button";
import { CaptureHandoff } from "./capture-handoff";
import { HeroLoop } from "./hero-loop";
import "./landing.css";

const GITHUB = "https://github.com/Kol-yan/gloss";

// Each tile shows a real gloss screen with the whole sentence inside it, never cut at an edge.
const BLOCKS = [
  { title: "Check as you write", text: "Grammar and punctuation, in any text field or app.", image: "/landing/tile-check.png", width: 721, height: 324 },
  { title: "Dictate", text: "Hold a key, speak, and clean text lands where you were typing.", image: "/landing/tile-dictate.png", width: 502, height: 193 },
  { title: "Keep your words", text: "Save words and phrases. gloss marks them again when you write.", image: "/landing/tile-words.png", width: 721, height: 335 },
] as const;

const TOOLS = [
  {
    icon: "laptop",
    title: "Mac app",
    line: "beta — dictate and check in any app",
    href: "/download/mac",
    label: "Download the Mac app",
    action: "Download",
  },
  {
    icon: "browser",
    title: "Chrome extension",
    line: "beta — checks every text field",
    href: "/download/extension",
    label: "Download the Chrome extension",
    action: "Download",
  },
  {
    icon: "highlighter",
    title: "Source code",
    line: "open source on GitHub",
    href: GITHUB,
    label: "Open the source code on GitHub",
    action: "GitHub",
  },
] as const;

// The landing page is one quiet column of type; the living word line carries the brand.
// Nothing here needs a session: every link is a download, a guide or the source code.
export function Landing({ demo = false }: { demo?: boolean }) {
  return (
    <div className="landing">
      {demo ? <CaptureHandoff /> : null}
      <section className="landing-hero" aria-labelledby="landing-headline">
        <div className="landing-inner">
          <Link href="/" className="landing-lockup" aria-label="gloss home">
            <BrandLockup />
          </Link>
          <h1 id="landing-headline">Write it right. Then make the words your own.</h1>
          <p className="landing-lede">
            <BrandedText text="gloss checks your English as you type, everywhere, and turns your everyday writing into practice." />
          </p>
          <div className="landing-actions">
            <a href="/download/mac" className={buttonClasses("primary", "md")}>Download for Mac</a>
            <a href="#tools" className={buttonClasses("quiet", "md", "landing-scroll")}>All downloads</a>
          </div>
          <p className="landing-quiet">Free grammar checks · Open source · Bring your own AI key</p>
          <p className="landing-practice">
            Short vocabulary practice: write, save the words gloss picks out, then recall them
            from memory in quick rounds. Practice runs in the local Mac app or a self-hosted
            copy — <a href="/install">see how to run gloss yourself</a>; this page is only the
            front door.
          </p>
        </div>
        <HeroLoop />
      </section>

      <section aria-labelledby="landing-about-title" className="landing-about">
        <div className="landing-inner">
          <h2 id="landing-about-title">What it does</h2>
          <ul>
            {BLOCKS.map((block) => (
              <li key={block.title}>
                <span className="landing-shot" aria-hidden="true">
                  {/* eslint-disable-next-line @next/next/no-img-element -- fixed local screens with explicit sizes */}
                  <img src={block.image} alt="" width={block.width} height={block.height} loading="lazy" decoding="async" />
                </span>
                <b>{block.title}</b>
                <span><BrandedText text={block.text} /></span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section aria-labelledby="landing-learn-title" className="landing-learn">
        <div className="landing-inner">
          <h2 id="landing-learn-title">Turn the words you know into words you use.</h2>
        </div>
        <div className="landing-river">
          <WordLine mode="welcome" />
        </div>
      </section>

      <section id="tools" aria-labelledby="landing-tools-title" className="landing-tools">
        <div className="landing-inner">
          <h2 id="landing-tools-title">Get gloss</h2>
          <ul>
            {TOOLS.map((tool) => (
              <li key={tool.title}>
                <span className="landing-tool-icon" aria-hidden="true"><ToolIcon name={tool.icon} size={16} /></span>
                <span className="landing-tool-text">
                  <b>{tool.title}</b> — {tool.line}
                </span>
                <a href={tool.href} aria-label={tool.label} className="landing-tool-link">{tool.action}</a>
              </li>
            ))}
          </ul>
          <p className="landing-install-link"><Link href="/install">How to install</Link></p>
        </div>
      </section>

      <footer className="landing-footer">
        <div className="landing-inner">
          <span><BrandedText text="Made to make your words your own." /></span>
          <span className="landing-footer-links">
            <Link href="/install">Install</Link>
            <Link href="/privacy">Privacy</Link>
            <a href={GITHUB}>GitHub</a>
          </span>
        </div>
      </footer>
    </div>
  );
}
