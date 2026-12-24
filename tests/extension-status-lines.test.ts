import { describe, expect, it } from "vitest";
import { accountLines } from "../extension/lib/status.mjs";

describe("extension account lines", () => {
  it("does not ask for the Mac app when connected to its engine on this computer", () => {
    const lines = accountLines({ ok: true, byok: true, aiEnabled: true, origin: "http://127.0.0.1:43180" });
    expect(lines.text).toBe("Connected to gloss for Mac");
    expect(lines.note).toBe("");
  });

  it("still points a remote own-key server to the Mac app", () => {
    const lines = accountLines({ ok: true, byok: true, aiEnabled: true, origin: "https://gloss.li" });
    expect(lines.text).toBe("Connected to gloss");
    expect(lines.note).toBe("AI needs gloss for Mac.");
  });

  it("says that the Mac app is closed, and that it is coming back", () => {
    expect(accountLines({ ok: false, error: "app_closed" }).text).toBe("Not connected. Open gloss for Mac.");
    expect(accountLines({ ok: false, error: "app_closed", starting: true }).text).toBe("Reconnecting to gloss for Mac…");
  });
});
