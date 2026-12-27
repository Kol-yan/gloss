import type { DatabaseSync } from "node:sqlite";
import { closeFailedCall, settle, settleFromUsage, type Reservation } from "../budget";
import type { AppConfig } from "../config";
import { immediate } from "../db";
import { ModelOutputError, type TokenUsage } from "./errors";
import { type MetaChatInput } from "./meta";
import type { ModelRequestTelemetry } from "../usage/request-telemetry";
import { settledTextCostMicros } from "./prices";
import { resolveProviderAccess, resolveTextRoute, type ModelTier, type ProviderAccess, type TextRoute } from "./access";
import { chatWithRoute, type ModelCallReservationContext } from "./dispatch";

export interface ReservedChatArgs<T> {
  db: DatabaseSync;
  now: Date;
  config: AppConfig;
  // Already made by the caller, before this call.
  reservation: Reservation;
  // The model comes from the route that the tier selects for this learner.
  tier: ModelTier;
  chat: Omit<MetaChatInput, "model">;
  providerAccess?: ProviderAccess;
  textSelection?: ModelCallReservationContext["textSelection"];
  textEpoch?: number;
  // Returns null when the content is not usable.
  parse: (content: string) => T | null;
  // Per-operation telemetry (client, sentence count) for the model request log.
  telemetry?: ModelRequestTelemetry;
  // Sentence grading settles known provider usage at the usage counter's cost.
  settleUsageCost?: boolean;
}

// Runs one model call against an existing reservation and closes the
// reservation whatever happens:
// - answer unusable: the work was billed, so reported usage or max cost;
// - any other failure: what closeFailedCall knows about it.
// On failure the model error is rethrown after the bookkeeping.
export async function runReservedChat<T>(args: ReservedChatArgs<T>): Promise<{
  value: T;
  latencyMs: number;
}> {
  const { db, now, config, reservation, chat, parse } = args;
  const close = (cost: number) =>
    immediate((tx) => settle(reservation.id, cost, { db: tx, now }), db);
  const closeUsage = (usage: TokenUsage | null) =>
    immediate((tx) => settleFromUsage(reservation.id, usage, { db: tx, now }), db);
  let route: TextRoute | undefined;
  const billed = (usage: TokenUsage | null) =>
    route ? settledTextCostMicros(route.price, usage, reservation.maxCostMicros) : reservation.maxCostMicros;
  const closeUnusable = (usage: TokenUsage | null) => {
    const usageCost = usage?.costMicros;
    if (
      args.settleUsageCost &&
      typeof usageCost === "number" &&
      Number.isSafeInteger(usageCost) &&
      usageCost >= 0
    ) {
      closeUsage(usage);
    } else {
      close(billed(usage));
    }
  };

  let result;
  try {
    route = args.textSelection?.primary ??
      resolveTextRoute(resolveProviderAccess(reservation.learnerId, args.providerAccess, db), config, args.tier);
    result = await chatWithRoute({ ...chat, model: route.model }, route, config,
      {
        reservation, db, now, textSelection: args.textSelection, textEpoch: args.textEpoch,
        ...(args.telemetry ? { telemetry: args.telemetry } : {}),
      });
  } catch (error) {
    if (error instanceof ModelOutputError) closeUnusable(error.usage);
    else closeFailedCall(reservation.id, error, { db, now });
    throw error;
  }

  const value = parse(result.content);
  if (value === null) {
    closeUnusable(result.usage);
    throw new ModelOutputError("invalid_output", result.usage, result.latencyMs, undefined, result.answeredBy.provider);
  }
  if (args.settleUsageCost) closeUsage(result.usage);
  else close(billed(result.usage));
  return { value, latencyMs: result.latencyMs };
}
