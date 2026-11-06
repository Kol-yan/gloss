import { beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "@/server/errors";

const mocks = vi.hoisted(() => ({
  cookieToken: "session-a",
  requestHeaders: new Headers(),
  authenticatedLearner: { id: "learner-a", displayName: "A", quotaProfile: "pilot" as const },
  requireLearnerFromToken: vi.fn(),
  renewSessionExpiry: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => ({ value: mocks.cookieToken }) })),
  headers: vi.fn(async () => mocks.requestHeaders),
}));

vi.mock("@/server/auth/sessions", () => ({
  getSessionCookieName: vi.fn(() => "glossy_session_3000"),
  requireLearnerFromToken: mocks.requireLearnerFromToken,
  renewSessionExpiry: mocks.renewSessionExpiry,
}));

import { requireLearner } from "@/server/auth/request";

describe("request learner fence", () => {
  beforeEach(() => {
    mocks.cookieToken = "session-a";
    mocks.requestHeaders = new Headers({ host: "localhost:3000" });
    mocks.requireLearnerFromToken.mockReset().mockReturnValue(mocks.authenticatedLearner);
    mocks.renewSessionExpiry.mockReset();
  });

  it("rejects a learner fence that does not match the cookie-authenticated learner", async () => {
    mocks.requestHeaders = new Headers({
      host: "localhost:3000",
      "x-gloss-learner": "learner-b",
    });

    await expect(requireLearner()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(mocks.requireLearnerFromToken).toHaveBeenCalledWith("session-a");
  });

  it("accepts a matching learner fence", async () => {
    mocks.requestHeaders = new Headers({
      host: "localhost:3000",
      "x-gloss-learner": "learner-a",
    });

    await expect(requireLearner()).resolves.toEqual(mocks.authenticatedLearner);
  });

  it("keeps legacy callers without the optional learner fence compatible", async () => {
    await expect(requireLearner()).resolves.toEqual(mocks.authenticatedLearner);
  });
});
