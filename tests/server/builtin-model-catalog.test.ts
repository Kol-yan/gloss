import { describe, expect, it } from "vitest";
import {
  BUILTIN_MODELS,
  recommendBuiltinModels,
  type BuiltinMachine,
} from "@/server/models/builtin/catalog";
import { MODEL_DISK_RESERVE_BYTES } from "@/server/models/builtin/download";

const GIB = 1024 ** 3;
const BASE_MACHINE: BuiltinMachine = {
  platform: "darwin",
  arch: "arm64",
  macOSVersion: "14.0",
  memoryBytes: 8 * GIB,
  freeDiskBytes: 20 * GIB,
};

function model(id: string) {
  const found = BUILTIN_MODELS.find((entry) => entry.id === id);
  if (!found) throw new Error(`Missing model ${id}`);
  return found;
}

function status(result: ReturnType<typeof recommendBuiltinModels>, id: string) {
  const found = result.models.find((entry) => entry.id === id);
  if (!found) throw new Error(`Missing recommendation status ${id}`);
  return found;
}

describe("built-in model catalog", () => {
  it("pins both artifacts and records evidence from the one measured Mac", () => {
    expect(BUILTIN_MODELS.map(({ id }) => id)).toEqual(["qwen3.5-4b", "gemma-4-e2b"]);
    expect(model("qwen3.5-4b")).toMatchObject({
      name: "Qwen3.5 4B",
      label: "More thorough",
      license: "Apache-2.0",
      fileName: "Qwen3.5-4B-Q4_K_M.gguf",
      url: "https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/8d43d974efc48399cb58957ad49c8b26bf5a109c/Qwen3.5-4B-Q4_K_M.gguf",
      bytes: 3_032_091_584,
      sha256: "217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14",
      memoryBytes: 3_400_000_000,
      evidence: {
        measuredOn: { chip: "Apple M3", memoryBytes: 24 * GIB },
        runs: 3,
        requests: 435,
        correctedErrors: { count: 110, outOf: 131 },
        cleanTextsChanged: { count: 1, outOf: 28 },
        medianMs: 618,
        p95Ms: 806,
      },
    });
    expect(model("gemma-4-e2b")).toMatchObject({
      name: "Gemma 4 E2B",
      label: "Faster, lighter",
      license: "Apache-2.0",
      fileName: "gemma-4-E2B_q4_0-it.gguf",
      url: "https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/resolve/675cff42a74c774d6cb76f76d8eacb49b48c9b93/gemma-4-E2B_q4_0-it.gguf",
      bytes: 3_349_516_256,
      sha256: "fa401b55b07ee70a54c6dae3903c783a6e65064312529ea57175cb5f8dec6634",
      memoryBytes: 1_700_000_000,
      evidence: {
        measuredOn: { chip: "Apple M3", memoryBytes: 24 * GIB },
        runs: 3,
        requests: 435,
        correctedErrors: { count: 98, outOf: 131 },
        cleanTextsChanged: { count: 0, outOf: 28 },
        medianMs: 273,
        p95Ms: 373,
      },
    });
  });

  it.each([
    { machine: "M1 8 GiB", memoryBytes: 8 * GIB },
    { machine: "M1 16 GiB", memoryBytes: 16 * GIB },
    { machine: "M2 8 GiB", memoryBytes: 8 * GIB },
  ])("recommends Gemma on $machine", ({ memoryBytes }) => {
    const machine = { ...BASE_MACHINE, memoryBytes };
    const result = recommendBuiltinModels(machine);
    expect(result.supported).toBe(true);
    expect(result.recommendedId).toBe("gemma-4-e2b");
  });

  it("recommends Qwen on M3 24 GiB and M4 Pro 48 GiB machines", () => {
    for (const memoryBytes of [24 * GIB, 48 * GIB]) {
      const result = recommendBuiltinModels({ ...BASE_MACHINE, memoryBytes });
      expect(result.recommendedId).toBe("qwen3.5-4b");
      expect(result.idleMinutes).toBe(15);
    }
  });

  it("keeps Qwen available with a nonblocking warning on an 8 GiB Mac", () => {
    const result = recommendBuiltinModels(BASE_MACHINE);
    expect(result.recommendedId).toBe("gemma-4-e2b");
    expect(status(result, "qwen3.5-4b")).toMatchObject({
      canDownload: true,
      warning: "May slow down this Mac",
    });
    expect(result.idleMinutes).toBe(5);
  });

  it("warns strictly above 45 percent without disabling download", () => {
    const gemma = model("gemma-4-e2b");
    const boundary = Math.ceil(gemma.memoryBytes / 0.45);
    const at = recommendBuiltinModels({ ...BASE_MACHINE, memoryBytes: boundary });
    const below = recommendBuiltinModels({ ...BASE_MACHINE, memoryBytes: boundary - 1 });
    expect(status(at, gemma.id).warning).toBeUndefined();
    expect(status(below, gemma.id)).toMatchObject({ canDownload: true, warning: "May slow down this Mac" });
    expect(recommendBuiltinModels({ ...BASE_MACHINE, memoryBytes: 16 * GIB }).models.every((model) => !model.warning)).toBe(true);
    expect(status(recommendBuiltinModels(BASE_MACHINE, { [gemma.id]: { medianMs: 2500 } }), gemma.id).slowHere).toBeUndefined();
  });

  it("hides the catalog on Intel and macOS versions below 13.5", () => {
    for (const machine of [
      { ...BASE_MACHINE, arch: "x64" },
      { ...BASE_MACHINE, macOSVersion: "13.4.9" },
    ]) {
      expect(recommendBuiltinModels(machine)).toMatchObject({
        supported: false,
        recommendedId: null,
        models: [],
      });
    }
  });

  it("supports macOS 13.5, the declared minimum", () => {
    expect(recommendBuiltinModels({ ...BASE_MACHINE, macOSVersion: "13.5" })).toMatchObject({
      supported: true,
      recommendedId: "gemma-4-e2b",
    });
  });

  it("requires artifact bytes plus the shared disk reserve and accounts for a partial file", () => {
    const qwenBytes = model("qwen3.5-4b").bytes;
    const partialBytes = 512_000_000;
    const result = recommendBuiltinModels(
      { ...BASE_MACHINE, memoryBytes: 24 * GIB, freeDiskBytes: 0 },
      { "qwen3.5-4b": { downloadedBytes: partialBytes } },
    );
    const required = qwenBytes - partialBytes + MODEL_DISK_RESERVE_BYTES;
    expect(status(result, "qwen3.5-4b")).toMatchObject({
      canDownload: false,
      requiredDiskBytes: required,
    });
    const written = recommendBuiltinModels(
      { ...BASE_MACHINE, memoryBytes: 24 * GIB, freeDiskBytes: 0 },
      { "qwen3.5-4b": { downloadedBytes: qwenBytes } },
    );
    expect(status(written, "qwen3.5-4b")).toMatchObject({ canDownload: true, requiredDiskBytes: 0 });
  });

  it("offers a partial Gemma fallback when its remaining download fits but Qwen does not", () => {
    const gemmaDownloadedBytes = 500_000_000;
    const qwenRequired = model("qwen3.5-4b").bytes + MODEL_DISK_RESERVE_BYTES;
    const result = recommendBuiltinModels({
      ...BASE_MACHINE,
      memoryBytes: 24 * GIB,
      freeDiskBytes: qwenRequired - 1,
    }, {
      "gemma-4-e2b": { downloadedBytes: gemmaDownloadedBytes },
    });
    expect(result.recommendedId).toBe("gemma-4-e2b");
    expect(result.models).toHaveLength(2);
    expect(status(result, "qwen3.5-4b").canDownload).toBe(false);
    expect(status(result, "gemma-4-e2b").canDownload).toBe(true);
  });

  it("keeps an installed alternate eligible and otherwise returns no recommendation if neither fits", () => {
    const noDisk = { ...BASE_MACHINE, memoryBytes: 16 * GIB, freeDiskBytes: 0 };
    expect(recommendBuiltinModels(noDisk).recommendedId).toBeNull();
    const qwenFits = {
      ...noDisk,
      freeDiskBytes: model("qwen3.5-4b").bytes + MODEL_DISK_RESERVE_BYTES,
    };
    expect(recommendBuiltinModels(qwenFits).recommendedId).toBeNull();
    expect(recommendBuiltinModels(noDisk, { "qwen3.5-4b": { installed: true } })).toMatchObject({
      recommendedId: "qwen3.5-4b",
    });
  });

  it("recommends a lighter eligible model when the current preference is measured above 1.5 seconds", () => {
    const machine = { ...BASE_MACHINE, memoryBytes: 24 * GIB };
    const result = recommendBuiltinModels(machine, { "qwen3.5-4b": { medianMs: 1501 } });
    expect(result.recommendedId).toBe("gemma-4-e2b");
    expect(status(result, "qwen3.5-4b").slowHere).toBe(true);

    const atLimit = recommendBuiltinModels(machine, { "qwen3.5-4b": { medianMs: 1500 } });
    expect(status(atLimit, "qwen3.5-4b").slowHere).toBeUndefined();
    expect(atLimit.recommendedId).toBe("qwen3.5-4b");

    for (const medianMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const invalid = recommendBuiltinModels(machine, { "qwen3.5-4b": { medianMs } });
      expect(status(invalid, "qwen3.5-4b").slowHere).toBeUndefined();
      expect(invalid.recommendedId).toBe("qwen3.5-4b");
    }
  });
});
