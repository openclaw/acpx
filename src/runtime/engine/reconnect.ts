import { isDeepStrictEqual } from "node:util";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { AcpClient } from "../../acp/client.js";
import { codexSpeedForReplay } from "../../acp/codex-compat.js";
import {
  extractAcpError,
  formatErrorMessage,
  isAcpResourceNotFoundError,
  normalizeOutputError,
} from "../../acp/error-normalization.js";
import {
  assertRequestedModelSupported,
  resolveRequestedModelId,
  resolveRequestedConfigOption,
  type SessionModelState,
} from "../../acp/model-support.js";
import { isOpenClawAcpAgent } from "../../acp/openclaw-session.js";
import {
  assertControlAuthority,
  InterruptedError,
  TimeoutError,
  withTimeout,
  type AcpControlAuthority,
} from "../../async-control.js";
import {
  AgentDisconnectedError,
  SessionConfigOptionReplayError,
  SessionModeReplayError,
  SessionModelReplayError,
  SessionResumeRequiredError,
} from "../../errors.js";
import { incrementPerfCounter } from "../../perf-metrics.js";
import { isProcessAlive } from "../../process-liveness.js";
import {
  applyConfigOptionsToRecord,
  applyConfigOptionSelection,
  applyModelSelection,
  isProviderConfigOption,
} from "../../session/config-options.js";
import { cloneSessionAcpxState } from "../../session/conversation-model.js";
import {
  clearDesiredConfigOption,
  getDesiredConfigOptions,
  getDesiredModeId,
  getDesiredModelId,
  normalizeModeId,
  syncAdvertisedModelState,
} from "../../session/mode-preference.js";
import { applyRequestedModelIfAdvertised } from "../../session/model-application.js";
import {
  advertisedModelState,
  clearAdvertisedModelState,
  removeModelConfigOptions,
} from "../../session/model-state.js";
import type { SessionRecord, SessionResumePolicy } from "../../types.js";
import {
  applyLifecycleSnapshotToRecord,
  reconcileAgentSessionId,
  sessionHasAgentMessages,
  sessionHasAtMostOneUserMessage,
  sessionHasUserMessages,
} from "./lifecycle.js";
import {
  mergeSessionOptions,
  sessionOptionsFromRecord,
  type SessionAgentOptions,
} from "./session-options.js";

export type ConnectedSessionController = {
  hasActivePrompt: () => boolean;
  requestCancelActivePrompt: () => Promise<boolean>;
  setSessionMode: (modeId: string) => Promise<void>;
  setSessionModel: (modelId: string) => ReturnType<AcpClient["setSessionModel"]>;
  setSessionConfigOption: (
    configId: string,
    value: string,
  ) => ReturnType<AcpClient["setSessionConfigOption"]>;
};

export type ConnectAndLoadSessionOptions = {
  client: AcpClient;
  record: SessionRecord;
  resumePolicy?: SessionResumePolicy;
  strictResume?: boolean;
  sessionOptions?: SessionAgentOptions;
  replacingMode?: true;
  requestedModel?: { id: string; onWarning?: (message: string) => void };
  replacingConfigOption?: {
    key: string;
    value?: string;
    resolve?: (record: SessionRecord) => string;
  };
  timeoutMs?: number;
  authority?: AcpControlAuthority;
  retrySignal?: AbortSignal;
  verbose?: boolean;
  suppressWarnings?: boolean;
  /**
   * The caller recorded the current turn's User message on this record before connecting.
   * Set by prompt turns (which record their prompt first); absent for control turns, which
   * record no prompt and so must show no user history to be eligible for a fresh session.
   */
  promptRecorded?: boolean;
  activeController?: ConnectedSessionController;
  onClientAvailable?: (controller: ConnectedSessionController) => void;
  onConnectedRecord?: (record: SessionRecord) => void;
  /** Runs without an ID when replacement starts, then with the ID before its metadata is applied. */
  onSessionReplacement?: (sessionId?: string) => void;
  onSessionIdResolved?: (sessionId: string) => void;
};

export type ConnectAndLoadSessionResult = {
  reusingLoadedSession: boolean;
  sessionId: string;
  agentSessionId?: string;
  resumed: boolean;
  loadError?: string;
  replayedModel?: true;
  retrySignal?: AbortSignal;
};

const SESSION_LOAD_UNSUPPORTED_CODES = new Set([-32601, -32602]);

type ReplayState = {
  authority?: AcpControlAuthority;
  acknowledged: boolean;
  isAuthorityFailure: (error: unknown) => boolean;
};

function createReplayState(authority?: AcpControlAuthority): ReplayState {
  let failure: { error: unknown } | undefined;
  return {
    acknowledged: false,
    authority: authority
      ? {
          assertActive() {
            try {
              assertControlAuthority(authority);
            } catch (error) {
              failure = { error };
              throw error;
            }
          },
        }
      : undefined,
    isAuthorityFailure: (error) => failure !== undefined && failure.error === error,
  };
}

function rethrowAuthorityFailure(replay: ReplayState, error: unknown): void {
  if (replay.isAuthorityFailure(error)) {
    throw error;
  }
}

function shouldFallbackToNewSession(error: unknown, record: SessionRecord): boolean {
  if (isHardReconnectFailure(error)) {
    return false;
  }
  const acp = extractAcpError(error);
  if (isAcpResourceNotFoundError(error) || isUnsupportedSessionLoadAcpError(acp)) {
    return true;
  }

  return !sessionHasAgentMessages(record) && acp?.code === -32603;
}

