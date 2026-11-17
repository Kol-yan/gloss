import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  session: null as object | null,
  refresh: vi.fn(),
  bootstrap: vi.fn(),
}));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (effect: () => void | (() => void)) => { state.effects.push(effect); },
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: state.refresh }) }));
vi.mock("@/features/api/use-access", () => ({ useAccess: () => ({ session: state.session }) }));
vi.mock("@/features/api/client", () => ({ bootstrapGuestAccess: state.bootstrap }));
import { OnboardingSignIn } from "@/features/onboarding/onboarding";
import { GuestSessionRecovery, startsNoSession } from "@/components/invite-required";

function mount() {
  state.effects = [];
  const html = renderToStaticMarkup(createElement(OnboardingSignIn));
  const cleanups = state.effects.map(effect => effect());
  return { html, cleanups };
}

describe("onboarding access", () => {
  beforeEach(() => { state.session = null; state.refresh.mockReset(); state.bootstrap.mockReset(); });
  it("requires an explicit guest-start action instead of creating a new guest during render", () => {
    state.bootstrap.mockResolvedValue({ kind: "turnstile", siteKey: "test-site" });
    const mounted = mount();
    expect(mounted.html).toContain("Your guest session isn");
    expect(mounted.html).toContain("Start over as a guest");
    expect(state.bootstrap).not.toHaveBeenCalled();
    mounted.cleanups.forEach(fn => fn?.());
  });

  it("refreshes the server onboarding gate after access publishes a session", () => {
    state.session = { learner: { id: "guest" } };
    const mounted = mount();
    expect(state.refresh).toHaveBeenCalledOnce();
    mounted.cleanups.forEach(fn => fn?.());
  });

  it("waits for an explicit guest start on onboarding and practice routes", () => {
    expect(startsNoSession("/onboarding")).toBe(true);
    expect(startsNoSession("/practice")).toBe(true);
    expect(startsNoSession("/editor")).toBe(false);
  });

  it("does not bootstrap a replacement guest before the recovery action", () => {
    const html = renderToStaticMarkup(createElement(GuestSessionRecovery));
    expect(html).toContain("Your guest session isn");
    expect(html).toContain("Start over as a guest");
    expect(state.bootstrap).not.toHaveBeenCalled();
  });
});
