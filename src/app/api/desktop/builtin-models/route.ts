import { isAllowedSender, isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { requireEmbeddedLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { getConfig } from "@/server/config";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { BUILTIN_MODELS, BUILTIN_PROVIDER, recommendBuiltinModels } from "@/server/models/builtin/catalog";
import { hasBuiltinRuntime } from "@/server/models/builtin/availability";
import {
  BuiltinModelError,
  hasBuiltinModelStopped,
  reconcileBuiltinIdleMinutes,
  retryBuiltinModel,
  stopBuiltinModel,
} from "@/server/models/builtin/server";
import { readBuiltinIdleMinutes, readBuiltinMedianMs, writeBuiltinIdleMinutes } from "@/server/models/builtin/preferences";
import { ModelFolderError, modelFolderStateMessage } from "@/server/models/builtin/folder";
import {
  builtinModelFolders, builtinModelMachine, builtinModelStorage, builtinModelStore,
} from "@/server/models/builtin/store";
import { readModelPreferences } from "@/server/models/settings";
import {
  chooseFoundModel, saveWriting, selectBuiltinModel, selectBuiltinModelIfAlone, writingHasNoModel, writingWithout,
} from "@/server/models/builtin/choice";
import { BuiltinModelAction, MODEL_DOWNLOAD_ERROR_MESSAGES, type BuiltinModelsView, type ModelDownloadStatus } from "@/shared/contracts";

function isSelected(learnerId: string, modelId: string): boolean {
  const { provider, model } = readModelPreferences(learnerId).tasks.writing.primary;
  return provider === BUILTIN_PROVIDER && model === modelId;
}

function statusWithMessage(status: ModelDownloadStatus) {
  return status.state === "error" ? { ...status, message: MODEL_DOWNLOAD_ERROR_MESSAGES[status.error] } : status;
}

export async function GET(request: Request) {
  try {
    const config = getConfig();
    if (!isEmbeddedLocalRequestAllowed(request, config) || config.databasePath === ":memory:") return jsonError("not_found");
    const { id: learnerId } = await requireEmbeddedLearner();
    const machine = await builtinModelMachine(config.databasePath);
    const support = recommendBuiltinModels(machine);
    const idleMinutes = readBuiltinIdleMinutes(support.idleMinutes);
    if (!support.supported || !hasBuiltinRuntime()) {
      return jsonOk<BuiltinModelsView>({ idleMinutes, supported: false, recommendedId: null, models: [] });
    }
    builtinModelFolders(config.databasePath).resume();
    const store = builtinModelStore(config.databasePath);
    const statuses = await Promise.all(BUILTIN_MODELS.map((model) => store.status(model)));
    const local = Object.fromEntries(BUILTIN_MODELS.map((model, index) => {
      const status = statuses[index];
      const installed = status.state === "ready" || status.state === "unverified";
      return [model.id, { installed, downloadedBytes: status.bytes, medianMs: readBuiltinMedianMs(model) }];
    }));
    const recommendation = recommendBuiltinModels(machine, local);
    // Which model fits this Mac does not depend on the disk: a full or a missing
    // one says so itself and leaves the mark where it is.
    const { recommendedId } = recommendBuiltinModels({ ...machine, freeDiskBytes: Number.MAX_SAFE_INTEGER }, local);
    // Files found in a folder the person chose, or a removed key: a person
    // without any other model for Writing gets the one that is there.
    if (writingHasNoModel(learnerId)) {
      const order = [...BUILTIN_MODELS].sort((left, right) => Number(right.id === recommendedId) - Number(left.id === recommendedId));
      const place = (id: string) => BUILTIN_MODELS.findIndex((model) => model.id === id);
      const usable = order.find(({ id }) => statuses[place(id)].state === "ready");
      const found = order.find(({ id }) => statuses[place(id)].state === "unverified");
      if (usable) selectBuiltinModelIfAlone(usable.id);
      else if (found) {
        chooseFoundModel(found.id, () => store.verifiedPath(found));
        statuses[place(found.id)] = { state: "checking", bytes: found.bytes };
      }
    }
    const downloaded = BUILTIN_MODELS.filter(({ id }) => local[id].installed).map(({ id }) => id as string);
    const models = BUILTIN_MODELS.map((model, index) => ({
      ...recommendation.models[index],
      id: model.id,
      name: model.name,
      label: model.label,
      bytes: model.bytes,
      memoryBytes: model.memoryBytes,
      license: model.license,
      task: model.task,
      selected: isSelected(learnerId, model.id),
      ...(hasBuiltinModelStopped(model.id) ? { stopped: true } : {}),
      ...(isSelected(learnerId, model.id) ? { afterDelete: writingWithout(learnerId, model.id, downloaded).message } : {}),
      download: statusWithMessage(statuses[index]),
    }));
    return jsonOk<BuiltinModelsView>({ ...recommendation, recommendedId, idleMinutes, models, storage: await builtinModelStorage(config.databasePath) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!isAllowedSender(request)) return jsonError("invalid_request", 403);
    const config = getConfig();
    if (!isEmbeddedLocalRequestAllowed(request, config) || config.databasePath === ":memory:") return jsonError("not_found");
    const { id: learnerId } = await requireEmbeddedLearner();
    const body = await readBoundedJson(request, 1_024).catch((error: unknown) => requestBodyErrorResponse(error));
    if (body instanceof Response) return body;
    const parsed = BuiltinModelAction.safeParse(body);
    if (!parsed.success) return jsonError("invalid_request");
    const action = parsed.data;
    const machine = await builtinModelMachine(config.databasePath);
    if (!recommendBuiltinModels(machine).supported || !hasBuiltinRuntime()) return jsonError("not_found");
    if (action.action === "set-idle") {
      writeBuiltinIdleMinutes(action.idleMinutes);
      reconcileBuiltinIdleMinutes(action.idleMinutes);
      return jsonOk({ idleMinutes: action.idleMinutes });
    }
    const folders = builtinModelFolders(config.databasePath);
    folders.resume();
    await folders.recovered();
    if (action.action === "use-default-folder") {
      await folders.propose(null);
      return jsonOk({ storage: await builtinModelStorage(config.databasePath) });
    }
    if (action.action === "move-models" || action.action === "cancel-move") {
      const accepted = action.action === "move-models" ? folders.start(action.changeId) : await folders.cancel(action.changeId);
      if (!accepted) return jsonError("conflict");
      return jsonOk({ storage: await builtinModelStorage(config.databasePath) }, action.action === "move-models" ? 202 : 200);
    }
    const model = BUILTIN_MODELS.find(({ id }) => id === action.modelId);
    if (!model) return jsonError("not_found");
    const folderState = await folders.currentState();
    if (folderState !== "ready") {
      return jsonError("conflict", 409, modelFolderStateMessage(folders.current(), folderState));
    }
    const store = builtinModelStore(config.databasePath);

    if (action.action === "select") {
      if (!await store.verifiedPath(model)) {
        return jsonError("conflict", 409, "Download this model first.");
      }
      selectBuiltinModel(learnerId, model.id);
      return jsonOk({ selected: true });
    }
    if (action.action === "retry") {
      try {
        await retryBuiltinModel(model.id);
        return jsonOk({ ready: true });
      } catch (error) {
        if (error instanceof BuiltinModelError) return jsonError("conflict", 409, error.message);
        throw error;
      }
    }
    if (action.action === "download") {
      if (!store.start(model)) return jsonError("conflict", 409, store.busy ? new ModelFolderError("busy").message : "Another model download is in progress.");
      return jsonOk({ download: statusWithMessage(await store.status(model)) }, 202);
    }
    if (action.action === "pause") {
      await store.pause(model);
    } else {
      const stored = await builtinModelStorage(config.databasePath);
      const after = writingWithout(learnerId, model.id, stored.downloaded.map(({ id }) => id));
      const result = await store.remove(model, {
        confirm: action.confirm,
        isSelected: () => isSelected(learnerId, model.id),
        beforeRemove: () => stopBuiltinModel(model.id),
      }).catch((error: unknown) => error instanceof BuiltinModelError && error.reason === "busy"
        ? "busy" as const
        : "storage-error" as const);
      if (result === "storage-error") return jsonError("internal", 500, MODEL_DOWNLOAD_ERROR_MESSAGES.storage);
      if (result === "busy") return jsonError("conflict");
      if (result === "confirmation-required") {
        return jsonOk({
          confirmationRequired: true,
          message: after.message,
        }, 409);
      }
      if (isSelected(learnerId, model.id)) saveWriting(learnerId, after.choice);
    }
    return jsonOk({ download: statusWithMessage(await store.status(model)) });
  } catch (error) {
    if (error instanceof ModelFolderError) return jsonError("conflict", 409, error.message);
    return errorResponse(error);
  }
}
