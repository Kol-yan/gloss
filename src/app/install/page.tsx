import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandName } from "@/components/brand";
import { GITHUB, MACOS_MINIMUM, STAGE } from "@/features/landing/facts";

export const metadata: Metadata = {
  title: "Install",
  description: "Download the gloss Mac app and browser extension, or build them from source.",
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

// The Mac app is not signed with an Apple Developer ID yet, so macOS asks for one extra
// step on first launch. The app name and permissions match desktop/README.md and
// desktop/src-tauri/Info.plist.
export default function InstallPage() {
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-9 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <header className="flex flex-col gap-2">
        <p className="eyebrow">Install</p>
        <h1 className="text-3xl font-semibold tracking-tight">Get <BrandName /></h1>
        <p>
          The download links below give you the newest version. If a part has no published
          version yet, its link says so, and you can build that part from source.
        </p>
      </header>

      <Section id="mac" title={`Mac app (${STAGE})`}>
        <p>You need macOS {MACOS_MINIMUM} or later and a Mac with Apple silicon (M1 or newer); there is no Intel build.</p>
        <p>
          The app is not signed with an Apple Developer ID yet. That takes a paid Apple developer account, and it is
          planned for the beta. Until then macOS cannot confirm who made the app, so it blocks the first launch and you
          allow it once. The <a href={GITHUB} className={LINK}>source code</a> is open.
        </p>
        <Steps>
          <li><a href="/download/mac" className={LINK}>Download the Mac app</a> and open the <code>.dmg</code> file. To build it from source instead, follow the <a href="https://github.com/Kol-yan/gloss/blob/main/desktop/README.md" className={LINK}>Mac build guide</a>.</li>
          <li>Drag <BrandName /> into Applications and open it. macOS says it cannot check the app. Close that message.</li>
          <li>Open System Settings → Privacy &amp; Security, scroll down to Security and choose <strong>Open Anyway</strong>. Confirm with your password.</li>
          <li>Local checks work at once. For AI suggestions, dictation and practice, add a provider key in Settings → Providers.</li>
        </Steps>
        <p>
          No Open Anyway button? Run this once in Terminal, then open <BrandName /> again:
        </p>
        <pre className="overflow-x-auto rounded-card bg-card p-3 text-sm"><code>xattr -dr com.apple.quarantine /Applications/gloss.app</code></pre>
        <p className="font-semibold">Permissions</p>
        <ul className="flex list-disc flex-col gap-1.5 pl-5">
          <li><strong>Accessibility</strong>: to read the text you selected, paste the fix back and notice the dictation key.</li>
          <li><strong>Microphone</strong>: for dictation. macOS asks the first time you use it.</li>
        </ul>
      </Section>

      <Section id="extension" title={`Chrome extension (${STAGE})`}>
        <p>Until the extension is in the Chrome Web Store, you load it by hand.</p>
        <Steps>
          <li><a href="/download/extension" className={LINK}>Download the extension</a> and unzip it. To build it from source instead, follow the <a href="https://github.com/Kol-yan/gloss#browser-extension" className={LINK}>extension build steps</a>.</li>
          <li>Open <code>chrome://extensions</code>.</li>
          <li>Turn on Developer mode.</li>
          <li>Choose Load unpacked and select the unzipped folder.</li>
        </Steps>
        <p>
          AI suggestions and My words need the <BrandName /> Mac app to be running (or a <BrandName /> server you run
          yourself). Without it the extension does on-device checks only.
        </p>
        <p className="text-ink-muted">Firefox 140 or newer: an unsigned preview you build from source — see the <a href="https://github.com/Kol-yan/gloss/blob/main/extension/README.md#known-limits" className={LINK}>known limits</a>.</p>
      </Section>

      <Section id="web" title="Web app">
        <p>
          The editor and practice also run on your own computer or server. Follow
          the <a href="https://github.com/Kol-yan/gloss#run-it-locally" className={LINK}>steps on GitHub</a>.
        </p>
      </Section>

      <p className="text-sm text-ink-muted">
        <Link href="/" className={LINK}>Back to gloss</Link>
      </p>
    </article>
  );
}
