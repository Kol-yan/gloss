import type { Metadata } from "next";
import type { ReactNode } from "react";
import { BrandName } from "@/components/brand";
import { buttonClasses } from "@/components/ui/button";
import { HELP, MACOS_MINIMUM } from "@/features/landing/facts";

export const metadata: Metadata = {
  title: "Install",
  description: "Download the gloss Mac app and the Chrome extension.",
};

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex scroll-mt-6 flex-col items-start gap-3">
      <h2 id={`${id}-title`} className="text-xl font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

// Only what a person cannot guess. The app shows the rest itself, and everything
// for later (updates, removal, problems) is in docs/help.md.
export default function InstallPage() {
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-10 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <h1 className="text-3xl font-semibold tracking-tight">Get <BrandName /></h1>

      <Section id="mac" title="Mac app">
        <a href="/download/mac" className={buttonClasses("primary")}>Download for Mac</a>
        <p className="text-ink-muted">macOS {MACOS_MINIMUM} or later, Apple silicon</p>
        <p>
          macOS blocks the first launch. Choose <strong>Done</strong> (<strong>Cancel</strong> on macOS 13 and 14), then go to System Settings → Privacy &amp; Security and choose <strong className="whitespace-nowrap">Open Anyway</strong> at the bottom.
        </p>
      </Section>

      <Section id="extension" title="Chrome extension">
        <a href="/download/extension" className={buttonClasses("secondary")}>Download for Chrome</a>
        <ol className="flex list-decimal flex-col gap-1.5 pl-5">
          <li>Unzip the file and keep the folder.</li>
          <li>Open <code>chrome://extensions</code> and turn on <strong>Developer mode</strong>.</li>
          <li>Choose <strong>Load unpacked</strong> and select the folder.</li>
        </ol>
      </Section>

      <p className="text-sm">
        <a href={HELP} className="text-ink-muted underline underline-offset-3 hover:text-ink">Updating, removing, troubleshooting</a>
      </p>
    </article>
  );
}
