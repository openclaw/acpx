import type {
  SessionConfigOption,
  SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { SessionCreateResult, SessionLoadResult } from "../acp/client.js";
import { hasLegacyCodexSpeedOptions } from "../acp/codex-compat.js";
import { modelStateFromConfigOptions } from "../acp/model-support.js";
import type { SessionAcpxState, SessionRecord } from "../types.js";
import { cloneSessionAcpxState } from "./conversation-model.js";
import { clearDesiredConfigOption, syncAdvertisedModelState } from "./mode-preference.js";
import {
  currentModelIdFromSetModelResponse,
  type applyRequestedModelIfAdvertised,
} from "./model-application.js";
import { advertisedModelState, applyConfigOptionsModelState } from "./model-state.js";

type ConfigOptionsResult = Pick<SessionCreateResult | SessionLoadResult, "configOptions">;

export function applyConfigOptionsToState(
  state: SessionAcpxState | undefined,
  configOptions: SessionConfigOption[],
): SessionAcpxState {
  const acpxState: SessionAcpxState = cloneSessionAcpxState(state) ?? {};
  applyConfigOptionsModelState(acpxState, configOptions);
  return acpxState;
}

export function applyConfigOptionsToRecord(
  record: SessionRecord,
  result: ConfigOptionsResult | undefined,
): void {
  const configOptions = result?.configOptions;
  if (!Array.isArray(configOptions)) {
    return;
  }

  record.acpx = applyConfigOptionsToState(record.acpx, configOptions);
}

export function applyInitialModelSelection(
  record: SessionRecord,
  originalModels: SessionCreateResult["models"],
  modelApplication: Awaited<ReturnType<typeof applyRequestedModelIfAdvertised>>,
): void {
  applyConfigOptionsToRecord(record, modelApplication.response);
  const configOptions = modelApplication.response?.configOptions;
  syncAdvertisedModelState(
    record,
    Array.isArray(configOptions) ? modelStateFromConfigOptions(configOptions) : originalModels,
  );
  if (modelApplication.applied) {
    record.acpx = applyModelSelection(
      record.acpx,
      modelApplication.modelId,
      modelApplication.response,
      modelApplication.resolvedModelId,
    );
  }
}

function applyAcceptedConfigOptions(
  state: SessionAcpxState | undefined,
  response: SetSessionConfigOptionResponse | undefined,
  selection: { configId: string | undefined; value: string },
): SessionAcpxState {
  const next = cloneSessionAcpxState(state) ?? {};
  if (!Array.isArray(response?.configOptions)) {
    // Only a list can replace the catalog; other replies acknowledge the selection.
    const option = next.config_options?.find((entry) => entry.id === selection.configId);
    if (option) {
      option.currentValue = selection.value;
    }
    return next;
  }
  applyConfigOptionsModelState(next, response.configOptions);
  reconcileDesiredConfigOptions(next, response.configOptions);
  return next;
}

function retainPendingSpeed(entries: Array<[string, string]>, state: SessionAcpxState) {
  const key = pendingSpeedKey(state);
  const value = state.desired_config_options?.[key];
  if (value !== undefined) {
    entries.push([key, value]);
  }
}

function reconcileDesiredConfigOptions(
  state: SessionAcpxState,
  configOptions: SessionConfigOption[],
): void {
  if (!state.desired_config_options) {
    return;
  }
  // A control response can change sibling options. Reconcile only saved
  // selections; new/load snapshots must not replace preferences with defaults.
  const desiredEntries: Array<[string, string]> = [];
  for (const option of configOptions) {
    if (
      typeof option.currentValue === "string" &&
      Object.hasOwn(state.desired_config_options, option.id)
    ) {
      desiredEntries.push([option.id, option.currentValue]);
    }
  }
  // A sibling acknowledgement cannot resolve a speed choice deferred by reconnect.
  if (state.pending_codex_speed) {
    retainPendingSpeed(desiredEntries, state);
  }
  if (desiredEntries.length > 0) {
    state.desired_config_options = Object.fromEntries(desiredEntries);
  } else {
    delete state.desired_config_options;
  }
}

export function applyModelSelection(
  state: SessionAcpxState | undefined,
  modelId: string,
  response: SetSessionConfigOptionResponse | undefined,
  resolvedModelId = modelId,
): SessionAcpxState {
  const modelConfigId = advertisedModelState(state)?.configId;
  const next = applyAcceptedConfigOptions(state, response, {
    configId: modelConfigId,
    value: resolvedModelId,
  });
  next.session_options = { ...next.session_options, model: modelId };
  next.current_model_id = currentModelIdFromSetModelResponse(response, resolvedModelId);
  clearDesiredConfigOption(next, modelConfigId ?? advertisedModelState(next)?.configId);
  return next;
}

function isModelConfigSelection(
  configId: string,
  response: SetSessionConfigOptionResponse,
  modelConfigId: string | undefined,
): boolean {
  return (
    configId === modelConfigId ||
    configId === modelStateFromConfigOptions(response?.configOptions)?.configId
  );
}

export function isProviderConfigOption(
  option: SessionConfigOption,
): option is Extract<SessionConfigOption, { type: "select" }> {
  return (
    option.type === "select" &&
    option.id === "provider" &&
    (option.category === "_provider" || option.category === "model")
  );
}

function reportedProvider(configId: string, response: SetSessionConfigOptionResponse) {
  const options = response?.configOptions;
  if (configId === "provider" && Array.isArray(options)) {
    return options.find(isProviderConfigOption);
  }
  return undefined;
}

function reconcileProviderModel(
  before: SessionAcpxState | undefined,
  after: SessionAcpxState,
  configId: string,
  response: SetSessionConfigOptionResponse,
): void {
  const provider = reportedProvider(configId, response);
  const savedProvider = before?.desired_config_options?.provider;
  const settings = after.session_options;
  if (
    provider &&
    settings &&
    provider.currentValue !== savedProvider &&
    settings.model !== after.current_model_id
  ) {
    // The provider accepted a different model while switching catalogs.
    delete settings.model;
  }
}

export function applyConfigOptionSelection(
  state: SessionAcpxState | undefined,
  configId: string,
  value: string,
  response: SetSessionConfigOptionResponse,
  modelConfigId = advertisedModelState(state)?.configId,
  resolvedValue = value,
): SessionAcpxState {
  if (isModelConfigSelection(configId, response, modelConfigId)) {
    return applyModelSelection(state, value, response, resolvedValue);
  }
  const next = cloneSessionAcpxState(state) ?? {};
  replacePendingSpeed(next, configId, value, response?.configOptions);
  next.desired_config_options = { ...next.desired_config_options, [configId]: value };
  const accepted = applyAcceptedConfigOptions(next, response, { configId, value });
  reconcileProviderModel(state, accepted, configId, response);
  return accepted;
}

function replacePendingSpeed(
  state: SessionAcpxState,
  key: string,
  value: string,
  options?: SessionConfigOption[],
): void {
  if (!state.pending_codex_speed || !["fast-mode", "ultrafast-mode"].includes(key)) {
    return;
  }
  // Enabling a legacy tier supersedes the other one. Disabling it is independent.
  if (value === "off" && hasLegacyCodexSpeedOptions(options ?? state.config_options)) {
    acknowledgeToggleOff(state, key);
    return;
  }
  delete state.pending_codex_speed;
  clearDesiredConfigOption(state, "fast-mode");
  clearDesiredConfigOption(state, "ultrafast-mode");
}

function pendingSpeedKey(state: SessionAcpxState) {
  return state.pending_codex_speed === "ultrafast-mode" ? "ultrafast-mode" : "fast-mode";
}

function acknowledgeToggleOff(state: SessionAcpxState, key: string): void {
  // A deferred combined Ultrafast choice uses the Fast key until we encounter a legacy control.
  const desired = state.desired_config_options;
  if (state.pending_codex_speed === "selector" && desired?.["fast-mode"] === "ultrafast") {
    delete desired["fast-mode"];
    desired["ultrafast-mode"] = "on";
    state.pending_codex_speed = "ultrafast-mode";
  }
  if (key === pendingSpeedKey(state)) {
    delete state.pending_codex_speed;
  }
}
