import { requireLearner } from "@/server/auth/request";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { NotFoundError } from "@/server/errors";
import { errorResponse } from "@/server/http";
import { readDictationHistory } from "@/server/dictation/history";

export async function GET(): Promise<Response> {
  try {
    const learner = await requireLearner();
    if (!isEmbeddedLocalModeActive(getConfig())) throw new NotFoundError();
    const entries = readDictationHistory(learner.id);
    const exportedAt = new Date().toISOString();
    return new Response(`${JSON.stringify({ exportedAt, entries }, null, 2)}\n`, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="gloss-dictation-history-${exportedAt.slice(0, 10)}.json"`,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
