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

function Command({ children }: { children: string }) {
  return <pre className="whitespace-pre-wrap rounded-card bg-card p-3 text-sm wrap-anywhere"><code>{children}</code></pre>;
}

// desktop/README.md has the same two commands; tests/install-page.test.ts runs them.
const REMOVE_BROWSER_FILES = `cd ~/Library/"Application Support" && rm -f {Google/Chrome,Chromium,"Microsoft Edge",BraveSoftware/Brave-Browser,"Arc/User Data","Dia/User Data",Vivaldi,Mozilla}/NativeMessagingHosts/li.gloss.desktop.json`;
const REMOVE_DATA = `rm -rf ~/Library/"Application Support"/gloss.desktop ~/Library/{Logs,Caches,WebKit}/gloss.desktop`;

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
          <li>In the window that opens, drag <BrandName /> into Applications. Then open it from your Applications folder.</li>
          <li>macOS says it could not check the app. That is expected: choose <strong>Done</strong> (<strong>Cancel</strong> on macOS 13 and 14), not Move to Trash.</li>
          <li>Open System Settings → Privacy &amp; Security, scroll down to Security and choose <strong>Open Anyway</strong>. The button stays for about an hour after you tried to open the app. Confirm, and enter your password if macOS asks.</li>
          <li>The <BrandName /> window says <strong>Let gloss work in your apps</strong>. Choose <strong>Open System Settings</strong> there and follow the steps it shows. (macOS calls this section Accessibility, or System &amp; App Protection Override from macOS 27.3.)</li>
          <li>Try it: type <q>He go to school yesterday.</q> in TextEdit and pause. A round badge with the number of fixes appears at the text; click it to see them.</li>
        </Steps>
        <p>
          <BrandName /> has no Dock icon. Its icon in the menu bar at the top of the screen opens Settings and has <strong>Quit gloss</strong>.
          These checks on your device need no key. For AI suggestions, dictation and practice, add a provider key in Settings → Providers;
          one OpenRouter key covers all three.
          Then <strong>Control+Option+G</strong> also checks any text you select.
        </p>
        <p>
          To dictate, click into a text field, hold the <strong>right Command</strong> key, speak and let go. The text appears where you were typing.
        </p>
        <p>
          No Open Anyway button? Try to open <BrandName /> again first. If it still does not show, run this once in Terminal, then open <BrandName /> again:
        </p>
        <Command>xattr -dr com.apple.quarantine /Applications/gloss.app</Command>
        <p>
          Something else does not work? Choose <strong>Help</strong> → <strong>Report a problem</strong> in the menu bar icon.
        </p>
        <p className="font-semibold">Permissions</p>
        <ul className="flex list-disc flex-col gap-1.5 pl-5">
          <li><strong>Access to your apps</strong> (Accessibility in macOS): to check text in other apps, paste the fix back and notice the dictation key. If Settings → General in <BrandName /> says <strong>Off</strong> here, choose <strong>Allow</strong> next to it.</li>
          <li><strong>Microphone</strong>: for dictation. macOS asks the first time you use it.</li>
        </ul>
      </Section>

      <Section id="extension" title={`Chrome extension (${STAGE})`}>
        <p>Until the extension is in the Chrome Web Store, you load it by hand.</p>
        <Steps>
          <li><a href="/download/extension" className={LINK}>Download the extension</a> and unzip it. Keep the folder: the browser loads the extension from it every time. To build it from source instead, follow the <a href="https://github.com/Kol-yan/gloss#browser-extension" className={LINK}>extension build steps</a>.</li>
          <li>Open <code>chrome://extensions</code>.</li>
          <li>Turn on Developer mode in the top right corner.</li>
          <li>Choose Load unpacked and select the unzipped folder.</li>
          <li>Try it: on any website, type <q>He go to school yesterday.</q> in a text field and pause. The mistake is underlined; point at it to see the fix.</li>
        </Steps>
        <p>
          AI suggestions and My words need the <BrandName /> Mac app to be running (or a <BrandName /> server you run
          yourself). Without it the extension does on-device checks only. To see if the two are connected, open the <BrandName /> icon in
          the browser toolbar, or behind the puzzle icon there: it says <strong>Connected to gloss for Mac</strong>.
        </p>
        <p className="text-ink-muted">Firefox 140 or newer: an unsigned preview you build from source — see the <a href="https://github.com/Kol-yan/gloss/blob/main/extension/README.md#known-limits" className={LINK}>known limits</a>.</p>
      </Section>

      <Section id="update" title="Update">
        <p><BrandName /> does not update itself yet. Your words, settings and keys stay when you install a new version over the old one.</p>
        <Steps>
          <li>Mac app: choose Quit gloss in its menu bar icon. Download the new version, drag it into Applications and choose Replace.</li>
          <li>Open it as you did the first time. If checks in other apps stopped, open Settings → General in <BrandName />: when <strong>Access to your apps</strong> says <strong>Off</strong>, choose <strong>Allow</strong>. When it says <strong>All apps</strong>, turn <BrandName /> off and on again in System Settings → Privacy &amp; Security (Accessibility).</li>
          <li>Extension: download it again, put the new files in the same folder and press the reload arrow on the <BrandName /> card in <code>chrome://extensions</code>.</li>
        </Steps>
      </Section>

      <Section id="remove" title="Remove">
        <Steps>
          <li>Remove the extension in <code>chrome://extensions</code> and delete its folder.</li>
          <li>Choose Quit gloss in the menu bar icon, then drag <BrandName /> from Applications to the Trash. Nothing keeps running after that.</li>
          <li>The app leaves one small file in the folder of each browser. To delete these files, run this in Terminal:</li>
        </Steps>
        <Command>{REMOVE_BROWSER_FILES}</Command>
        <p>
          Your words, settings and practice history are still on this Mac, in case you come back. To delete them for good, run this too:
        </p>
        <Command>{REMOVE_DATA}</Command>
        <p>
          Provider keys are in the macOS Keychain. To delete them, open Keychain Access, search
          for <code>com.gloss.desktop.provider-keys</code> and delete what it finds.
        </p>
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
