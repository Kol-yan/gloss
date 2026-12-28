import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandName } from "@/components/brand";

export const metadata: Metadata = {
  title: "Privacy",
  description: "What the gloss website, browser extension and desktop app send, keep and never do with your text.",
};

const UPDATED = "27 December 2026";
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
          <li>Spelling, grammar and punctuation checks run on your device.</li>
          <li>When you use a feature that needs AI, the text it needs goes to the provider you chose.</li>
          <li>We do not sell your data or show ads.</li>
        </List>
      </Section>

      <Section id="website" title="Website">
        <p>
          gloss.li has no sign-in, sets no cookies and uses no tracking or analytics tools. Downloads come from GitHub, under
          its own privacy policy.
        </p>
      </Section>

      <Section id="app" title="Mac app">
        <List>
          <li>The app runs its own gloss engine on your computer, which accepts requests only from this computer. Your words
            and progress stay in the app&apos;s data folder.</li>
          <li><strong>Check as I type</strong> gives that engine the text of the field you are typing in. The check shortcut
            gives it the text you selected. To read a selection or paste a fix, the app may use the clipboard for a moment
            and then puts your previous clipboard back.</li>
          <li>AI checks go straight to the provider you set up, with your own key and only the text or audio they need. Keys
            are kept in the macOS Keychain.</li>
          <li>Each provider has its own rules for keeping text. The window where you add its key says what the provider
            states and links to its policy. For OpenRouter you can ask for services that do not store your text; some
            may still keep text flagged as unsafe.</li>
          <li>A sentence that looks like it has an access key or a card number is not sent to an AI model. gloss knows
            common formats and may miss some. It does not check dictated audio. The switch is <strong>Hide sensitive
            data</strong> in Settings, General, Advanced; you can turn it off there.</li>
          <li>Dictation records only while you hold the key or until you stop it. The audio stays in memory and goes to the
            speech provider you chose. Dictation editing can send the transcript and relevant dictionary spellings to your
            chosen text model. Audio is not written to disk.</li>
          <li>Before an update changes how your data is stored, the app keeps a copy in the same folder, three at most. A
            copy holds your words, progress, settings and the short phrases of your grammar rules. It excludes checked
            text, sentences you corrected, dictation transcripts and your keys. A word you delete stays in copies made
            before that.</li>
          <li>Once a day the app asks GitHub if there is a newer version. GitHub sees your network address and nothing about
            your texts. You can turn this off in Settings, General.</li>
          <li>macOS asks you for two permissions: Accessibility, to read your text, paste the fix and notice the dictation
            key, and Microphone, for dictation.</li>
        </List>
      </Section>

      <Section id="extension" title="Browser extension">
        <List>
          <li>Spelling, grammar and punctuation checks run inside the extension and make no network request.</li>
          <li>For AI and your words, the extension sends the sentences you changed after you pause typing, and the whole
            field only when you choose Check all text. They go to the Mac app, or to the saved server address, which defaults to gloss.li, if the app is not found. Page addresses and
            titles are not sent.</li>
          <li><strong>Add to My words</strong> sends the word and, when available, the surrounding sentence (up to 200
            characters). The server can save both and ask an AI model for a meaning. A sentence that looks like it has a key
            or a card number is left out.</li>
          <li><strong>Apply</strong> and <strong>Dismiss</strong> on an AI suggestion send your choice.</li>
          <li><strong>Check with gloss</strong> puts the selected text in the address of a new tab, so your browser
            history may keep it.</li>
          <li>Skipped fields: those whose name, id, aria-label, placeholder or label marks a password, token, secret, API key,
            one-time or verification code, card number, CVV, IBAN, SSN or PIN; search boxes and fields for a number, a link
            or an address; fields with an autocomplete hint other than on or off, such as names and emails; read-only and
            disabled fields; every input that is not plain text; plain text inputs with spellcheck off; and fields with a
            data-gloss, data-gramm or data-enable-grammarly opt-out.</li>
          <li>Stored on your device: the server address, whether checks are on, the sites where they are off, your dictionary
            and coded marks of dismissed suggestions, which do not contain your words. With gloss for Mac the dictionary is
            one list with the app, and the words go to gloss on the same Mac.</li>
        </List>
      </Section>

      <Section id="server" title="What a gloss server keeps">
        <p>This is the engine inside the Mac app, or a server you run. Other operators decide for themselves.</p>
        <List>
          <li>For each check: a hash and the length of the text, the model, the time and cost, whether it came from the
            website, the extension or the Mac app, and each suggestion with your choice.</li>
          <li>The readable text of a suggestion is erased after 24 hours. An encrypted cache can reuse results for up to seven
            days.</li>
          <li>With dictation history on, the Mac app keeps the original and inserted text and the editing level until you
            delete them.</li>
          <li>Your words, their meanings and your practice progress stay until you delete them.</li>
          <li>The apps also tell the server their version and system or browser. The server does not save that.</li>
          <li>A guest session lasts 365 days. To limit new ones, a server keeps a one-way hash of the visitor&apos;s network
            address and the time.</li>
        </List>
      </Section>

      <Section id="choices" title="Your choices">
        <List>
          <li>Turn checks off for one site in the extension popup, or everywhere in the settings.</li>
          <li>Remove a provider key in the app&apos;s settings.</li>
          <li>Use Forget my texts to delete saved check text, the sentences behind your corrections and dictation
            history, or remove the app&apos;s data folder to delete everything it holds.</li>
          <li>For anything else, or to have data on a gloss server we run deleted, open an issue at{" "}
            <a href={ISSUES} className="font-semibold text-accent-strong underline underline-offset-3">github.com/Kol-yan/gloss/issues</a>{" "}
            without posting any of your text.</li>
        </List>
      </Section>

      <p className="text-sm text-ink-muted">
        gloss is not meant for children under 13.{" "}
        <Link href="/" className="font-semibold text-accent-strong underline underline-offset-3">Back to gloss</Link>
      </p>
    </article>
  );
}
