import { describe, expect, it, vi } from "vitest";
import { errorResponse } from "@/server/http";
import { ModelHttpError } from "@/server/models/errors";

vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));

describe("a rejected provider key names the provider", () => {
  it("adds the catalog name for a known provider and nothing raw", async () => {
    const response = errorResponse(new ModelHttpError(401, 5, "groq"));
    const body = await response.json() as { error: { code: string; message: string; provider?: string } };
    expect(body.error.code).toBe("provider_key_rejected");
    expect(body.error.provider).toBe("Groq");
    expect(JSON.stringify(body)).not.toMatch(/groq\.com|HTTP 401/u);
  });

  it("leaves the name out for an unknown or custom provider and for other statuses", async () => {
    const unknown = await errorResponse(new ModelHttpError(403, 5, "custom")).json() as { error: { provider?: string } };
    expect(unknown.error.provider).toBeUndefined();
    const none = await errorResponse(new ModelHttpError(401, 5)).json() as { error: { provider?: string } };
    expect(none.error.provider).toBeUndefined();
    const unavailable = await errorResponse(new ModelHttpError(502, 5, "groq")).json() as { error: { code: string; provider?: string } };
    expect(unavailable.error.code).toBe("model_unavailable");
    expect(unavailable.error.provider).toBeUndefined();
  });
});
