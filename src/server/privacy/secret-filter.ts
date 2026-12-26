// The learner's "Keep keys and card numbers out of AI" switch. It is on until
// they turn it off. The detector itself is src/shared/writing/secrets.ts: every
// client applies it before a request leaves the device, each service here
// applies it again, and the transport refuses what still holds a finding.
import type { DatabaseSync } from "node:sqlite";
import { hasSecret } from "@/shared/writing/secrets";
import { getDb } from "../db";
import { InvalidRequestError } from "../errors";

export function keepsSecrets(learnerId: string, db: DatabaseSync = getDb()): boolean {
  const row = db.prepare("SELECT keep_secrets_from_ai FROM learners WHERE id = ? AND deleted_at IS NULL").get(learnerId);
  return Number(row?.keep_secrets_from_ai ?? 1) !== 0;
}

export function saveKeepsSecrets(learnerId: string, on: boolean, db: DatabaseSync = getDb()): void {
  const changed = db.prepare("UPDATE learners SET keep_secrets_from_ai = ? WHERE id = ? AND deleted_at IS NULL")
    .run(on ? 1 : 0, learnerId);
  if (changed.changes === 0) throw new InvalidRequestError();
}

/** Whether any of `texts` must stay out of a request made for this learner. */
export function mustHoldBack(learnerId: string, texts: readonly (string | null | undefined)[], db?: DatabaseSync): boolean {
  return texts.some((text) => Boolean(text) && hasSecret(text!)) && keepsSecrets(learnerId, db);
}
