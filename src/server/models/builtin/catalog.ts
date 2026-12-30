import { BUILTIN_PROVIDER } from "@/shared/ai-settings";
import { MODEL_DISK_RESERVE_BYTES, type ModelArtifact } from "./download";

const GIB = 1024 ** 3;
const QWEN_ID = "qwen3.5-4b";
const GEMMA_ID = "gemma-4-e2b";
const MINIMUM_MACOS = { major: 13, minor: 5 };
const MEMORY_WARNING_FRACTION = 0.45;

export { BUILTIN_PROVIDER };

export interface BuiltinModel extends ModelArtifact {
  name: string;
  label: string;
  license: "Apache-2.0";
  // What the model is for. Every task keeps its models in the same folder.
  task: "writing";
  memoryBytes: number;
  evidence: {
    measuredOn: { chip: "Apple M3"; memoryBytes: number };
    runs: number;
    requests: number;
    correctedErrors: { count: number; outOf: number };
    cleanTextsChanged: { count: number; outOf: number };
    medianMs: number;
    p95Ms: number;
  };
}

const QWEN_MODEL = {
  id: QWEN_ID,
  fileName: "Qwen3.5-4B-Q4_K_M.gguf",
  url: "https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/8d43d974efc48399cb58957ad49c8b26bf5a109c/Qwen3.5-4B-Q4_K_M.gguf",
  bytes: 3_032_091_584,
  sha256: "217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14",
  name: "Qwen3.5 4B",
  label: "More thorough",
  license: "Apache-2.0",
  task: "writing",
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
} as const satisfies BuiltinModel;

const GEMMA_MODEL = {
  id: GEMMA_ID,
  fileName: "gemma-4-E2B_q4_0-it.gguf",
  url: "https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/resolve/675cff42a74c774d6cb76f76d8eacb49b48c9b93/gemma-4-E2B_q4_0-it.gguf",
  bytes: 3_349_516_256,
  sha256: "fa401b55b07ee70a54c6dae3903c783a6e65064312529ea57175cb5f8dec6634",
  name: "Gemma 4 E2B",
  label: "Faster, lighter",
  license: "Apache-2.0",
  task: "writing",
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
} as const satisfies BuiltinModel;

export const BUILTIN_MODELS = [QWEN_MODEL, GEMMA_MODEL] as const satisfies readonly BuiltinModel[];

export type BuiltinModelId = (typeof BUILTIN_MODELS)[number]["id"];

export interface BuiltinMachine {
  platform: string;
  arch: string;
  macOSVersion: string;
  memoryBytes: number;
  freeDiskBytes: number;
}

export interface LocalBuiltinModelState {
  downloadedBytes?: number;
  installed?: boolean;
  medianMs?: number;
}

export interface BuiltinModelRecommendation {
  id: BuiltinModelId;
  canDownload: boolean;
  warning?: string;
  slowHere?: boolean;
  requiredDiskBytes: number;
}

export interface BuiltinModelRecommendationResult {
  supported: boolean;
  recommendedId: BuiltinModelId | null;
  models: BuiltinModelRecommendation[];
  idleMinutes: 5 | 15;
}

function supportsMacOS(version: string): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > MINIMUM_MACOS.major || (major === MINIMUM_MACOS.major && minor >= MINIMUM_MACOS.minor);
}

function availableForUse(
  model: (typeof BUILTIN_MODELS)[number],
  state: LocalBuiltinModelState | undefined,
  machine: BuiltinMachine,
): BuiltinModelRecommendation {
  const installed = state?.installed === true;
  const storedBytes = state?.downloadedBytes ?? 0;
  const downloadedBytes = Number.isInteger(storedBytes) && storedBytes >= 0 && storedBytes <= model.bytes
    ? storedBytes : 0;
  const remainingBytes = model.bytes - downloadedBytes;
  const requiredDiskBytes = installed || remainingBytes === 0 ? 0 : remainingBytes + MODEL_DISK_RESERVE_BYTES;
  const medianMs = state?.medianMs;
  const slowHere = typeof medianMs === "number" && Number.isFinite(medianMs) && medianMs > 1500 &&
    BUILTIN_MODELS.some((other) => other.memoryBytes < model.memoryBytes);
  const warn = model.memoryBytes > machine.memoryBytes * MEMORY_WARNING_FRACTION ||
    (model.id === QWEN_ID && machine.memoryBytes <= 8 * GIB);

  return {
    id: model.id,
    canDownload: installed || machine.freeDiskBytes >= requiredDiskBytes,
    ...(warn ? { warning: "May slow down this Mac" } : {}),
    ...(slowHere ? { slowHere: true } : {}),
    requiredDiskBytes,
  };
}

export function recommendBuiltinModels(
  machine: BuiltinMachine,
  local: Partial<Record<string, LocalBuiltinModelState>> = {},
): BuiltinModelRecommendationResult {
  const idleMinutes = machine.memoryBytes <= 8 * GIB ? 5 : 15;
  const supported = machine.platform === "darwin" && machine.arch === "arm64" && supportsMacOS(machine.macOSVersion);
  if (!supported) return { supported: false, recommendedId: null, models: [], idleMinutes };

  const qwen = availableForUse(QWEN_MODEL, local[QWEN_ID], machine);
  const gemmaStatus = availableForUse(GEMMA_MODEL, local[GEMMA_ID], machine);
  const models: BuiltinModelRecommendation[] = [qwen, gemmaStatus];
  const preferredId: BuiltinModelId = machine.memoryBytes >= 24 * GIB ? QWEN_ID : GEMMA_ID;
  const preferred = preferredId === QWEN_ID ? qwen : gemmaStatus;

  let recommendedId: BuiltinModelId | null = null;
  if (preferred.canDownload) {
    recommendedId = preferredId === QWEN_ID && preferred.slowHere && gemmaStatus.canDownload
      ? GEMMA_ID
      : preferredId;
  } else if (preferredId === QWEN_ID && gemmaStatus.canDownload) {
    recommendedId = GEMMA_ID;
  } else {
    const qwenInstalled = local[QWEN_ID]?.installed === true;
    if (preferredId === GEMMA_ID && qwen.canDownload && qwenInstalled) recommendedId = QWEN_ID;
  }

  return { supported: true, recommendedId, models, idleMinutes };
}
