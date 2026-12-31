import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage, { metadata } from "@/app/privacy/page";
import { PROVIDER_CATALOG } from "@/server/models/catalog";
import { startsNoSession } from "@/components/workspace-access";

describe("privacy page", () => {
  const html = renderToStaticMarkup(createElement(PrivacyPage));

  it("covers the website, the extension and the desktop app", () => {
    expect(metadata.title).toBe("Privacy");
    for (const heading of ["In short", "Website", "Mac app", "Browser extension", "What the Mac app keeps", "Chrome Web Store user data", "Your choices"]) {
      expect(html).toContain(`>${heading}</h2>`);
    }
  });

  it("states what the code proves about keys, audio and retention", () => {
    expect(html).toContain("no sign-in, sets no cookies");
    expect(html).toContain("kept in the macOS Keychain");
    expect(html).toContain("Audio is not written to disk");
    expect(html).toContain("erased after 24 hours");
    expect(html.replace(/\s+/gu, " ")).toContain("kept encrypted until you choose Forget my texts");
    expect(html.replace(/\s+/gu, " ")).toContain("It excludes checked text, sentences you corrected, dictation transcripts and your keys.");
    expect(html.replace(/\s+/gu, " ")).toContain("original and inserted text and the editing level until you delete them");
    expect(html).toContain("whether it came from the editor, the extension or the Mac app");
    expect(html.replace(/\s+/gu, " ")).toContain("With a local model the text goes to the address of that model instead.");
    expect(html.replace(/\s+/gu, " ")).toContain("opens the editor of the Mac app, or of the address you set under Advanced");
    expect(html).toContain("The engine does not save that.");
    expect(html).toContain("surrounding sentence (up to 200 characters)");
    expect(html.replace(/\s+/gu, " ")).toContain("Without the app your text stays in the browser");
    expect(html.replace(/\s+/gu, " ")).toContain("the whole field only when you choose Check all text");
    expect(html).toContain("github.com/Kol-yan/gloss/issues");
  });

  it("names every provider in the catalog, and the speech ones apart", () => {
    const text = html.replace(/<[^>]+>/gu, "").replace(/\s+/gu, " ");
    const listed = /for text are (.+?)\. For dictation only, there are also (.+?)\./u.exec(text)!;
    const names = (list: string) => list.split(/, | and /u).sort();
    const withText = PROVIDER_CATALOG.filter((provider) => provider.chat).map((provider) => provider.name);
    expect(names(listed[1])).toEqual([...withText].sort());
    expect(names(listed[2])).toEqual(PROVIDER_CATALOG.map((provider) => provider.name).filter((name) => !withText.includes(name)).sort());
    expect(text).toContain("a model that gloss runs on your Mac");
  });

  it("says where the extension looks for the app, and follows the Limited Use rules", () => {
    const text = html.replace(/<[^>]+>/gu, "").replace(/\s+/gu, " ");
    expect(text).toContain("(127.0.0.1). That request holds none of your text.");
    expect(text).toContain("adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements");
  });

  it("names exactly what the extension skips, as the field policy decides", () => {
    expect(html).toContain("autocomplete hint other than on or off");
    expect(html).toContain("one-time or verification code");
    expect(html).toContain("every input that is not plain text");
    expect(html).toContain("name, id, aria-label, placeholder or label");
    expect(html).not.toContain("does not read the visible label text");
    expect(html).toContain("search boxes and fields for a number, a link or an address");
    expect(html).toContain("plain text inputs with spellcheck off");
    expect(html).not.toMatch(/id, label or placeholder/);
    expect(html).not.toContain("never read");
  });

  it("makes no claim about accounts or guests and links nowhere into the app", () => {
    expect(html).not.toMatch(/guest session|other operators|server you run|guest workspace|Free guest access|glossy_session|Turnstile/);
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
  });

  it("does not start a workspace for a reader of the policy", () => {
    expect(startsNoSession("/privacy")).toBe(true);
    expect(startsNoSession("/")).toBe(true);
    expect(startsNoSession("/install")).toBe(true);
    expect(startsNoSession("/download/not-ready/mac")).toBe(true);
    expect(startsNoSession("/editor")).toBe(false);
    expect(startsNoSession("/pricing")).toBe(true);
  });
});