function isHardReconnectFailure(error: unknown): boolean {
  return error instanceof TimeoutError || error instanceof InterruptedError;
}

function isUnsupportedSessionLoadAcpError(acp: ReturnType<typeof extractAcpError>): boolean {
  return !!acp && SESSION_LOAD_UNSUPPORTED_CODES.has(acp.code);
}

function requiresSameSession(options: ConnectAndLoadSessionOptions): boolean {
  return (
    options.resumePolicy === "same-session-only" ||
    Boolean(options.record.importedFrom) ||
    options.strictResume === true
  );
}

function isUnattachedSession(record: SessionRecord, strictResume = false): boolean {
  return (
    !strictResume &&
    !record.importedFrom &&
    !record.messages.includes("Resume") &&
    record.acpx?.session_origin === "new"
  );
}

function makeSessionResumeRequiredError(params: {
  record: SessionRecord;
  reason: string;
  cause?: unknown;
  strictResume?: boolean;
  recoveryCode?: number;
}): SessionResumeRequiredError {
  return new SessionResumeRequiredError(
    `Persistent ACP session ${params.record.acpSessionId} could not be resumed: ${params.reason}`,
    {
      cause: params.cause instanceof Error ? params.cause : undefined,
      missingCreatedSession:
        params.recoveryCode === -32002 && isUnattachedSession(params.record, params.strictResume),
    },
  );
}

/**
 * A fresh session always receives the saved mode. A loaded or resumed session
 * keeps the mode it reports unless it dropped the explicit choice: it reports
 * another mode while the last mode seen before reconnect was that choice, or
 * no mode was seen. A mode the agent switched to on its own is kept.
 */
function resolveModeToReplay(params: {
  desiredModeId: string | undefined;
  createdFreshSession: boolean;
  reportedModeId: string | undefined;
  originalAcpx: SessionRecord["acpx"];
}): string | undefined {
  const { desiredModeId, reportedModeId } = params;
  if (!desiredModeId || params.createdFreshSession) {
    return desiredModeId;
  }
  if (reportedModeId === undefined || reportedModeId === desiredModeId) {
    return undefined;
  }
  const observedModeId = normalizeModeId(params.originalAcpx?.current_mode_id);
  return observedModeId === undefined || observedModeId === desiredModeId
    ? desiredModeId
    : undefined;
}

function modeReplayMetadataSnapshot(record: SessionRecord) {
  return {
    models: advertisedModelState(record.acpx),
    configOptions: record.acpx?.config_options,
  };
}

