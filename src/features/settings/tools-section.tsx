"use client";

import { BrandName } from "@/components/brand";
import { buttonClasses } from "@/components/ui/button";
import { useAccess } from "@/features/api/use-access";
import { ToolIcon } from "@/features/onboarding/tool-icon";

const BROWSER_EXTENSION_URL = "https://github.com/Kol-yan/gloss#browser-extension";
const DESKTOP_APP_URL = "https://github.com/Kol-yan/gloss#desktop-app";

type ToolCard = {
  title: string;
  icon: "browser" | "laptop";
  description: string;
  points: string[];
  href: string;
  action: string;
  // Set only on a positive server signal that the tool is already in use.
  // Absence of a signal never becomes a "not installed" claim or status.
  inUseNote: string | null;
};

// The invitation lives here after onboarding, so people can install the
// companion apps whenever they are ready. Both links point to the public
// install notes, the same addresses onboarding uses. A tool that a reliable
// signal shows is already in use (the extension has recorded a check for this
// learner) gets a status line instead of a download prompt; with no signal the
// download link stays, without asserting the tool is missing. Inside the Mac
// app the whole block is left out.
export function ToolsSection() {
  const { session } = useAccess();
  // Inside the Mac app nobody is sent to install it. The page leaves the block
  // out on the server; this covers a session that says so later.
  if (session?.localDesktop) return null;
  const tools: ToolCard[] = [
    {
      title: "Browser extension",
      icon: "browser",
      description: "Check your writing on the sites you already use. Save a word from the page without opening this tab.",
      points: ["Writing checks on every site", "Right-click a word to add it", "Your saved words highlighted"],
      href: BROWSER_EXTENSION_URL,
      action: "Add to Chrome",
      inUseNote: session?.extensionUsed ? "Your extension has checked writing for this workspace." : null,
    },
    {
      title: "Desktop app",
      icon: "laptop",
      description: "Keep gloss beside your work in every app on your Mac, with dictation that writes down what you say.",
      points: ["Checks in every app", "Dictation with your own key"],
      href: DESKTOP_APP_URL,
      action: "Download for Mac",
      inUseNote: null,
    },
  ];
  return (
    <section id="tools" aria-labelledby="tools-title" className="mx-auto flex w-full min-w-0 max-w-xl scroll-mt-24 flex-col gap-4">
      <header className="flex flex-col gap-1">
        <p className="eyebrow">Tools</p>
        <h2 id="tools-title" className="text-2xl font-semibold tracking-tight">Keep <BrandName /> close</h2>
        <p className="text-sm leading-relaxed text-ink-muted">
          Two small apps bring <BrandName /> to the places you write. They use the same workspace, so your words
          and practice stay in step.
        </p>
      </header>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {tools.map((tool) => (
          <article
            key={tool.title}
            className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-card p-5 shadow-card"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-tile bg-accent-soft text-accent">
                <ToolIcon name={tool.icon} size={22} />
              </span>
              <h3 className="min-w-0 text-base font-semibold leading-snug">{tool.title}</h3>
            </div>
            <p className="text-sm leading-relaxed text-ink-muted">{tool.description}</p>
            <ul className="flex flex-col gap-1.5 text-sm leading-snug text-ink-muted">
              {tool.points.map((point) => (
                <li key={point} className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 shrink-0 text-accent"><ToolIcon name="check" size={14} /></span>
                  <span className="min-w-0">{point}</span>
                </li>
              ))}
            </ul>
            {tool.inUseNote ? (
              <p className="mt-auto self-start text-sm font-semibold text-ink" role="status">{tool.inUseNote}</p>
            ) : (
              <a
                href={tool.href}
                target="_blank"
                rel="noreferrer"
                className={buttonClasses("secondary", "sm", "mt-auto self-start")}
              >
                {tool.action}
              </a>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
