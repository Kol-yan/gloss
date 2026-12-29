import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LocalDesktopPanel } from "@/components/workspace-access";
import { AccessFallbackBody } from "@/features/api/access-gate";

vi.mock("next/navigation", () => ({ usePathname: () => "/words", useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

const render = (props: { unavailable: boolean; localDesktop?: boolean }) =>
  renderToStaticMarkup(createElement(AccessFallbackBody, props));

describe("a page opened without a session", () => {
  it("waits while the browser starts one", () => {
    expect(render({ unavailable: false })).toContain("Getting your workspace ready.");
  });

  it("says so and leads to Settings when no session could be started", () => {
    const html = render({ unavailable: true });
    expect(html).toContain("Your workspace is not ready yet.");
    expect(html).toContain('href="/settings"');
  });

  it("explains the app sign-in path for a bare local address instead of asking for a key", () => {
    const html = renderToStaticMarkup(createElement(LocalDesktopPanel));
    expect(html).toContain("Open this page from the gloss app");
    expect(html).toContain("go to General and choose");
    expect(html).not.toContain("Chrome");
    expect(html).toContain("Copy link");
    expect(html).toContain("No provider key is needed here");
    expect(html).toContain('href="gloss://settings/general"');
    expect(html).not.toContain("make that browser the default");
    expect(render({ unavailable: true, localDesktop: true })).toBe(html);
  });
});
