import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  learner: { id: "learner-a", displayName: "A", quotaProfile: "pilot" as const },
  requireLearner: vi.fn(),
  handleGetProviderSettingsModels: vi.fn(),
}));

vi.mock("@/server/auth/request", () => ({ requireLearner: mocks.requireLearner }));
vi.mock("@/server/models/screen-handlers", () => ({
  handleGetProviderSettingsModels: mocks.handleGetProviderSettingsModels,
}));

import { GET } from "@/app/api/ai-settings/models/[provider]/[task]/[offset]/route";

describe("provider model page route", () => {
  beforeEach(() => {
    mocks.requireLearner.mockReset().mockResolvedValue(mocks.learner);
    mocks.handleGetProviderSettingsModels.mockReset();
  });

  it("forwards a path offset to the authenticated provider catalog handler", async () => {
    const response = Response.json({ status: "loaded", models: [], nextOffset: null });
    mocks.handleGetProviderSettingsModels.mockResolvedValue(response);

    const result = await GET(
      new Request("http://localhost/api/ai-settings/models/openrouter/writing/200"),
      { params: Promise.resolve({ provider: "openrouter", task: "writing", offset: "200" }) },
    );

    expect(result).toBe(response);
    expect(mocks.requireLearner).toHaveBeenCalledOnce();
    expect(mocks.handleGetProviderSettingsModels).toHaveBeenCalledWith(
      mocks.learner, "openrouter", "writing", {}, 200,
    );
  });
});
