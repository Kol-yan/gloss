import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandName } from "@/components/brand";

export const metadata: Metadata = {
  title: "Privacy",
  description: "What the gloss website, browser extension and desktop app send, keep and never do with your text.",
};

const UPDATED = "25 December 2026";
const ISSUES = "https://github.com/Kol-yan/gloss/issues";

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-xl font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function List({ children }: { children: ReactNode }) {
  return <ul className="flex list-disc flex-col gap-1.5 pl-5">{children}</ul>;
}

// Every claim below is backed by code; the map is in extension/store/data-disclosure.md,
// desktop/README.md and ARCHITECTURE.md. Change a claim only together with the code.
export default function PrivacyPage() {
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-7 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <header className="flex flex-col gap-2">
        <p className="eyebrow">Privacy</p>
        <h1 className="text-3xl font-semibold tracking-tight">Your text, your words</h1>
        <p className="text-ink-muted">
          What the <BrandName /> website, the Mac app and the browser extension do with your data. Last updated {UPDATED}.
        </p>
      </header>

      <Section id="short" title="In short">
        <List>
          <li>The website has no sign-in, sets no cookies and uses no tracking or analytics tools.</li>
          <li>Grammar and punctuation checks run on your device.</li>
          <li>Text goes to an AI model provider only for the checks that need one, and only to the provider you chose.</li>
          <li>We do not sell your data or show ads.</li>
        </List>
      </Section>

      <Section id="website" title="Website">
        <p>
          The pages at gloss.li are plain pages. The download buttons ask GitHub for the newest release from our server and
          send you to GitHub to download it; GitHub&apos;s privacy policy applies from there.
        </p>
      </Section>

      <Section id="app" title="Mac app">
        <List>
          <li>The app runs its own gloss engine on your computer. It accepts only requests from your computer and keeps
            your words and progress in the app&apos;s data folder.</li>
          <li><strong>Check as I type</strong> sends the text of the field you are typing in to that engine after a pause.
            The check shortcut sends the text you selected.</li>
          <li>Checks that use an AI model go from the engine straight to the provider you set up, with your own key.
            They receive only the text or audio needed for that request.</li>
          <li>A sentence that looks like it has an access key or a card number is not sent to an AI model. gloss knows
            common formats and may miss some. It does not check the audio of dictation, so a number you say aloud goes to
            the speech provider. You can turn this off in Settings, General, Advanced.</li>
          <li>Each provider has its own rules for keeping text. The window where you add its key says what the provider
            states and links to its policy. For OpenRouter you can ask for services that do not store your text; some
            may still keep text flagged as unsafe.</li>
          <li>Your provider keys are kept in the macOS Keychain, not in files and not on any gloss server.</li>
          <li>Dictation records only while you hold the key or until you stop it. The audio stays in memory, goes to the
            engine on your computer as a WAV file and from there to the speech provider you chose. It is not written to disk.</li>
          <li>Before an update changes how your data is stored, the app copies it in the same folder and keeps the last
            three copies. They hold your words, progress and settings, and the short phrases of your grammar rules, but not
            the text of your checks, the sentences you corrected or your keys. A word you delete stays in the copies made
            before that.</li>
          <li>Once a day the app asks GitHub if there is a newer version. The request says nothing about you or your
            texts, but GitHub sees your network address. You can turn this off in Settings, General.</li>
          <li>To read a selection or paste a fix, the app may use the clipboard for a moment and then puts your previous
            clipboard back.</li>
          <li>It asks for Accessibility (to read the selection, paste the fix and notice the dictation key) and Microphone
            (for dictation).</li>
        </List>
      </Section>

      <Section id="extension" title="Browser extension">
        <List>
          <li>Grammar and punctuation checks run inside the extension. They make no network request.</li>
          <li>Other checks can send eligible text after you pause typing. With the default or a loopback
            address, the extension looks for the Mac app first. If it cannot find the app, requests can
            go to the saved server address, which defaults to gloss.li. Page addresses and titles are not sent.</li>
          <li>The extension skips a field when its name, id, aria-label, placeholder or label marks it as a password,
            token, secret, API key, one-time or verification code, card number, CVV, IBAN, SSN or PIN. Search
            boxes and fields for a number, a link or an address are left out too. It also skips a field with any autocomplete hint other than on or off
            (names and emails, for example), read-only and disabled fields, fields that carry a data-gloss, data-gramm or
            data-enable-grammarly opt-out, and every input that is not plain text, such as email, number or search.
            A plain text input with spellcheck off is skipped too; a text area or an editable block with spellcheck off is not.</li>
          <li><strong>Add to My words</strong> sends the word or phrase you selected and, when available,
            the surrounding sentence (up to 200 characters). The server can save that sentence with the
            word and send both to a model provider to suggest a meaning. A sentence that looks like it has a key or a
            card number is left out. Apply and Dismiss send your choice.</li>
          <li>The extension stores only its settings, your dictionary and coded marks of dismissed on-device suggestions
            on your device. With gloss for Mac the dictionary is one list with the app: the words go to gloss on the same Mac,
            and never to a website, another server or a model provider. The settings are the server address, whether checks are on and the sites where you turned
            them off. The marks do not contain your words.</li>
          <li><strong>Check with gloss</strong> puts the selected text in the address of a new tab, so your browser
            history may keep it.</li>
        </List>
      </Section>

      <Section id="server" title="What a gloss server keeps">
        <p>
          This applies to the engine inside the Mac app and to any server you run yourself. Other operators decide for
          themselves what their server keeps.
        </p>
        <List>
          <li>For each writing check: a hash and the length of the text, the model used, the time and cost,
            whether it came from the website, the extension or the Mac app, and each suggestion with your choice to apply
            or dismiss it.</li>
          <li>The Mac app and the extension also tell the server their version and the system or browser they run in. The
            server does not save that.</li>
          <li>The readable text of a suggestion (the original fragment, the replacement and the reason) is erased after 24 hours.</li>
          <li>A separate encrypted cache can reuse sentence check results for up to seven days.
            Expired entries are removed during cleanup.</li>
          <li>Your words and phrases, their meanings and your practice progress stay until you delete them.</li>
          <li>A guest session lasts 365 days. To limit new guest sessions, a server keeps a one-way hash of the
            visitor&apos;s network address and the time.</li>
        </List>
      </Section>

      <Section id="choices" title="Your choices">
        <List>
          <li>Turn checks off for one site in the extension popup, or everywhere in its settings or the app&apos;s settings.</li>
          <li>Remove a provider key in the app&apos;s settings at any time.</li>
          <li>Delete the saved text of your checks with Forget my texts, or remove the app&apos;s data folder to delete everything it holds.</li>
          <li>For anything else, or to have data on a gloss server we run deleted, open an issue at{" "}
            <a href={ISSUES} className="font-semibold text-accent-strong underline underline-offset-3">github.com/Kol-yan/gloss/issues</a>{" "}
            without posting any of your text.</li>
        </List>
      </Section>

      <p className="text-sm text-ink-muted">
        gloss is open source and is not meant for children under 13. If this page changes, the date above changes with it.{" "}
        <Link href="/" className="font-semibold text-accent-strong underline underline-offset-3">Back to gloss</Link>
      </p>
    </article>
  );
}
