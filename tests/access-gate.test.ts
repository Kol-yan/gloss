import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AccessFallbackBody, KeyEntryPanel, LocalDesktopPanel } from "@/features/api/access-gate";
import { TURNSTILE_ACCESS_LEDE } from "@/shared/provider-key-copy";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

const props = {
  heading: "Continue with your own provider key",
  lede: "Free guest access is unavailable right now.",
  loadingLabel: "Getting your workspace ready.",
};

describe("access fallback when the free guest path is unavailable", () => {
  it("keeps the shared guest session in flight before offering a key", () => {
    const html = renderToStaticMarkup(createElement(AccessFallbackBody, { ...props, unavailable: false }));
    expect(html).toContain("Getting your workspace ready.");
    expect(html).not.toContain("Provider key");
  });

  it("shows the visitor's own provider key form instead of a dead end", () => {
    const html = renderToStaticMarkup(createElement(AccessFallbackBody, { ...props, unavailable: true }));
    // ProviderKeyForm is reused; enrollment goes through enrollByok on submit.
    expect(html).toContain("Provider key");
    expect(html).toContain("Start with my key");
    expect(html).toContain("Your key is stored only in this browser.");
    expect(html).not.toContain("Open Settings");
  });

  it("explains the app sign-in path for a bare local URL instead of asking for a browser key", () => {
    const html = renderToStaticMarkup(createElement(LocalDesktopPanel));
    expect(html).toContain("Open this page from the gloss app");
    expect(html).toContain("General → Advanced");
    expect(html).not.toContain("Chrome");
    expect(html).toContain("Copy sign-in link");
    expect(html).toContain("No provider key is needed here");
    expect(html).toContain('href="gloss://settings/general"');
    expect(html).not.toContain("make that browser the default");
    
    expect(html).not.toContain("Start with my key");
    const body = renderToStaticMarkup(createElement(AccessFallbackBody, { ...props, unavailable: true, localDesktop: true }));
    expect(body).toContain("Open this page from the gloss app");
    expect(body).not.toContain("Provider key");
  });

  it("uses the same key entry panel on every page", () => {
    const html = renderToStaticMarkup(createElement(KeyEntryPanel, {
      heading: props.heading,
      lede: props.lede,
    }));
    expect(html).toContain("Continue with your own provider key");
    expect(html).toContain("Provider key");
  });

  it("explains that configured security verification and a visitor key are both options", () => {
    const html = renderToStaticMarkup(createElement(KeyEntryPanel, {
      heading: props.heading,
      lede: TURNSTILE_ACCESS_LEDE,
    }));
    expect(html).toContain("Complete the security check to use free guest access");
    expect(html).toContain("continue with your own provider key");
  });
});