async function replayDesiredMode(params: {
  client: AcpClient;
  record: SessionRecord;
  sessionId: string;
  desiredModeId: string | undefined;
  createdFreshSession: boolean;
  replay: ReplayState;
  previousSessionId: string;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<PreferenceReplayResult["preModelMetadata"]> {
  if (!params.desiredModeId) {
    return undefined;
  }

  const before = modeReplayMetadataSnapshot(params.record);
  try {
    await withTimeout(
      params.client.setSessionMode(params.sessionId, params.desiredModeId, params.replay.authority),
      params.timeoutMs,
    );
    params.replay.acknowledged = true;
    params.record.acpx = { ...params.record.acpx, current_mode_id: params.desiredModeId };
    if (params.verbose) {
      process.stderr.write(
        `[acpx] replayed desired mode ${params.desiredModeId} on ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
      );
    }
    const after = modeReplayMetadataSnapshot(params.record);
    // A loaded session keeps its load metadata unless the mode change sent new metadata.
    if (!params.createdFreshSession && isDeepStrictEqual(before, after)) {
      return undefined;
    }
    // A received mode update may remove models; an absent catalog is authoritative.
    return {
      models: after.models,
      configOptionsPresent: after.configOptions !== undefined,
    };
  } catch (error) {
    rethrowAuthorityFailure(params.replay, error);
    throw new SessionModeReplayError(
      `Failed to replay saved session mode ${params.desiredModeId} on ACP session ${params.sessionId}: ${formatErrorMessage(error)}`,
      {
        cause: error instanceof Error ? error : undefined,
        retryable: true,
      },
    );
  }
}

function canReplayModel(
  desiredModelId: string | undefined,
  models: SessionModelState | undefined,
  createdFreshSession: boolean,
): desiredModelId is string {
  // Resume metadata is optional; omission alone does not revoke saved model support.
  return Boolean(desiredModelId) && (createdFreshSession || models !== undefined);
}

async function replayDesiredModel(params: {
  client: AcpClient;
  sessionId: string;
  desiredModelId: string | undefined;
  replay: ReplayState;
  previousSessionId: string;
  record: SessionRecord;
  models: import("../../acp/client.js").SessionLoadResult["models"] | undefined;
  createdFreshSession: boolean;
  timeoutMs?: number;
  verbose?: boolean;
  suppressWarnings?: boolean;
}): Promise<ModelReplayResult> {
  if (!canReplayModel(params.desiredModelId, params.models, params.createdFreshSession)) {
    return { replayed: false };
  }

  try {
    const warning = assertRequestedModelSupported({
      requestedModel: params.desiredModelId,
      models: params.models,
      agentCommand: params.record.agentCommand,
      context: "replay",
    });
    emitModelSupportWarning(warning, params.suppressWarnings);
    if (!params.models) {
      return { replayed: false };
    }
    // Reassert even an unchanged model: its acknowledgement reconciles saved
    // sibling selections left invalid by earlier model switches.
    const resolvedModelId = resolveRequestedModelId({
      requestedModel: params.desiredModelId,
      models: params.models,
      agentCommand: params.record.agentCommand,
    });
    const response = await withTimeout(
      params.client.setSessionModel(
        params.sessionId,
        params.desiredModelId,
        params.models,
        params.replay.authority,
      ),
      params.timeoutMs,
    );
    params.replay.acknowledged = true;
    params.record.acpx = applyModelSelection(
      params.record.acpx,
      params.desiredModelId,
      response,
      resolvedModelId,
    );
    const models = advertisedModelState(params.record.acpx);
    if (params.verbose) {
      process.stderr.write(
        `[acpx] replayed desired model ${params.desiredModelId} on ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
      );
    }
    return {
      replayed: true,
      models,
      configOptions: response?.configOptions,
    };
  } catch (error) {
    rethrowAuthorityFailure(params.replay, error);
    throw new SessionModelReplayError(
      `Failed to replay saved session model ${params.desiredModelId} on ACP session ${params.sessionId}: ${formatErrorMessage(error)}`,
      {
        cause: error instanceof Error ? error : undefined,
        retryable: true,
      },
    );
  }
}

function emitModelSupportWarning(warning: string | undefined, suppressWarnings?: boolean): void {
  if (warning && !suppressWarnings) {
    process.stderr.write(`[acpx] warning: ${warning}\n`);
  }
}

type ModelReplayResult =
  | { replayed: false; configOptions?: undefined }
  | {
      replayed: true;
      models: SessionModelState | undefined;
      configOptions: SessionConfigOption[] | undefined;
    };

type ConfigReplayResult =
  | { replayed: false; configOptions?: undefined }
  | {
      replayed: true;
      models: SessionModelState | undefined;
      configOptions: SessionConfigOption[] | undefined;
    };

type PreferenceReplayResult = {
  modelReplay: ModelReplayResult;
  configReplay: ConfigReplayResult;
  preModelMetadata?: {
    models: SessionModelState | undefined;
    configOptionsPresent: boolean;
  };
};

function describeConfigReplay(
  record: SessionRecord,
  response: Awaited<ReturnType<AcpClient["setSessionConfigOption"]>>,
): ConfigReplayResult {
  return {
    replayed: true,
    models: advertisedModelState(record.acpx),
    configOptions: response?.configOptions,
  };
}

function configReplayFailureMessage(
  configId: string,
  value: string,
  sessionId: string,
  error: unknown,
): string {
  const reason = formatErrorMessage(error).trimEnd();
  return `Failed to replay saved session config option ${configId} = ${JSON.stringify(value)} on ACP session ${sessionId}: ${reason.endsWith(".") ? reason.slice(0, -1) : reason}. If the agent no longer accepts this saved value, every reconnect fails the same way until you replace it: set ${configId} to a value the agent advertises, or start a new session.`;
}

async function replayDesiredConfigOptions(params: {
  client: AcpClient;
  record: SessionRecord;
  sessionId: string;
  desiredConfigOptions: Record<string, string>;
  replay: ReplayState;
  acceptedConfigOptions?: SessionConfigOption[];
  replacingKey?: string;
  previousSessionId: string;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<ConfigReplayResult> {
  let result: ConfigReplayResult = { replayed: false };
  let acceptedConfigOptions = params.acceptedConfigOptions;
  const replacingKey = params.replacingKey;
  for (const [configId, value] of Object.entries(params.desiredConfigOptions)) {
    // Each acknowledgement can retire later selections. Startup snapshots alone
    // must not replace saved preferences with the adapter's defaults.
    if (
      configId === replacingKey ||
      (acceptedConfigOptions &&
        !acceptsSavedConfigValue(
          acceptedConfigOptions.find((option) => option.id === configId),
          value,
        ))
    ) {
      continue;
    }
    try {
      const models = advertisedModelState(params.record.acpx);
      const { modelConfigId, resolvedValue } = resolveRequestedConfigOption({
        configId,
        value,
        models,
        agentCommand: params.record.agentCommand,
      });
      const response = await withTimeout(
        params.client.setSessionConfigOption(
          params.sessionId,
          configId,
          value,
          models,
          params.replay.authority,
        ),
        params.timeoutMs,
      );
      params.replay.acknowledged = true;
      params.record.acpx = applyConfigOptionSelection(
        params.record.acpx,
        configId,
        value,
        response,
        modelConfigId,
        resolvedValue,
      );
      acceptedConfigOptions = params.record.acpx.config_options;
      result = describeConfigReplay(params.record, response);
      if (params.verbose) {
        process.stderr.write(
          `[acpx] replayed desired config option ${configId} on ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
        );
      }
    } catch (error) {
      rethrowAuthorityFailure(params.replay, error);
      throw new SessionConfigOptionReplayError(
        configReplayFailureMessage(configId, value, params.sessionId, error),
        {
          cause: error instanceof Error ? error : undefined,
          retryable: true,
        },
      );
    }
  }
  return result;
}

function restoreOriginalSessionState(params: {
  record: SessionRecord;
  sessionId: string;
  agentSessionId: string | undefined;
}): void {
  params.record.acpSessionId = params.sessionId;
  params.record.agentSessionId = params.agentSessionId;
}

async function prepareReconnectClient(options: ConnectAndLoadSessionOptions): Promise<boolean> {
  const record = options.record;
  const client = options.client;
  const reusingLoadedSession = client.hasReusableSession(record.acpSessionId);
  if (reusingLoadedSession) {
    incrementPerfCounter("runtime.connect_and_load.reused_session");
  } else {
    await withTimeout(
      client.start(options.authority, {
        sessionOptions: mergeSessionOptions(
          options.sessionOptions,
          sessionOptionsFromRecord(record),
        ),
      }),
      options.timeoutMs,
    );
  }
  assertControlAuthority(options.authority);
  if (options.activeController) {
    options.onClientAvailable?.(options.activeController);
  }
  return reusingLoadedSession;
}

export async function connectAndLoadSession(
  options: ConnectAndLoadSessionOptions,
): Promise<ConnectAndLoadSessionResult> {
  const record = options.record;
  const client = options.client;
  assertControlAuthority(options.authority);
  const sameSessionOnly = requiresSameSession(options);
  const originalSessionId = record.acpSessionId;
  const originalAgentSessionId = record.agentSessionId;
  const originalAcpx = cloneSessionAcpxState(record.acpx);
  const desiredModeId = options.replacingMode ? undefined : getDesiredModeId(record.acpx);
  const desiredModelId = getDesiredModelId(record.acpx);
  const desiredConfigOptions = getDesiredConfigOptions(record.acpx);
  const storedProcessAlive = isProcessAlive(record.pid);

  logReconnectAttempt(record, storedProcessAlive, options.verbose);

  const reusingLoadedSession = await prepareReconnectClient(options);
  assertControlAuthority(options.authority);
  applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
  record.closed = false;
  record.closedAt = undefined;
  options.onConnectedRecord?.(record);

  const loadState = await loadOrCreateRuntimeSession({
    client,
    record,
    reusingLoadedSession,
    sameSessionOnly,
    timeoutMs: options.timeoutMs,
    authority: options.authority,
    retryAuthority: options.retrySignal ? { signal: options.retrySignal } : options.authority,
    promptRecorded: options.promptRecorded,
    strictResume: options.strictResume,
    onSessionReplacement: options.onSessionReplacement,
  });
  const {
    resumed,
    loadError,
    sessionId,
    createdFreshSession,
    pendingAgentSessionId,
    sessionModels,
  } = loadState;

  applyReconnectedModelState(
    record,
    sessionModels,
    loadState.configOptionsPresent,
    loadState.legacyModelMetadataPresent,
    createdFreshSession,
  );

  const retryAuthority = options.retrySignal ? loadState.retryAuthority : undefined;
  const preferenceReplay = await replaySessionPreferences({
    client,
    record,
    createdFreshSession,
    reusingLoadedSession,
    replacingConfigOption: options.replacingConfigOption,
    requestedModel: options.requestedModel,
    sessionId,
    pendingAgentSessionId,
    originalSessionId,
    originalAgentSessionId,
    originalAcpx,
    desiredModeId,
    reportedModeId: loadState.reportedModeId,
    retryAuthority,
    configOptionsPresent: loadState.configOptionsPresent,
    desiredModelId,
    desiredConfigOptions,
    sessionModels,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
    suppressWarnings: options.suppressWarnings,
    authority: options.authority,
  });

  applyReconnectedModelState(
    record,
    resolveModelsAfterReplay(preferenceReplay, sessionModels),
    resolveConfigOptionsPresenceAfterReplay(preferenceReplay, loadState.configOptionsPresent),
    loadState.legacyModelMetadataPresent,
    createdFreshSession,
  );

  options.onSessionIdResolved?.(sessionId);

  return {
    reusingLoadedSession,
    sessionId,
    agentSessionId: record.agentSessionId,
    resumed,
    loadError,
    ...(retryAuthority ? { retrySignal: options.retrySignal } : {}),
    ...(preferenceReplay.modelReplay.replayed ? { replayedModel: true } : {}),
  };
}

function resolveModelsAfterReplay(
  replay: PreferenceReplayResult,
  initialModels: SessionModelState | undefined,
): SessionModelState | undefined {
  const models = resolvePreModelReplayModels(replay.preModelMetadata, initialModels);
  if (replay.configReplay.replayed) {
    return (
      replay.configReplay.models ??
      preserveLegacyModels(replay.modelReplay.replayed ? replay.modelReplay.models : models)
    );
  }
  return replay.modelReplay.replayed ? replay.modelReplay.models : models;
}

function resolvePreModelReplayModels(
  preModelMetadata: PreferenceReplayResult["preModelMetadata"],
  initialModels: SessionModelState | undefined,
): SessionModelState | undefined {
  return preModelMetadata ? preModelMetadata.models : initialModels;
}

function preserveLegacyModels(
  models: SessionModelState | undefined,
): SessionModelState | undefined {
  return models && !models.configId ? models : undefined;
}

function resolveConfigOptionsPresenceAfterReplay(
  replay: PreferenceReplayResult,
  initiallyPresent: boolean,
): boolean {
  return (
    initiallyPresent ||
    replay.preModelMetadata?.configOptionsPresent === true ||
    replay.configReplay.replayed ||
    replay.modelReplay.configOptions !== undefined
  );
}

function applyReconnectedModelState(
  record: SessionRecord,
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"],
  configOptionsPresent: boolean,
  legacyModelMetadataPresent: boolean,
  createdFreshSession: boolean,
): void {
  clearOmittedFreshSessionConfigOptions(record, createdFreshSession, configOptionsPresent);
  if (sessionModels) {
    if (legacyModelMetadataPresent && !sessionModels.configId && record.acpx) {
      removeModelConfigOptions(record.acpx);
    }
    syncAdvertisedModelState(record, sessionModels);
  } else {
    clearRemovedModelState(record, legacyModelMetadataPresent || createdFreshSession);
  }
}

function clearOmittedFreshSessionConfigOptions(
  record: SessionRecord,
  createdFreshSession: boolean,
  configOptionsPresent: boolean,
): void {
  if (createdFreshSession && !configOptionsPresent && record.acpx) {
    delete record.acpx.config_options;
  }
}

function clearRemovedModelState(record: SessionRecord, shouldClear: boolean): void {
  if (shouldClear && record.acpx) {
    clearAdvertisedModelState(record.acpx);
  }
}

function logReconnectAttempt(
  record: SessionRecord,
  storedProcessAlive: boolean,
  verbose: boolean | undefined,
): void {
  if (!verbose) {
    return;
  }
  if (storedProcessAlive) {
    process.stderr.write(
      `[acpx] saved session pid ${record.pid} is running; reconnecting to saved ACP session\n`,
    );
    return;
  }
  if (record.pid) {
    process.stderr.write(
      `[acpx] saved session pid ${record.pid} is dead; respawning agent and attempting session reconnect\n`,
    );
  }
}

function replacesModel(
  replacingConfigOption: ConnectAndLoadSessionOptions["replacingConfigOption"],
  models: SessionModelState | undefined,
  originalAcpx: SessionRecord["acpx"],
): boolean {
  // Metadata may be omitted on resume; either advertisement identifies the
  // model replacement that must bypass obsolete model and config preferences.
  const key = replacingConfigOption?.key;
  return (
    key !== undefined &&
    (key === "model" ||
      key === models?.configId ||
      key === advertisedModelState(originalAcpx)?.configId)
  );
}

function acceptsSavedConfigValue(option: SessionConfigOption | undefined, value: string): boolean {
  if (!option || option.type !== "select") {
    return false;
  }
  return (
    option.currentValue === value ||
    option.options.some((entry) =>
      "options" in entry
        ? entry.options.some((choice) => choice.value === value)
        : entry.value === value,
    )
  );
}

function resolveReplacingConfigOptionId(
  replacement: ConnectAndLoadSessionOptions["replacingConfigOption"],
  record: SessionRecord,
): string | undefined {
  return replacement?.resolve?.(record) ?? replacement?.key;
}

type ReplaySessionPreferencesOptions = {
  client: AcpClient;
  record: SessionRecord;
  createdFreshSession: boolean;
  reusingLoadedSession: boolean;
  replacingConfigOption?: ConnectAndLoadSessionOptions["replacingConfigOption"];
  requestedModel?: ConnectAndLoadSessionOptions["requestedModel"];
  sessionId: string;
  pendingAgentSessionId: string | undefined;
  originalSessionId: string;
  originalAgentSessionId: string | undefined;
  originalAcpx: SessionRecord["acpx"];
  configOptionsPresent: boolean;
  desiredModeId: string | undefined;
  reportedModeId: string | undefined;
  retryAuthority?: AcpControlAuthority;
  desiredModelId: string | undefined;
  desiredConfigOptions: Record<string, string>;
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"];
  timeoutMs?: number;
  verbose?: boolean;
  suppressWarnings?: boolean;
  authority?: AcpControlAuthority;
};

function replayCatalog(
  params: ReplaySessionPreferencesOptions,
  preModelMetadata: PreferenceReplayResult["preModelMetadata"],
  modelReplay: ModelReplayResult,
): SessionConfigOption[] | undefined {
  return (
    modelReplay.configOptions ??
    (params.configOptionsPresent || preModelMetadata?.configOptionsPresent
      ? params.record.acpx?.config_options
      : undefined)
  );
}

function isSpeedReplacement(key: string | undefined): boolean {
  return key === "fast-mode" || key === "ultrafast-mode";
}

function configForReplay(
  params: ReplaySessionPreferencesOptions,
  modelReplay: ModelReplayResult,
  preModelMetadata: PreferenceReplayResult["preModelMetadata"],
  replacingModel: boolean,
) {
  const replacingKey = replacingModel
    ? undefined
    : resolveReplacingConfigOptionId(params.replacingConfigOption, params.record);
  // An omitted load catalog leaves the cached one on the record. Only translate against live options.
  const liveOptions = replayCatalog(params, preModelMetadata, modelReplay);
  const agent = params.client.initializeResult?.agentInfo;
  const original = params.originalAcpx ?? {};
  return {
    replacingKey,
    ...codexSpeedForReplay(
      agent?.name,
      replacingModel ? undefined : liveOptions,
      params.desiredConfigOptions,
      {
        previous: original.config_options,
        pending: original.pending_codex_speed,
        previousAgent: params.record.agentInfo,
        currentVersion: agent?.version,
        replacingSpeed: isSpeedReplacement(replacingKey),
        modelAcknowledged: replacingModel || modelReplay.configOptions !== undefined,
      },
    ),
  };
}

type ConfigReplayContext = Omit<
  Parameters<typeof replayDesiredConfigOptions>[0],
  "desiredConfigOptions" | "acceptedConfigOptions" | "replacingKey"
>;

function providerSelectionForReplay(
  params: ReplaySessionPreferencesOptions,
  liveOptions: SessionConfigOption[] | undefined,
  models: SessionModelState | undefined,
) {
  const provider = liveOptions?.find(isProviderConfigOption);
  if (!provider || provider.id === models?.configId) {
    return undefined;
  }
  const saved = params.desiredConfigOptions[provider.id];
  const replacement = params.replacingConfigOption;
  return {
    option: provider,
    saved,
    switching:
      replacement?.key === provider.id && replacement.value !== (saved ?? provider.currentValue),
  };
}

async function restoreSavedProvider(
  context: ConfigReplayContext,
  selection: ReturnType<typeof providerSelectionForReplay>,
  refreshCatalog: boolean,
): Promise<ConfigReplayResult> {
  if (
    !selection ||
    selection.saved === undefined ||
    (selection.saved === selection.option.currentValue && !refreshCatalog) ||
    selection.switching
  ) {
    return { replayed: false };
  }
  if (!acceptsSavedConfigValue(selection.option, selection.saved)) {
    throw new SessionConfigOptionReplayError(
      configReplayFailureMessage(
        selection.option.id,
        selection.saved,
        context.sessionId,
        new Error("The agent no longer offers this provider"),
      ),
      { retryable: false },
    );
  }
  return await replayDesiredConfigOptions({
    ...context,
    desiredConfigOptions: { [selection.option.id]: selection.saved },
  });
}

function canReplaceModelOnLiveProvider(
  params: ReplaySessionPreferencesOptions,
  models: SessionModelState | undefined,
): boolean {
  if (params.requestedModel) {
    const requested = resolveRequestedModelId({
      requestedModel: params.requestedModel.id,
      models,
      agentCommand: params.record.agentCommand,
    });
    return models?.availableModels.some((model) => model.modelId === requested) === true;
  }
  if (!replacesModel(params.replacingConfigOption, models, params.originalAcpx)) {
    return false;
  }
  const requested = params.replacingConfigOption?.value;
  return (
    !requested || models?.availableModels.some((model) => model.modelId === requested) === true
  );
}

function discardSupersededProvider(
  params: ReplaySessionPreferencesOptions,
  provider: ReturnType<typeof providerSelectionForReplay>,
  models: SessionModelState | undefined,
): void {
  if (
    params.requestedModel &&
    models &&
    provider &&
    provider.saved !== provider.option.currentValue &&
    params.record.acpx
  ) {
    // An explicit model chosen on the live provider must survive the next reconnect.
    clearDesiredConfigOption(params.record.acpx, provider.option.id);
  }
}

async function replayBeforeModel(
  params: ReplaySessionPreferencesOptions,
  context: ConfigReplayContext,
) {
  const modeMetadata = await replayDesiredMode({
    ...context,
    desiredModeId: resolveModeToReplay(params),
    createdFreshSession: params.createdFreshSession,
  });
  const initialModels = resolvePreModelReplayModels(modeMetadata, params.sessionModels);
  const provider = providerSelectionForReplay(
    params,
    replayCatalog(params, modeMetadata, { replayed: false }),
    initialModels,
  );
  // Restore the provider before validating the saved catalog. An explicit
  // replacement that the live provider offers still works with a pinned provider.
  const useLiveProvider = canReplaceModelOnLiveProvider(params, initialModels);
  if (useLiveProvider) {
    discardSupersededProvider(params, provider, initialModels);
  }
  // Some agents include controls in write acknowledgements that load omits.
  // Refresh those choices before replaying siblings when no model write will.
  const refreshCatalog =
    params.desiredModelId === undefined && Object.keys(params.desiredConfigOptions).length > 1;
  const providerReplay = await restoreSavedProvider(
    context,
    useLiveProvider ? undefined : provider,
    refreshCatalog,
  );
  const preModelMetadata = providerReplay.replayed
    ? {
        models: providerReplay.models ?? preserveLegacyModels(initialModels),
        configOptionsPresent: true,
      }
    : modeMetadata;
  return { provider, providerReplay, preModelMetadata };
}

async function applyExplicitModelOnResume(
  params: ReplaySessionPreferencesOptions,
  context: ConfigReplayContext,
  models: SessionModelState | undefined,
): Promise<ModelReplayResult> {
  const applied = await applyRequestedModelIfAdvertised({
    client: params.client,
    sessionId: params.sessionId,
    requestedModel: params.requestedModel?.id,
    models,
    agentCommand: params.record.agentCommand,
    timeoutMs: params.timeoutMs,
    authority: context.replay.authority,
    onWarning: params.requestedModel?.onWarning,
  });
  if (!applied.applied) {
    return { replayed: false };
  }
  context.replay.acknowledged = true;
  params.record.acpx = applyModelSelection(
    params.record.acpx,
    applied.modelId,
    applied.response,
    applied.resolvedModelId,
  );
  return {
    replayed: true,
    models: advertisedModelState(params.record.acpx),
    configOptions: applied.response?.configOptions,
  };
}

async function replayLoadedSessionControls(
  params: ReplaySessionPreferencesOptions,
  replay: ReplayState,
): Promise<PreferenceReplayResult> {
  const context = {
    client: params.client,
    record: params.record,
    sessionId: params.sessionId,
    replay,
    previousSessionId: params.originalSessionId,
    timeoutMs: params.timeoutMs,
    verbose: params.verbose,
  };
  const { provider, providerReplay, preModelMetadata } = await replayBeforeModel(params, context);
  const models = resolvePreModelReplayModels(preModelMetadata, params.sessionModels);
  const replacingModel = replacesModel(params.replacingConfigOption, models, params.originalAcpx);
  const modelReplay = params.requestedModel
    ? await applyExplicitModelOnResume(params, context, models)
    : await replayDesiredModel({
        ...context,
        desiredModelId: replacingModel || provider?.switching ? undefined : params.desiredModelId,
        models,
        createdFreshSession: params.createdFreshSession,
        suppressWarnings: params.suppressWarnings,
      });
  const config = configForReplay(params, modelReplay, preModelMetadata, replacingModel);
  const desiredAfterModel = { ...config.desired };
  if (provider) {
    delete desiredAfterModel[provider.option.id];
  }
  const configReplay = await replayDesiredConfigOptions({
    ...context,
    desiredConfigOptions: replacingModel ? {} : desiredAfterModel,
    acceptedConfigOptions: modelReplay.configOptions ?? providerReplay.configOptions,
    replacingKey: config.replacingKey,
  });
  reconcileReplayOptions(params.record, config);
  return { modelReplay, configReplay, preModelMetadata };
}

async function replaySessionPreferences(
  params: ReplaySessionPreferencesOptions,
): Promise<PreferenceReplayResult> {
  if (params.reusingLoadedSession) {
    return {
      modelReplay: { replayed: false },
      configReplay: { replayed: false },
    };
  }

  const replay = createReplayState(params.retryAuthority ?? params.authority);
  try {
    assertControlAuthority(replay.authority);
    // A recovered session can still block the turn while restoring saved settings.
    const restore = () => replayLoadedSessionControls(params, replay);
    const preferences = params.retryAuthority
      ? await params.client.withResumeRetry(restore)
      : await restore();
    params.record.acpSessionId = params.sessionId;
    params.record.agentSessionId = params.pendingAgentSessionId;
    return preferences;
  } catch (error) {
    settleFailedReplay(params, replay, error);
    assertControlAuthority(params.retryAuthority);
    if (params.verbose) {
      process.stderr.write(`[acpx] ${formatErrorMessage(error)}\n`);
    }
    throw error;
  }
}

function deferredSpeedKey(deferred: Record<string, string>, fastDisable?: boolean) {
  if (fastDisable || deferred["fast-mode"] === "on") {
    return "fast-mode";
  }
  if (deferred["ultrafast-mode"] !== undefined) {
    return "ultrafast-mode";
  }
  return "selector";
}

function reconcileReplayOptions(
  record: SessionRecord,
  { deferred, retireSpeedToggle, pendingFastDisable }: ReturnType<typeof codexSpeedForReplay>,
): void {
  if (retireSpeedToggle && record.acpx) {
    delete record.acpx.pending_codex_speed;
    clearDesiredConfigOption(record.acpx, "fast-mode");
    clearDesiredConfigOption(record.acpx, "ultrafast-mode");
  }
  if (deferred && record.acpx) {
    clearDesiredConfigOption(record.acpx, "fast-mode");
    clearDesiredConfigOption(record.acpx, "ultrafast-mode");
    record.acpx.pending_codex_speed = deferredSpeedKey(deferred, pendingFastDisable);
    // A model or sibling acknowledgement can remove choices unavailable on this connection.
    record.acpx.desired_config_options = { ...record.acpx.desired_config_options, ...deferred };
  }
}

function settleFailedReplay(
  params: ReplaySessionPreferencesOptions,
  replay: ReplayState,
  error: unknown,
): void {
  if (replay.isAuthorityFailure(error) && replay.acknowledged) {
    // Earlier replies already changed the agent; retain their accepted state.
    params.record.acpSessionId = params.sessionId;
    params.record.agentSessionId = params.pendingAgentSessionId;
  } else {
    restoreOriginalSessionState({
      record: params.record,
      sessionId: params.originalSessionId,
      agentSessionId: params.originalAgentSessionId,
    });
    params.record.acpx = cloneSessionAcpxState(params.originalAcpx);
  }
}

type RuntimeSessionLoadState = {
  sessionId: string;
  pendingAgentSessionId: string | undefined;
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"];
  configOptionsPresent: boolean;
  legacyModelMetadataPresent: boolean;
  /** Mode reported by a load or resume response. */
  reportedModeId?: string;
  retryAuthority?: AcpControlAuthority;
  resumed: boolean;
  createdFreshSession: boolean;
  loadError?: string;
};

async function loadOrCreateRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  reusingLoadedSession: boolean;
  sameSessionOnly: boolean;
  strictResume?: boolean;
  timeoutMs?: number;
  authority?: AcpControlAuthority;
  retryAuthority?: AcpControlAuthority;
  promptRecorded?: boolean;
  onSessionReplacement?: (sessionId?: string) => void;
}): Promise<RuntimeSessionLoadState> {
  if (params.reusingLoadedSession) {
    return {
      sessionId: params.record.acpSessionId,
      pendingAgentSessionId: params.record.agentSessionId,
      sessionModels: undefined,
      configOptionsPresent: false,
      legacyModelMetadataPresent: false,
      resumed: true,
      createdFreshSession: false,
    };
  }

  if (
    isOpenClawAcpAgent(
      params.record.agentCommand,
      params.record.agentArgv,
      params.client.initializeResult?.agentInfo?.name,
    )
  ) {
    return await loadRuntimeSession({ ...params, sameSessionOnly: true, strictResume: true }, true);
  }

  if (params.client.supportsResumeSession()) {
    return await loadRuntimeSession(params, true);
  }

  if (params.client.supportsLoadSession()) {
    return await loadRuntimeSession(params, false);
  }

  if (params.sameSessionOnly) {
    throw makeSessionResumeRequiredError({
      record: params.record,
      reason: "agent does not support session/resume or session/load",
    });
  }

  return await createFreshRuntimeSession(
    params.client,
    params.record,
    params.timeoutMs,
    params.authority,
    params.onSessionReplacement,
  );
}

async function loadRuntimeSession(
  params: {
    client: AcpClient;
    record: SessionRecord;
    sameSessionOnly: boolean;
    strictResume?: boolean;
    timeoutMs?: number;
    authority?: AcpControlAuthority;
    retryAuthority?: AcpControlAuthority;
    promptRecorded?: boolean;
    onSessionReplacement?: (sessionId?: string) => void;
  },
  resume: boolean,
): Promise<RuntimeSessionLoadState> {
  let retriedResumeCode: number | undefined;
  const attempt = new AbortController();
  try {
    const loadResult = await withTimeout(
      resume
        ? params.client.resumeSession(
            params.record.acpSessionId,
            params.record.cwd,
            params.authority,
            (code) => {
              retriedResumeCode = code;
              return {
                signal: attempt.signal,
                assertActive: () => assertControlAuthority(params.retryAuthority),
              };
            },
          )
        : params.client.loadSessionWithOptions(params.record.acpSessionId, params.record.cwd, {
            suppressReplayUpdates: true,
            ...(params.authority ? { authority: params.authority } : {}),
          }),
      params.timeoutMs,
    );
    reconcileAgentSessionId(params.record, loadResult.agentSessionId);
    applyConfigOptionsToRecord(params.record, loadResult);
    return {
      sessionId: params.record.acpSessionId,
      pendingAgentSessionId: params.record.agentSessionId,
      sessionModels: loadResult.models,
      configOptionsPresent: loadResult.configOptionsPresent,
      legacyModelMetadataPresent: loadResult.legacyModelMetadataPresent,
      reportedModeId: loadResult.currentModeId,
      retryAuthority: retriedResumeCode !== undefined ? params.retryAuthority : undefined,
      resumed: true,
      createdFreshSession: false,
    };
  } catch (error) {
    // A timed-out resume can still reply while the session record is being saved.
    attempt.abort(error);
    if (retriedResumeCode !== undefined) {
      assertControlAuthority(params.retryAuthority);
    }
    rethrowCancelledLoad(error, params.authority);
    return await recoverRuntimeSessionLoadFailure({ ...params, retriedResumeCode }, error);
  }
}

function rethrowCancelledLoad(error: unknown, authority?: AcpControlAuthority): void {
  const signal = authority?.signal;
  if (signal?.aborted && (error instanceof AgentDisconnectedError || error === signal.reason)) {
    throw signal.reason;
  }
}

async function recoverRuntimeSessionLoadFailure(
  params: {
    client: AcpClient;
    retriedResumeCode?: number;
    record: SessionRecord;
    sameSessionOnly: boolean;
    strictResume?: boolean;
    timeoutMs?: number;
    authority?: AcpControlAuthority;
    promptRecorded?: boolean;
    onSessionReplacement?: (sessionId?: string) => void;
  },
  error: unknown,
): Promise<RuntimeSessionLoadState> {
  if (normalizeOutputError(error).detailCode === "AUTH_REQUIRED") {
    throw error;
  }
  const loadError = formatErrorMessage(error);
  // An unsupported retry says nothing about the session. Keep the original resume evidence.
  const acp = extractAcpError(error);
  const recoveryCode = isUnsupportedSessionLoadAcpError(acp) ? params.retriedResumeCode : acp?.code;
  if (!canRecoverLoadWithFreshSession(params, error, recoveryCode)) {
    if (params.sameSessionOnly) {
      throw makeSessionResumeRequiredError({
        record: params.record,
        reason: loadError,
        cause: error,
        strictResume: params.strictResume,
        recoveryCode,
      });
    }
    throw error;
  }
  return {
    ...(await createFreshRuntimeSession(
      params.client,
      params.record,
      params.timeoutMs,
      params.authority,
      params.onSessionReplacement,
    )),
    loadError,
  };
}

function canRecoverLoadWithFreshSession(
  params: {
    retriedResumeCode?: number;
    record: SessionRecord;
    sameSessionOnly: boolean;
    promptRecorded?: boolean;
    strictResume?: boolean;
  },
  error: unknown,
  recoveryCode: number | undefined,
): boolean {
  if (params.strictResume) {
    return false;
  }
  if (!params.sameSessionOnly) {
    if (
      params.retriedResumeCode !== undefined &&
      !isUnpromptedNewSession(params.record, params.promptRecorded)
    ) {
      return false;
    }
    return shouldFallbackToNewSession(error, params.record);
  }
  return (
    isUnpromptedNewSession(params.record, params.promptRecorded) &&
    (recoveryCode === -32603 || recoveryCode === -32002)
  );
}

function isUnpromptedNewSession(record: SessionRecord, promptRecorded = false): boolean {
  // Prompt turns record their current User message before connecting; controls do not.
  return (
    record.acpx?.session_origin === "new" &&
    !record.importedFrom &&
    !sessionHasAgentMessages(record) &&
    !record.messages.includes("Resume") &&
    (promptRecorded ? sessionHasAtMostOneUserMessage(record) : !sessionHasUserMessages(record))
  );
}

async function createFreshRuntimeSession(
  client: AcpClient,
  record: SessionRecord,
  timeoutMs: number | undefined,
  authority?: AcpControlAuthority,
  onSessionReplacement?: (sessionId?: string) => void,
): Promise<RuntimeSessionLoadState> {
  onSessionReplacement?.();
  const createdSession = await withTimeout(client.createSession(record.cwd, authority), timeoutMs);
  onSessionReplacement?.(createdSession.sessionId);
  record.acpx = { ...record.acpx, session_origin: "new" };
  applyConfigOptionsToRecord(record, createdSession);
  return {
    sessionId: createdSession.sessionId,
    pendingAgentSessionId: createdSession.agentSessionId,
    sessionModels: createdSession.models,
    configOptionsPresent: createdSession.configOptionsPresent,
    legacyModelMetadataPresent: createdSession.legacyModelMetadataPresent,
    resumed: false,
    createdFreshSession: true,
  };
}
