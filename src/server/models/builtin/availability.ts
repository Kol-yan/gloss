import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";

export function builtinExecutable(): string | null {
  const path = process.env.GLOSSY_BUILTIN_LLAMA_SERVER;
  if (process.platform !== "darwin" || process.arch !== "arm64" || !path || !isAbsolute(path)) return null;
  try {
    accessSync(/*turbopackIgnore: true*/ path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

export function hasBuiltinRuntime(): boolean {
  return isEmbeddedLocalModeActive(getConfig()) && builtinExecutable() !== null;
}
