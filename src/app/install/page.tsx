import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandName } from "@/components/brand";

export const metadata: Metadata = {
  title: "Install",
  description: "Install gloss from source, or check whether a downloadable Mac and extension preview is published yet.",
};

const LINK = "font-semibold text-accent-strong underline underline-offset-3";

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex scroll-mt-6 flex-col gap-3">
      <h2 id={`${id}-title`} className="text-xl font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="flex list-decimal flex-col gap-2 pl-5">{children}</ol>;
}

// The Mac beta is not signed with an Apple Developer ID yet, so macOS asks for one extra
// step on first launch. The app name and permissions match desktop/README.md and
// desktop/src-tauri/Info.plist.
export default function InstallPage() {
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-9 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <header className="flex flex-col gap-2">
        <p className="eyebrow">Install</p>
        <h1 className="text-3xl font-semibold tracking-tight">Get <BrandName /></h1>
        <p>
          No downloadable preview is published yet for either surface below. The verified
          route today is building from source; the download buttons show the current status
          and will link to a preview as soon as one is published.
        </p>
      </header>

      <Section id="mac" title="Mac app (beta)">
        <p>
          The beta is not signed with an Apple Developer ID yet, so macOS blocks the first launch. One extra step opens it.
        </p>
        <Steps>
          <li><a href="/download/mac" className={LINK}>Check Mac download status</a>. When a preview is published, open the <code>.dmg</code> file. Until then, build from source: <a href="https://github.com/Kol-yan/gloss/blob/main/desktop/README.md" className={LINK}>Mac build guide</a>.</li>
          <li>Drag <BrandName /> into Applications.</li>
          <li>
            Open Terminal and run this once:
            <pre className="mt-2 overflow-x-auto rounded-card bg-card p-3 text-sm"><code>xattr -dr com.apple.quarantine /Applications/gloss.app</code></pre>
          </li>
          <li>
            Or skip Terminal: open <BrandName />, then go to System Settings → Privacy &amp; Security and choose
            Open Anyway.
          </li>
          <li>Open <BrandName /> from Applications.</li>
        </Steps>
        <p className="font-semibold">Permissions</p>
        <ul className="flex list-disc flex-col gap-1.5 pl-5">
          <li><strong>Accessibility</strong>: to read the text you selected, paste the fix back and notice the dictation key.</li>
          <li><strong>Microphone</strong>: for dictation. macOS asks the first time you use it.</li>
        </ul>
      </Section>

      <Section id="extension" title="Chrome extension (beta)">
        <p>Until the extension is in the Chrome Web Store, you load it by hand.</p>
        <Steps>
          <li><a href="/download/extension" className={LINK}>Check extension download status</a>. When a preview zip is published, unzip it. Until then, build it from source: <a href="https://github.com/Kol-yan/gloss#browser-extension" className={LINK}>extension build steps</a>.</li>
          <li>Open <code>chrome://extensions</code>.</li>
          <li>Turn on Developer mode.</li>
          <li>Choose Load unpacked and select the unzipped folder.</li>
        </Steps>
        <p>
          AI suggestions and My words need the <BrandName /> Mac app to be running (or a <BrandName /> server you run
          yourself). Without it the extension does on-device checks only.
        </p>
        <p className="text-ink-muted">Firefox: an unsigned preview you build from source — see the <a href="https://github.com/Kol-yan/gloss/blob/main/extension/README.md#known-limits" className={LINK}>known limits</a>.</p>
      </Section>

      <p className="text-sm text-ink-muted">
        <Link href="/" className={LINK}>Back to gloss</Link>
      </p>
    </article>
  );
}
