import { describe, expect, it } from "vitest";
import { ConfigError, isEmbeddedLocalModeActive, isLocalSignInActive, loadConfig } from "@/server/config";

describe("loadConfig", () => {
  it("applies defaults for an empty environment", () => {
    const config = loadConfig({});
    expect(config.aiEnabled).toBe(true);
    expect(config.databasePath).toBe("./data/glossy.db");
    expect(config.publicUrl).toBe("http://localhost:3000");
    expect(config.localSignIn).toBe(false);
    expect(loadConfig({ NODE_ENV: "development" }).localSignIn).toBe(true);
    expect(loadConfig({ NODE_ENV: "development", GLOSS_LOCAL_GUEST_ACCESS: "false" }).localSignIn).toBe(false);
    expect(loadConfig({ NODE_ENV: "production" }).localSignIn).toBe(false);
    expect(config.embeddedLocalMode).toBe(false);
    expect(config.meta.apiKey).toBeUndefined();
    expect(config.modelMaxInputChars).toBe(100_000);
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({ META_API_KEY: "", AI_ENABLED: "", GLOSSY_DATABASE_PATH: " " });
    expect(config.meta.apiKey).toBeUndefined();
    expect(config.aiEnabled).toBe(true);
  });

  it("parses flags and URLs", () => {
    const config = loadConfig({
      AI_ENABLED: "false",
      GLOSSY_PUBLIC_URL: "https://glossy.example/",
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      META_API_BASE_URL: "https://api.example/v1/",
    });
    expect(config.aiEnabled).toBe(false);
    expect(config.publicUrl).toBe("https://glossy.example");
    expect(config.localSignIn).toBe(true);
    expect(config.meta.baseUrl).toBe("https://api.example/v1");
  });

  it("rejects bad values without echoing them", () => {
    expect(() => loadConfig({ AI_ENABLED: "maybe" })).toThrow(/AI_ENABLED/);
    expect(() => loadConfig({ GLOSS_LOCAL_GUEST_ACCESS: "maybe" })).toThrow(/GLOSS_LOCAL_GUEST_ACCESS/);
    try {
      loadConfig({ GLOSSY_PUBLIC_URL: "not-a-secret-url" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain("GLOSSY_PUBLIC_URL");
      expect((error as Error).message).not.toContain("not-a-secret-url");
    }
  });

  it("fails closed on malformed limits", () => {
    for (const env of [
      { MODEL_MAX_INPUT_CHARS: "100001" },
    ]) expect(() => loadConfig(env)).toThrow(ConfigError);
  });
});

describe("fast-tier configuration", () => {
  it("defaults to gpt-oss-120b without prices", () => {
    expect(loadConfig({}).openRouter).toEqual({
      apiKey: undefined,
      fastModel: "openai/gpt-oss-120b",
      fastPriceInUsdPerM: undefined,
      fastPriceOutUsdPerM: undefined,
    });
  });

  it("reads the model, its prices and the key", () => {
    const { openRouter } = loadConfig({
      OPENROUTER_API_KEY: "key",
      OPENROUTER_FAST_MODEL: "@preset/gpt-oss-120b-balanced",
      OPENROUTER_FAST_PRICE_IN_PER_M: "0.35",
      OPENROUTER_FAST_PRICE_OUT_PER_M: "0.95",
    });
    expect(openRouter).toEqual({
      apiKey: "key",
      fastModel: "@preset/gpt-oss-120b-balanced",
      fastPriceInUsdPerM: 0.35,
      fastPriceOutUsdPerM: 0.95,
    });
  });

  it("reads the legacy proofreading model name as an alias, and prefers the new name", () => {
    const alias = "@preset/gpt-oss-120b-balanced";
    expect(loadConfig({ OPENROUTER_PROOFREAD_MODEL: alias }).openRouter.fastModel).toBe(alias);
    expect(loadConfig({ OPENROUTER_PROOFREAD_MODEL: alias, OPENROUTER_FAST_MODEL: "vendor/model:floor" }).openRouter.fastModel)
      .toBe("vendor/model:floor");
    expect(loadConfig({ OPENROUTER_PROOFREAD_MODEL: alias, OPENROUTER_FAST_MODEL: " " }).openRouter.fastModel).toBe(alias);
    expect(loadConfig({ OPENROUTER_PROOFREAD_MODEL: "", OPENROUTER_FAST_MODEL: "" }).openRouter.fastModel).toBe("openai/gpt-oss-120b");
  });

  it("rejects prices that would remove the cost bound, and odd model ids, without echoing values", () => {
    for (const value of ["0", "-1", "abc", "Infinity", "1001"]) {
      expect(() => loadConfig({ OPENROUTER_FAST_PRICE_IN_PER_M: value })).toThrow(/OPENROUTER_FAST_PRICE_IN_PER_M/);
      expect(() => loadConfig({ OPENROUTER_FAST_PRICE_OUT_PER_M: value })).toThrow(/OPENROUTER_FAST_PRICE_OUT_PER_M/);
    }
    for (const value of ["has space", "x".repeat(201), "model\nname", "<script>"]) {
      expect(() => loadConfig({ OPENROUTER_FAST_MODEL: value })).toThrow(/OPENROUTER_FAST_MODEL/);
    }
    try {
      loadConfig({ OPENROUTER_FAST_PRICE_OUT_PER_M: "secret-looking-value" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-looking-value");
    }
  });
});

describe("where the app answers", () => {
  it("enables the sign-in of a copy run from source only for loopback URLs", () => {
    const config = loadConfig({
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:4174",
    });
    expect(isLocalSignInActive(config)).toBe(true);
    expect(isLocalSignInActive({ ...config, publicUrl: "https://example.com" })).toBe(false);
  });

  it("enables the embedded local mode only for loopback URLs", () => {
    const config = loadConfig({
      GLOSSY_EMBEDDED_LOCAL_MODE: "true",
      GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
    });
    expect(isEmbeddedLocalModeActive(config)).toBe(true);
    expect(isEmbeddedLocalModeActive({ ...config, publicUrl: "https://example.com" })).toBe(false);
  });
});
