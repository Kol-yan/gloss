import type { DatabaseSync } from "node:sqlite";
import { TextsForgottenError, UnauthorizedError } from "../errors";
import { getDb } from "../db/connection";

export function textEpoch(learnerId: string, db: DatabaseSync = getDb()): number {
  const row = db.prepare("SELECT text_epoch FROM learners WHERE id = ? AND deleted_at IS NULL").get(learnerId);
  if (!row) throw new UnauthorizedError();
  return Number(row.text_epoch);
}

export function requireTextEpoch(learnerId: string, knownEpoch: number | undefined, db?: DatabaseSync): number {
  const epoch = textEpoch(learnerId, db);
  if (epoch !== (knownEpoch ?? 0)) throw new TextsForgottenError(epoch, knownEpoch === undefined);
  return epoch;
}

export function requireRunEpoch(runEpoch: unknown, epoch: number): void {
  if (Number(runEpoch) !== epoch) throw new TextsForgottenError(epoch);
}
