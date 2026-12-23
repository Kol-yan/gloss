import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MetaResponse } from "@/shared/contracts";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

import { GET } from "@/app/api/meta/route";
import { DatabaseBackupError, NewerDatabaseError } from "@/server/db";
import { BACKUP_FAILED_EXIT_CODE, NEWER_DATABASE_EXIT_CODE, startupExitCode } from "@/server/start";

describe("GET /api/meta", () => {
  it("says which server this is and which clients it works with, and nothing else", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({
      server: JSON.parse(readFileSync("package.json", "utf8")).version,
      api: 1,
      minClient: { desktop: "0.1.0-alpha.1", extension: "0.1.0-alpha.1" },
    });
    expect(MetaResponse.parse(body)).toEqual(body);
  });
});

describe("a start the database does not allow", () => {
  it("ends with the exit codes the Mac app explains", () => {
    expect(startupExitCode(new NewerDatabaseError())).toBe(NEWER_DATABASE_EXIT_CODE);
    expect(startupExitCode(new DatabaseBackupError(new Error("disk full")))).toBe(BACKUP_FAILED_EXIT_CODE);
    expect(startupExitCode(new Error("anything else"))).toBeNull();
    const engine = readFileSync("desktop/src-tauri/src/engine.rs", "utf8");
    expect(engine).toContain(`const NEWER_DATABASE_EXIT_CODE: i32 = ${NEWER_DATABASE_EXIT_CODE};`);
    expect(engine).toContain(`const BACKUP_FAILED_EXIT_CODE: i32 = ${BACKUP_FAILED_EXIT_CODE};`);
  });
});
