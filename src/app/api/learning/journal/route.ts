import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { getDb } from "@/server/db";
import { exportLearningJournal, importLearningJournal, MAX_LEARNING_JOURNAL_BYTES } from "@/server/learning/events";
import { ZodError } from "zod";

export async function GET() {
  try {
    const learner = await requireLearner();
    const journal = exportLearningJournal(getDb(), learner.id);
    // The day where the engine runs: on a Mac, the person's own.
    const day = new Date(journal.exportedAt).toLocaleDateString("en-CA");
    return new Response(`${JSON.stringify(journal, null, 2)}\n`, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="gloss-learning-${day}.json"`,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: unknown;
    try {
      input = await readBoundedJson(request, MAX_LEARNING_JOURNAL_BYTES);
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    try {
      return jsonOk(importLearningJournal(getDb(), learner.id, input));
    } catch (error) {
      if (error instanceof ZodError || error instanceof TypeError) return jsonError("invalid_request");
      return errorResponse(error);
    }
  } catch (error) {
    return errorResponse(error);
  }
}
