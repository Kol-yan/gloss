import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  session: null as object | null,
  refresh: vi.fn(),
  start: vi.fn(),
}));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (effect: () => void | (() => void)) => { state.effects.push(effect); },
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: state.refresh }) }));
vi.mock("@/features/api/use-access", () => ({ useAccess: () => ({ session: state.session }) }));
vi.mock("@/features/api/client", () => ({ startSession: state.start }));
import { OnboardingSignIn } from "@/features/onboarding/onboarding";
import { SessionRecovery, startsNoSession } from "@/components/workspace-access";

function mount() {
  state.effects = [];
  const html = renderToStaticMarkup(createElement(OnboardingSignIn));
  const cleanups = state.effects.map(effect => effect());
  return { html, cleanups };
}

describe("onboarding access", () => {
  beforeEach(() => { state.session = null; state.refresh.mockReset(); state.start.mockReset(); });
  it("starts a new workspace only when asked", () => {
    const mounted = mount();
    expect(mounted.html).toContain("Your workspace is not ready yet.");
    expect(mounted.html).toContain("Try again");
    expect(state.start).not.toHaveBeenCalled();
    mounted.cleanups.forEach(fn => fn?.());
  });

  it("refreshes the server onboarding gate after access publishes a session", () => {
    state.session = { learner: { id: "learner" } };
    const mounted = mount();
    expect(state.refresh).toHaveBeenCalledOnce();
    mounted.cleanups.forEach(fn => fn?.());
  });

  it("starts no session by itself on onboarding and practice", () => {
    expect(startsNoSession("/onboarding")).toBe(true);
    expect(startsNoSession("/practice")).toBe(true);
    expect(startsNoSession("/editor")).toBe(false);
  });

  it("does not replace a lost session before the learner asks", () => {
    const html = renderToStaticMarkup(createElement(SessionRecovery));
    expect(html).toContain("Your workspace is not ready yet.");
    expect(html).toContain("Try again");
    expect(state.start).not.toHaveBeenCalled();
  });
});
