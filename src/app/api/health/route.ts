import { connection } from "next/server";
import { getDb } from "@/server/db";
import { jsonOk } from "@/server/http";
import { embeddedLocalHealthProof } from "@/server/auth/embedded-local-secret";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";

// Liveness for the container healthcheck: the process is up and the database
// opens (which applies pending migrations). It reveals nothing else.
export async function GET(request?: Request) {
  // Never prerendered: it must reflect the running server, not the build.
  await connection();
  try {
    getDb().prepare("SELECT 1").get();
    if (isEmbeddedLocalModeActive(getConfig())) {
      const challenge = request ? new URL(request.url).searchParams.get("challenge") : null;
      if (challenge !== null) {
        const proof = embeddedLocalHealthProof(challenge);
        if (!proof) return jsonOk({ ok: false }, 503);
        return jsonOk({ ok: true, proof });
      }
    }
    return jsonOk({ ok: true });
  } catch (error) {
    console.error(`[gloss] health check failed: ${error instanceof Error ? error.name : "error"}`);
    return jsonOk({ ok: false }, 503);
  }
}
