import { EMBEDDED_LOCAL_LEARNER_SETTING } from "@/server/auth/embedded-local-state";
import { closeFailedCall, reserve, settle } from "@/server/budget";
import { getConfig } from "@/server/config";
import { getDb, immediate } from "@/server/db";
import { newId } from "@/server/ids";
import { resolveTextRoute } from "@/server/models/access";
import { chatWithRoute } from "@/server/models/dispatch";
import { localProofreadMessages, localProofreadOutputLimit } from "@/server/models/local-proofread-request";
import { PROOFREAD_JSON_SCHEMA } from "@/server/proofread/schema";
import { BUILTIN_PROVIDER, type BuiltinModel } from "./catalog";
import { readBuiltinMedianMs, writeBuiltinMedianMs } from "./preferences";

const SENTENCES = [
  "The neighbors was painting their fence.",
  "I putted my umbrella by the door.",
  "The bus leaves before sunrise.",
  "There are three apples in a basket.",
  "My sister and me cooked dinner.",
] as const;
const PROBE_TIMEOUT_MS = 15_000;

export async function measureBuiltinLatency(model: BuiltinModel, signal: AbortSignal): Promise<void> {
  if (readBuiltinMedianMs(model) !== undefined) return;
  const config = getConfig();
  const db = getDb();
  const learner = db.prepare("SELECT value FROM settings WHERE key = ?").get(EMBEDDED_LOCAL_LEARNER_SETTING);
  if (typeof learner?.value !== "string") return;
  const learnerId = learner.value;
  const route = resolveTextRoute({ provider: BUILTIN_PROVIDER, learnerId }, config, "fast", db);
  if (route.model !== model.id) return;
  const durations: number[] = [];

  for (const sentence of SENTENCES) {
    signal.throwIfAborted();
    const now = new Date();
    const reservation = reserve({
      learnerId, requestId: newId(), kind: "proofread", role: "proofread", units: 1, maxCostMicros: 0,
    }, { db, config, now });
    try {
      const result = await chatWithRoute({
        model: route.model, messages: localProofreadMessages(sentence), jsonSchema: PROOFREAD_JSON_SCHEMA,
        maxTokens: localProofreadOutputLimit(sentence), localProofread: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      }, route, config, { db, now, reservation, textSelection: { task: "writing", primary: route } });
      immediate((tx) => settle(reservation.id, 0, { db: tx, now }), db);
      durations.push(result.latencyMs);
    } catch (error) {
      closeFailedCall(reservation.id, error, { db, now });
      throw error;
    }
  }
  signal.throwIfAborted();
  durations.sort((left, right) => left - right);
  writeBuiltinMedianMs(model, durations[2]);
}
