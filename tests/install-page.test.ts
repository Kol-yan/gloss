import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import InstallPage from "@/app/install/page";
import NotReadyPage from "@/app/download/not-ready/[product]/page";

describe("install page", () => {
  const html = renderToStaticMarkup(createElement(InstallPage));

  it("gives the Mac steps, the quarantine command and both permissions", () => {
    expect(html).toContain("xattr -dr com.apple.quarantine /Applications/gloss.app");
    expect(html).toContain("Open Anyway");
    expect(html).toContain("<strong>Accessibility</strong>");
    expect(html).toContain("<strong>Microphone</strong>");
    expect(html).toContain('href="/download/mac"');
  });

  it("gives the extension steps for loading it by hand", () => {
    expect(html).toContain("chrome://extensions");
    expect(html).toContain("Developer mode");
    expect(html).toContain("Load unpacked");
    expect(html).toContain('href="/download/extension"');
    expect(html).toContain("Firefox: coming soon");
  });

  it("links nowhere into the hosted demo", () => {
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
  });
});

describe("not-ready page", () => {
  it("says how to get each product now", async () => {
    const mac = renderToStaticMarkup(await NotReadyPage({ params: Promise.resolve({ product: "mac" }) }));
    expect(mac).toContain("The Mac app download is not ready yet");
    expect(mac).toContain("desktop/README.md");
    const extension = renderToStaticMarkup(await NotReadyPage({ params: Promise.resolve({ product: "extension" }) }));
    expect(extension).toContain("The extension download is not ready yet");
    expect(extension).toContain("#browser-extension");
  });
});
