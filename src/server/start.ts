import { DatabaseBackupError, NewerDatabaseError } from "./db";
import { readBuiltinPressure } from "./models/builtin/pressure";
import { applyBuiltinMemoryPressure } from "./models/builtin/server";
import { startTextStorage } from "./privacy/text-storage";

// Exit codes the Mac app turns into a sentence (desktop/src-tauri/src/engine.rs).
export const NEWER_DATABASE_EXIT_CODE = 78;
export const BACKUP_FAILED_EXIT_CODE = 74;

export function startupExitCode(error: unknown): number | null {
  if (error instanceof NewerDatabaseError) return NEWER_DATABASE_EXIT_CODE;
  if (error instanceof DatabaseBackupError) return BACKUP_FAILED_EXIT_CODE;
  return null;
}

// Opens the database before the first request. When this version must not use
// it, the server says why and stops instead of answering without its data.
export function startServer(): void {
  if (process.env.GLOSSY_EMBEDDED_PARENT_PIPE === "1") {
    // The desktop supervisor retains the write end. Even a desktop crash
    // closes it and makes the model watcher's IPC channel close with Node.
    const quit = () => process.exit(0);
    process.stdin.once("end", quit);
    process.stdin.once("error", quit);
    readBuiltinPressure(process.stdin, applyBuiltinMemoryPressure);
  }
  try {
    startTextStorage();
  } catch (error) {
    const code = startupExitCode(error);
    if (code === null) throw error;
    console.error(`[gloss] ${(error as Error).message}`);
    process.exit(code);
  }
}
