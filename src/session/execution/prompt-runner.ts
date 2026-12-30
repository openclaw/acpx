import {
  modelSelectorValue,
  resolveRequestedConfigOption,
  resolveRequestedModelId,
} from "../../acp/model-support.js";
import { TimeoutError, withTimeout } from "../../async-control.js";
import {
  withConnectedSession,
  type FullConnectedSessionController,
  type WithConnectedSessionOptions,
  type WithConnectedSessionResult,
} from "../../runtime/engine/connected-session.js";
import type {
  SessionSetConfigOptionResult,
  SessionSetModelResult,
  SessionSetModeResult,
} from "../../types.js";
import { applyConfigOptionSelection, applyModelSelection } from "../config-options.js";
import { setDesiredModeId } from "../mode-preference.js";
import { advertisedModelState } from "../model-state.js";
import { resolveSessionRecord, writeSessionRecord } from "../persistence.js";
import type { QueueOwnerActiveSessionController } from "../queue/owner-turn-controller.js";
import { acquireSessionTurn } from "../turn-ownership.js";
import type { SessionConnectionOptions } from "./contracts.js";

export type ActiveSessionController = QueueOwnerActiveSessionController;

type SessionControlConnectionOptions = SessionConnectionOptions & {
  sessionRecordId: string;
  onClientAvailable?: (controller: FullConnectedSessionController) => void;
  onClientClosed?: () => void;
};

export type RunSessionSetModeDirectOptions = SessionControlConnectionOptions & {
  modeId: string;
};

export type RunSessionSetConfigOptionDirectOptions = SessionControlConnectionOptions & {
  configId: string;
  value: string;
  normalizeModelSelector?: boolean;
};

export type RunSessionSetModelDirectOptions = SessionControlConnectionOptions & {
  modelId: string;
};

type DirectConnectedSessionOptions = SessionControlConnectionOptions & {
  replacingMode?: true;
  replacingConfigOption?: WithConnectedSessionOptions<unknown>["replacingConfigOption"];
};

function buildDirectConnectedSessionOptions<T>(
  options: DirectConnectedSessionOptions,
  run: WithConnectedSessionOptions<T>["run"],
): WithConnectedSessionOptions<T> {
  return {
    sessionRecordId: options.sessionRecordId,
    replacingMode: options.replacingMode,
    replacingConfigOption: options.replacingConfigOption,
    loadRecord: resolveSessionRecord,
    saveRecord: writeSessionRecord,
    mcpServers: options.mcpServers,
    nonInteractivePermissions: options.nonInteractivePermissions,
    agentProcessEnvironment: options.agentProcessEnvironment,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    fs: options.fs,
    terminal: options.terminal,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
    onClientAvailable: options.onClientAvailable,
    onClientClosed: options.onClientClosed,
    run,
  };
}

function toSessionMutationResult(
  result: Pick<WithConnectedSessionResult<unknown>, "record" | "resumed" | "loadError">,
): Pick<SessionSetModeResult, "record" | "resumed" | "loadError"> {
  return {
    record: result.record,
    resumed: result.resumed,
    loadError: result.loadError,
  };
}

async function withOwnedDirectSession<T>(
  options: WithConnectedSessionOptions<T>,
): Promise<WithConnectedSessionResult<T>> {
  const waiting = new AbortController();
  const timeoutMs = options.timeoutMs;
  const timer =
    timeoutMs != null && timeoutMs > 0
      ? setTimeout(() => waiting.abort(new TimeoutError(timeoutMs)), timeoutMs)
      : undefined;
  let ownership: AsyncDisposable;
  let recordId: string;
  try {
    recordId = (await options.loadRecord(options.sessionRecordId)).acpxRecordId;
    ownership = await acquireSessionTurn(recordId, waiting.signal);
  } catch (error) {
    waiting.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  try {
    return await withConnectedSession({ ...options, sessionRecordId: recordId });
  } finally {
    await ownership[Symbol.asyncDispose]();
  }
}

export async function runSessionSetModeDirect(
  options: RunSessionSetModeDirectOptions,
): Promise<SessionSetModeResult> {
  const result = await withOwnedDirectSession(
    buildDirectConnectedSessionOptions(
      { ...options, replacingMode: true },
      async ({ client, sessionId, record }) => {
        await withTimeout(client.setSessionMode(sessionId, options.modeId), options.timeoutMs);
        setDesiredModeId(record, options.modeId);
      },
    ),
  );

  return toSessionMutationResult(result);
}

export async function runSessionSetModelDirect(
  options: RunSessionSetModelDirectOptions,
): Promise<SessionSetModelResult> {
  const result = await withOwnedDirectSession(
    buildDirectConnectedSessionOptions(
      { ...options, replacingConfigOption: { key: "model", value: options.modelId } },
      async ({ client, sessionId, record }) => {
        const models = advertisedModelState(record.acpx);
        const resolvedModelId = resolveRequestedModelId({
          requestedModel: options.modelId,
          models,
          agentCommand: record.agentCommand,
        });
        const response = await withTimeout(
          client.setSessionModel(sessionId, options.modelId, models),
          options.timeoutMs,
        );
        record.acpx = applyModelSelection(record.acpx, options.modelId, response, resolvedModelId);
        return response;
      },
    ),
  );

  return { ...toSessionMutationResult(result), response: result.value };
}

export async function runSessionSetConfigOptionDirect(
  options: RunSessionSetConfigOptionDirectOptions,
): Promise<SessionSetConfigOptionResult> {
  const result = await withOwnedDirectSession(
    buildDirectConnectedSessionOptions(
      { ...options, replacingConfigOption: { key: options.configId, value: options.value } },
      async ({ client, sessionId, record }) => {
        const models = advertisedModelState(record.acpx);
        const value = modelSelectorValue({
          configId: options.configId,
          value: options.value,
          modelConfigId: models?.configId,
          normalizeModelSelector: options.normalizeModelSelector,
        });
        const { modelConfigId, resolvedValue } = resolveRequestedConfigOption({
          configId: options.configId,
          value,
          models,
          agentCommand: record.agentCommand,
        });
        const response = await withTimeout(
          client.setSessionConfigOption(sessionId, options.configId, value, models),
          options.timeoutMs,
        );
        record.acpx = applyConfigOptionSelection(
          record.acpx,
          options.configId,
          value,
          response,
          modelConfigId,
          resolvedValue,
        );
        return response;
      },
    ),
  );

  return {
    record: result.record,
    response: result.value,
    resumed: result.resumed,
    loadError: result.loadError,
  };
}
