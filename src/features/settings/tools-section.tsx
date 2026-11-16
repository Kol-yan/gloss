import { BrandName } from "@/components/brand";
import { buttonClasses } from "@/components/ui/button";
import { ToolIcon } from "@/features/onboarding/tool-icon";

const BROWSER_EXTENSION_URL = "https://github.com/Kol-yan/gloss#browser-extension";
const DESKTOP_APP_URL = "https://github.com/Kol-yan/gloss#desktop-app";

const TOOLS = [
  {
    title: "Browser extension",
    icon: "browser" as const,
    description: "Check your writing on the sites you already use. Save a word from the page without opening this tab.",
    points: ["Writing checks on every site", "Right-click a word to add it", "Your saved words highlighted"],
    href: BROWSER_EXTENSION_URL,
    action: "Add to Chrome",
  },
  {
    title: "Desktop app",
    icon: "laptop" as const,
    description: "Keep gloss beside your work in every app on your Mac, with dictation that writes down what you say.",
    points: ["Checks in every app", "Dictation, tidied up"],
    href: DESKTOP_APP_URL,
    action: "Download for Mac",
  },
];

// The invitation lives here after onboarding, so people can install the
// companion apps whenever they are ready. Both links point to the public
// install notes, the same addresses onboarding uses.
export function ToolsSection() {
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
        {TOOLS.map((tool) => (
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
            <a
              href={tool.href}
              target="_blank"
              rel="noreferrer"
              className={buttonClasses("secondary", "sm", "mt-auto self-start")}
            >
              {tool.action}
            </a>
          </article>
        ))}
      </div>
    </section>
  );
}
