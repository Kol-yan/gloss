// Ownership and state check shared by every speech path that answers a
// practice exercise: the recorded upload and the live stream. Both call it
// before anything is paid for or sent to a provider.
import type { DatabaseSync } from "node:sqlite";
import { ConflictError, InvalidRequestError, NotFoundError } from "../errors";

export function assertPracticeSpeechAttempt(
  db: DatabaseSync,
  learnerId: string,
  attemptId: string,
): void {
  const item = db.prepare(`SELECT i.ordinal, i.status, i.task_type, s.total, s.status AS session_status
    FROM practice_session_items AS i
    JOIN practice_sessions AS s ON s.id = i.session_id AND s.learner_id = i.learner_id
    WHERE i.id = ? AND i.learner_id = ?`)
    .get(attemptId, learnerId) as {
      ordinal: number; status: string; task_type: string; total: number; session_status: string;
    } | undefined;
  if (!item) throw new NotFoundError();
  if (item.task_type !== "use_in_sentence" || Number(item.ordinal) !== Number(item.total) - 1) {
    throw new InvalidRequestError("Not the final own-sentence task");
  }
  if (item.status !== "issued" || item.session_status !== "ready") throw new ConflictError();
}
