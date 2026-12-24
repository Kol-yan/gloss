import Link from "next/link";
import { BrandLockup, BrandedText } from "@/components/brand";
import { WordLine } from "@/features/onboarding/word-line";
import { ToolIcon } from "@/features/onboarding/tool-icon";
import { buttonClasses } from "@/components/ui/button";
// The worked example below is sample text for this page only.
const EXAMPLE = {
  expression: "push back",
  meaning: "To move something to a later time.",
  situation: "Your manager wants to start the project on Monday, but your team is not ready. Ask for a later start.",
  answer: "Could we push back the start date until next Thursday?",
} as const;
import { CaptureHandoff } from "./capture-handoff";
import { GITHUB, MACOS_MINIMUM, STAGE } from "./facts";
import { HashScroll } from "./hash-scroll";
import { HeroLoop } from "./hero-loop";
import "./landing.css";

// Each tile shows a real gloss screen with the whole sentence inside it, never cut at an edge.
const BLOCKS = [
  { title: "Check as you write", text: "Grammar and punctuation, in the gloss editor, the Mac app and supported text fields.", image: "/landing/tile-check.png", width: 721, height: 324 },
  { title: "Dictate", text: "Hold a key, speak, and clean text lands where you were typing.", image: "/landing/tile-dictate.png", width: 502, height: 193 },
  { title: "Keep your words", text: "Save words and phrases. gloss marks them again when you write.", image: "/landing/tile-words.png", width: 721, height: 335 },
] as const;

const TOOLS = [
  {
    icon: "laptop",
    title: "Mac app",
    line: `${STAGE} for Apple silicon — check and dictate in other apps`,
    href: "/download/mac",
    label: "Get the Mac app",
    action: "Get",
  },
  {
    icon: "browser",
    title: "Chrome extension",
    line: `${STAGE} — checks supported text fields as you type`,
    href: "/download/extension",
    label: "Get the Chrome extension",
    action: "Get",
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
      <HashScroll />
      <section className="landing-hero" aria-labelledby="landing-headline">
        <div className="landing-inner">
          <Link href="/" className="landing-lockup" aria-label="gloss home">
            <BrandLockup />
          </Link>
          <h1 id="landing-headline">Write it right. Then make the words your own.</h1>
          <p className="landing-lede">
            <span className="landing-for">For people who write in English as a second language.</span>{" "}
            <BrandedText text="gloss checks your English as you type, in the browser and on your Mac, and turns words from your own writing into practice." />
          </p>
          {/* CSS shows one of the two: a phone or tablet cannot run the Mac app. */}
          <div className="landing-actions landing-handheld">
            <p>gloss runs on a Mac and in Chrome on a computer.</p>
            <a href={GITHUB} className={buttonClasses("primary", "md")}>See the code on GitHub</a>
          </div>
          <div className="landing-actions landing-computer">
            <Link href="/install#mac" className={buttonClasses("primary", "md")}>Get gloss for Mac</Link>
            <a href="#tools" className={buttonClasses("quiet", "md", "landing-scroll")}>All downloads</a>
          </div>
          <p className="landing-quiet">Free local grammar checks · Open source · Bring your own AI key for cloud features</p>
          <ul className="landing-needs">
            <li><b>Without a key:</b> grammar, spelling and punctuation checks on your device.</li>
            <li><b>With your own AI key in the Mac app:</b> AI suggestions, dictation and practice.</li>
            <li><b>Mac app:</b> macOS {MACOS_MINIMUM} or later, Apple silicon (M1 or newer).</li>
          </ul>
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
          <p className="landing-practice">A word you save from your own English writing comes back here: first recognize it, then recall it from a situation and use it in a sentence of your own. Practice runs in the Mac app or on <a href={`${GITHUB}#run-it-locally`}>your own computer or server</a>, with your own AI key or a local model.</p>
          <figure className="landing-example">
            <figcaption>One practice round, from a sample example</figcaption>
            <ol className="landing-example-steps">
              <li>
                <span className="landing-example-label">Saved from your writing</span>
                <p className="landing-example-word">{EXAMPLE.expression}</p>
              </li>
              <li>
                <span className="landing-example-label">Recall from a situation</span>
                <p className="landing-example-situation">{EXAMPLE.situation}</p>
                <p className="landing-example-meaning">Meaning: {EXAMPLE.meaning}</p>
              </li>
              <li>
                <span className="landing-example-label">Use it in a sentence</span>
                <p className="landing-example-answer">&ldquo;{EXAMPLE.answer}&rdquo;</p>
              </li>
            </ol>
          </figure>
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
