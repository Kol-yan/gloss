import { connection } from "next/server";
import { jsonOk } from "@/server/http";
import { serverMeta } from "@/server/version";

// What a client asks before it relies on this server: no session, no learner
// data and no database.
export async function GET() {
  // Answered by the running server, never from a prerendered copy.
  await connection();
  return jsonOk(serverMeta());
}
