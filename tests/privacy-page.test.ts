import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage, { metadata } from "@/app/privacy/page";
import { startsNoSession } from "@/components/invite-required";

describe("privacy page", () => {
  const html = renderToStaticMarkup(createElement(PrivacyPage));

  it("covers the website, the extension and the desktop app", () => {
    expect(metadata.title).toBe("Privacy");
    for (const heading of ["In short", "Website", "Mac app", "Browser extension", "What a gloss server keeps", "Your choices"]) {
      expect(html).toContain(`>${heading}</h2>`);
    }
  });

  it("states what the code proves about keys, audio and retention", () => {
    expect(html).toContain("no sign-in, sets no cookies");
    expect(html).toContain("kept in the macOS Keychain");
    expect(html).toContain("It is not written to disk");
    expect(html).toContain("erased after 24 hours");
    expect(html).toContain("github.com/Kol-yan/gloss/issues");
  });

  it("makes no claim about the hosted demo and links nowhere into it", () => {
    expect(html).not.toMatch(/guest workspace|Free guest access|glossy_session|Turnstile/);
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
  });

  it("does not start a guest workspace for a reader of the policy", () => {
    expect(startsNoSession("/privacy")).toBe(true);
    expect(startsNoSession("/join/abc")).toBe(true);
    expect(startsNoSession("/")).toBe(true);
    expect(startsNoSession("/install")).toBe(true);
    expect(startsNoSession("/download/not-ready/mac")).toBe(true);
    expect(startsNoSession("/editor")).toBe(false);
  });
});
