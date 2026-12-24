import { z } from "zod";
import type { Learner } from "../auth/sessions";
import { readBoundedJson } from "../bounded-body";
import { jsonError, jsonOk, requestBodyErrorResponse } from "../http";
import { LOCAL_PROVIDER } from "./local-model";
import { CUSTOM_PROVIDER } from "./screen";
import { isScreenProvider } from "./screen-providers";
import {
  completeLegacyProviderKeyMigration, readLegacyProviderKeys, replaceEmbeddedProviderKeys,
  type ProviderKeyCredential,
} from "./key-store";

const Credential = z.object({
  provider: z.string().max(32),
  key: z.string().min(1).max(600),
  label: z.string().max(40).nullable(),
  address: z.string().max(200).nullable(),
  models: z.array(z.string().max(200)).max(100),
  addedAt: z.iso.datetime({ offset: true }),
}).strict();
const KeySet = z.object({ credentials: z.array(Credential).max(32) }).strict();
const MigrationAck = z.object({ providers: z.array(z.string().max(32)).max(32) }).strict();

function knownProvider(provider: string): boolean {
  return provider === CUSTOM_PROVIDER || provider === LOCAL_PROVIDER || isScreenProvider(provider);
}

function safeKeySet(value: unknown): ProviderKeyCredential[] | null {
  const parsed = KeySet.safeParse(value);
  if (!parsed.success) return null;
  const seen = new Set<string>();
  for (const credential of parsed.data.credentials) {
    if (!knownProvider(credential.provider) || seen.has(credential.provider)) return null;
    seen.add(credential.provider);
  }
  return parsed.data.credentials;
}

export function handleReplaceEmbeddedProviderKeys(
  learner: Learner,
  value: unknown,
): Response {
  const credentials = safeKeySet(value);
  if (!credentials) return jsonError("invalid_request", 400);
  try {
    replaceEmbeddedProviderKeys(learner.id, credentials);
  } catch {
    return jsonError("invalid_request", 409, "Provider keys could not be synchronized.");
  }
  return jsonOk({ ok: true });
}

export function handleExportLegacyProviderKeys(learner: Learner): Response {
  try {
    return jsonOk({ credentials: readLegacyProviderKeys(learner.id) });
  } catch {
    return jsonError("internal", 500, "Provider keys could not be migrated.");
  }
}

export async function handleCompleteLegacyProviderKeyMigration(
  request: Request,
  learner: Learner,
): Promise<Response> {
  let body: z.infer<typeof MigrationAck>;
  try { body = MigrationAck.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  if (body.providers.some((provider) => !knownProvider(provider)) || new Set(body.providers).size !== body.providers.length) {
    return jsonError("invalid_request", 400);
  }
  try {
    completeLegacyProviderKeyMigration(learner.id, body.providers);
  } catch {
    return jsonError("invalid_request", 409, "Provider keys could not be migrated.");
  }
  return jsonOk({ ok: true });
}

export async function handleReplaceEmbeddedProviderKeysRequest(request: Request, learner: Learner): Promise<Response> {
  let body: z.infer<typeof KeySet>;
  try { body = KeySet.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  return handleReplaceEmbeddedProviderKeys(learner, body);
}
