import { opaqueCompactionId } from "../../prompt-content.js";
import { advertisedModelState } from "../../session/model-state.js";
import type { SessionAcpxState, SessionRecord, SessionTokenUsage } from "../../types.js";
import type {
  AcpRuntimeAvailableCommand,
  AcpRuntimeCompaction,
  AcpRuntimeSessionModels,
  AcpRuntimeSessionUsage,
  AcpRuntimeStatus,
  AcpRuntimeUsageBreakdown,
} from "../public/contract.js";
import { asOptionalString } from "../public/shared.js";

export function runtimeStatusFromRecord(record: SessionRecord): AcpRuntimeStatus {
  return {
    ...(record.lastRequestId ? { lastRequestId: record.lastRequestId } : {}),
    summary: statusSummary(record),
    acpxRecordId: record.acpxRecordId,
    backendSessionId: record.acpSessionId,
    agentSessionId: record.agentSessionId,
    ...buildModelsField(record),
    ...buildUsageField(record),
    ...buildAvailableCommandsField(record),
    ...buildCompactionsField(record),
    details: {
      cwd: record.cwd,
      ...(record.title ? { title: record.title } : {}),
      lastUsedAt: record.lastUsedAt,
      closed: record.closed === true,
      ...(record.acpx?.config_options !== undefined
        ? { configOptions: structuredClone(record.acpx.config_options) }
        : {}),
    },
  };
}

function statusSummary(record: SessionRecord): string {
  const parts = [
    `session=${record.acpxRecordId}`,
    `backendSessionId=${record.acpSessionId}`,
    record.agentSessionId ? `agentSessionId=${record.agentSessionId}` : null,
    record.pid != null ? `pid=${record.pid}` : null,
    record.closed ? "closed" : "open",
  ].filter(Boolean);
  return parts.join(" ");
}

function buildModelsField(record: SessionRecord): { models?: AcpRuntimeSessionModels } {
  const { available_models: available = [], current_model_id: currentModelId } = record.acpx ?? {};
  if (available.length === 0 && currentModelId === undefined) {
    return {};
  }
  return {
    models: {
      ...(currentModelId !== undefined ? { currentModelId } : {}),
      availableModelIds: [...available],
      ...buildModelNamesField(record.acpx),
    },
  };
}

function buildModelNamesField(
  state: SessionAcpxState | undefined,
): Pick<AcpRuntimeSessionModels, "availableModels"> {
  const models = advertisedModelState(state);
  return models && (models.configId || state?.available_model_names !== undefined)
    ? { availableModels: models.availableModels }
    : {};
}

function tokenUsageToBreakdown(
  usage: SessionTokenUsage | undefined,
): AcpRuntimeUsageBreakdown | undefined {
  if (!usage) {
    return undefined;
  }
  const breakdown: AcpRuntimeUsageBreakdown = {};
  assignUsageBreakdownField(breakdown, "inputTokens", usage.input_tokens);
  assignUsageBreakdownField(breakdown, "outputTokens", usage.output_tokens);
  assignUsageBreakdownField(breakdown, "cachedReadTokens", usage.cache_read_input_tokens);
  assignUsageBreakdownField(breakdown, "cachedWriteTokens", usage.cache_creation_input_tokens);
  assignUsageBreakdownField(breakdown, "thoughtTokens", usage.thought_tokens);
  assignUsageBreakdownField(breakdown, "totalTokens", usage.total_tokens);
  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
}

function assignUsageBreakdownField(
  breakdown: AcpRuntimeUsageBreakdown,
  key: keyof AcpRuntimeUsageBreakdown,
  value: number | undefined,
): void {
  if (value !== undefined) {
    breakdown[key] = value;
  }
}

function buildUsageField(record: SessionRecord): { usage?: AcpRuntimeSessionUsage } {
  const cumulative = tokenUsageToBreakdown(record.cumulative_token_usage);
  const perRequestEntries = Object.entries(record.request_token_usage ?? {})
    .map(([id, value]) => [id, tokenUsageToBreakdown(value)] as const)
    .filter(
      (entry): entry is readonly [string, AcpRuntimeUsageBreakdown] => entry[1] !== undefined,
    );
  const perRequest =
    perRequestEntries.length > 0 ? Object.fromEntries(perRequestEntries) : undefined;
  const cost = record.cumulative_cost;
  const usage: AcpRuntimeSessionUsage = {
    ...(cumulative ? { cumulative } : {}),
    ...(cost ? { cost } : {}),
    ...(perRequest ? { perRequest } : {}),
  };
  return Object.keys(usage).length > 0 ? { usage } : {};
}

function buildAvailableCommandsField(record: SessionRecord): {
  availableCommands?: AcpRuntimeAvailableCommand[];
} {
  const commands = record.acpx?.available_commands as readonly unknown[] | undefined;
  if (!commands || commands.length === 0) {
    return {};
  }
  const availableCommands = commands
    .map((command) => runtimeAvailableCommand(command))
    .filter((command): command is AcpRuntimeAvailableCommand => command !== undefined);
  return availableCommands.length > 0 ? { availableCommands } : {};
}

function runtimeAvailableCommand(command: unknown): AcpRuntimeAvailableCommand | undefined {
  if (typeof command === "string") {
    const name = command.trim();
    return name ? { name } : undefined;
  }
  const record = commandRecord(command);
  if (!record) {
    return undefined;
  }
  const name = asOptionalString(record.name);
  if (!name) {
    return undefined;
  }
  const runtimeCommand: AcpRuntimeAvailableCommand = { name };
  const description = asOptionalString(record.description);
  if (description) {
    runtimeCommand.description = description;
  }
  if (typeof record.has_input === "boolean") {
    runtimeCommand.hasInput = record.has_input;
  }
  return runtimeCommand;
}

function commandRecord(
  value: unknown,
): { name?: unknown; description?: unknown; has_input?: unknown } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value;
}

function buildCompactionsField(record: SessionRecord): {
  compactions?: AcpRuntimeCompaction[];
} {
  const compactions = record.acpx?.compactions;
  if (!compactions || compactions.length === 0) {
    return {};
  }
  const normalized = compactions
    .map((compaction) => runtimeCompaction(compaction))
    .filter((compaction): compaction is AcpRuntimeCompaction => compaction !== undefined);
  return normalized.length > 0 ? { compactions: normalized } : {};
}

function runtimeCompaction(compaction: unknown): AcpRuntimeCompaction | undefined {
  const record = compactionRecord(compaction);
  if (!record) {
    return undefined;
  }
  const compactionId = opaqueCompactionId(record.compaction_id);
  const status = asOptionalString(record.status);
  if (!compactionId || !status) {
    return undefined;
  }
  return {
    compactionId,
    status,
    ...optionalCompactionFields(record),
  };
}

type CompactionRecordShape = {
  compaction_id?: unknown;
  status?: unknown;
  summary?: unknown;
  error?: unknown;
  after_messages?: unknown;
};

function compactionRecord(compaction: unknown): CompactionRecordShape | undefined {
  if (!compaction || typeof compaction !== "object" || Array.isArray(compaction)) {
    return undefined;
  }
  return compaction;
}

function optionalCompactionFields(record: CompactionRecordShape): Partial<AcpRuntimeCompaction> {
  // Summary is display content: surface it verbatim, matching the persisted state.
  const summary = asVerbatimString(record.summary);
  const error = asOptionalString(record.error);
  const afterMessages = asAfterMessages(record.after_messages);
  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(error ? { error } : {}),
    ...(afterMessages !== undefined ? { afterMessages } : {}),
  };
}

function asAfterMessages(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

function asVerbatimString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
