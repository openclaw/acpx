import type {
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import { sessionUpdateHasRequiredFields } from "../../acp/jsonrpc.js";
import { compactionSummaryText } from "../../prompt-content.js";
import type {
  AcpRuntimeAvailableCommand,
  AcpRuntimeCompaction,
  AcpRuntimeEvent,
  AcpRuntimePlanEntry,
  AcpRuntimeUsageBreakdown,
  AcpRuntimeUsageCost,
  AcpSessionUpdateTag,
  AcpTextDeltaOriginMeta,
} from "./contract.js";
import { asOptionalString, asString, asTrimmedString, isRecord } from "./shared.js";

const TOOL_OUTPUT_SUMMARY_MAX_CHARS = 500;

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveStatusTextForTag(params: {
  tag: AcpSessionUpdateTag;
  payload: Record<string, unknown>;
}): string | null {
  const resolver = STATUS_TEXT_RESOLVERS[params.tag];
  return resolver ? resolver(params.payload) : null;
}

type StatusTextResolver = (payload: Record<string, unknown>) => string | null;

const STATUS_TEXT_RESOLVERS: Partial<Record<AcpSessionUpdateTag, StatusTextResolver>> = {
  available_commands_update: availableCommandsStatusText,
  current_mode_update: currentModeStatusText,
  config_option_update: configOptionStatusText,
  session_info_update: sessionInfoStatusText,
};

function availableCommandsStatusText(payload: Record<string, unknown>): string {
  const commands = Array.isArray(payload.availableCommands) ? payload.availableCommands : [];
  return commands.length > 0
    ? `available commands updated (${commands.length})`
    : "available commands updated";
}

function currentModeStatusText(payload: Record<string, unknown>): string {
  const mode =
    asTrimmedString(payload.currentModeId) ||
    asTrimmedString(payload.modeId) ||
    asTrimmedString(payload.mode);
  return mode ? `mode updated: ${mode}` : "mode updated";
}

function configOptionStatusText(payload: Record<string, unknown>): string {
  const id = asTrimmedString(payload.id) || asTrimmedString(payload.configOptionId);
  const value =
    asTrimmedString(payload.currentValue) ||
    asTrimmedString(payload.value) ||
    asTrimmedString(payload.optionValue);
  if (id && value) {
    return `config updated: ${id}=${value}`;
  }
  return id ? `config updated: ${id}` : "config updated";
}

function sessionInfoStatusText(payload: Record<string, unknown>): string {
  return asTrimmedString(payload.summary) || asTrimmedString(payload.message) || "session updated";
}

function compactionStatusText(compaction: AcpRuntimeCompaction): string {
  // Read the normalized event: summary chunks carry no status, even when the
  // wire payload has an extra one.
  const status = compaction.status?.trim();
  return status ? `compaction ${status}` : "compaction summary";
}

function planStatusText(payload: Record<string, unknown>): string | null {
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  const first = entries.find((entry) => isRecord(entry));
  const content = asTrimmedString(first?.content);
  return content ? `plan: ${content}` : null;
}

function isPlanEntryStatus(value: string): value is AcpRuntimePlanEntry["status"] {
  return value === "pending" || value === "in_progress" || value === "completed";
}

function isPlanEntryPriority(value: string): value is NonNullable<AcpRuntimePlanEntry["priority"]> {
  return value === "high" || value === "medium" || value === "low";
}

function planUpdateEvent(payload: Record<string, unknown>): AcpRuntimeEvent | null {
  const raw = payload.entries;
  const entries = normalizePlanEntries(raw);
  if (Array.isArray(raw) && raw.length === 0) {
    // An explicit empty snapshot clears the host's previous plan.
    return { type: "status", text: "plan updated", tag: "plan", entries: [] };
  }
  // Preserve legacy summaries, including entries without a valid status.
  const text =
    planStatusText(payload) ?? (entries.length > 0 ? `plan: ${entries[0]?.content}` : null);
  if (!text) {
    return null;
  }
  return {
    type: "status",
    text,
    tag: "plan",
    ...(entries.length > 0 ? { entries } : {}),
  };
}

function normalizePlanEntries(value: unknown): AcpRuntimePlanEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: AcpRuntimePlanEntry[] = [];
  for (const entry of value) {
    const normalized = normalizePlanEntry(entry);
    if (normalized) {
      entries.push(normalized);
    }
  }
  return entries;
}

function normalizePlanEntry(value: unknown): AcpRuntimePlanEntry | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const content = asTrimmedString(value.content);
  const status = asTrimmedString(value.status);
  if (!content || !isPlanEntryStatus(status)) {
    return undefined;
  }
  const priority = asTrimmedString(value.priority);
  return {
    content,
    status,
    ...(isPlanEntryPriority(priority) ? { priority } : {}),
  };
}

/**
 * Documented allowlist for text_delta.meta origin fields.
 * Only these keys may be copied from ACP update `_meta`.
 * Unknown keys (including secret-like producer-controlled names) are dropped.
 */
const ORIGIN_META_KEYS = [
  "origin",
  "kind",
  "source",
] as const satisfies readonly (keyof AcpTextDeltaOriginMeta)[];

/**
 * Preserve a fail-closed subset of ACP update origin fields for text_delta
 * consumers. Empty or unusable values are omitted rather than inferred.
 */
function extractTextDeltaOrigin(payload: Record<string, unknown>): {
  messageId?: string;
  meta?: AcpTextDeltaOriginMeta;
} {
  const messageId = asString(payload.messageId);
  const meta = sanitizeOriginMeta(payload._meta);
  return {
    ...(messageId?.trim() ? { messageId } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Copy only allowlisted string origin keys from wire `_meta`.
 * Nested objects, arrays, non-strings, and unknown keys are dropped.
 */
function sanitizeOriginMeta(value: unknown): AcpTextDeltaOriginMeta | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const out: AcpTextDeltaOriginMeta = {};
  for (const key of ORIGIN_META_KEYS) {
    const entry = value[key];
    if (typeof entry !== "string") {
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    out[key] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveTextChunk(params: {
  payload: Record<string, unknown>;
  stream: "output" | "thought";
  tag: AcpSessionUpdateTag;
}): AcpRuntimeEvent | null {
  const origin = extractTextDeltaOrigin(params.payload);
  const contentRaw = params.payload.content;
  if (isRecord(contentRaw)) {
    const contentType = asTrimmedString(contentRaw.type);
    if (contentType && contentType !== "text") {
      return null;
    }
    const text = asString(contentRaw.text);
    if (text && text.length > 0) {
      return {
        type: "text_delta",
        text,
        stream: params.stream,
        tag: params.tag,
        ...origin,
      };
    }
  }
  const text = asString(params.payload.text);
  if (!text || text.length === 0) {
    return null;
  }
  return {
    type: "text_delta",
    text,
    stream: params.stream,
    tag: params.tag,
    ...origin,
  };
}

function readFirstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = asOptionalString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function readFirstStringArray(
  record: Record<string, unknown>,
  keys: readonly string[],
): string[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (!Array.isArray(value)) {
      continue;
    }
    const entries = value
      .map((entry) => asOptionalString(entry))
      .filter((entry): entry is string => entry !== undefined);
    if (entries.length > 0) {
      return entries;
    }
  }
  return undefined;
}

function summarizeToolInput(rawInput: unknown): string | undefined {
  if (rawInput == null) {
    return undefined;
  }
  if (
    typeof rawInput === "string" ||
    typeof rawInput === "number" ||
    typeof rawInput === "boolean"
  ) {
    return String(rawInput);
  }
  if (!isRecord(rawInput)) {
    return undefined;
  }

  const command = readFirstString(rawInput, ["command", "cmd", "program"]);
  const args = readFirstStringArray(rawInput, ["args", "arguments"]);
  if (command) {
    return [command, ...(args ?? [])].join(" ");
  }

  return readFirstString(rawInput, [
    "path",
    "file",
    "filePath",
    "filepath",
    "target",
    "uri",
    "url",
    "query",
    "pattern",
    "text",
    "search",
  ]);
}

function truncateToolSummary(value: string): string {
  if (value.length <= TOOL_OUTPUT_SUMMARY_MAX_CHARS) {
    return value;
  }
  let end = TOOL_OUTPUT_SUMMARY_MAX_CHARS - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}…`;
}

function readToolContentText(value: unknown): string | undefined {
  const record = isRecord(value) ? value : undefined;
  if (!record) {
    return undefined;
  }
  if (record.type === "content") {
    return readToolContentText(record.content);
  }
  const reader = toolContentTextReader(String(record.type));
  return reader?.(record);
}

type ToolContentTextReader = (record: Record<string, unknown>) => string | undefined;

const TOOL_CONTENT_TEXT_READERS: Record<string, ToolContentTextReader> = {
  text: (record) => asString(record.text),
  audio: (record) => `[audio] ${asOptionalString(record.mimeType) || "audio"}`,
  resource_link: (record) =>
    asOptionalString(record.title) || asOptionalString(record.name) || asOptionalString(record.uri),
  resource: (record) => {
    const resource = isRecord(record.resource) ? record.resource : undefined;
    return asString(resource?.text) || asOptionalString(resource?.uri);
  },
  diff: (record) => `diff ${asOptionalString(record.path) || "file"}`,
  terminal: (record) => {
    const terminalId = asOptionalString(record.terminalId) || asOptionalString(record.id);
    return terminalId ? `[terminal] ${terminalId}` : "[terminal]";
  },
};

function toolContentTextReader(type: string): ToolContentTextReader | undefined {
  return Object.hasOwn(TOOL_CONTENT_TEXT_READERS, type)
    ? TOOL_CONTENT_TEXT_READERS[type]
    : undefined;
}

function summarizeToolContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const fragments = content
    .map((entry) => readToolContentText(entry)?.trim())
    .filter((entry): entry is string => Boolean(entry));
  if (fragments.length === 0) {
    return undefined;
  }
  return truncateToolSummary([...new Set(fragments)].join("\n"));
}

function summarizeToolOutput(rawOutput: unknown): string | undefined {
  if (rawOutput == null) {
    return undefined;
  }
  if (isScalarToolOutput(rawOutput)) {
    return truncateToolSummary(String(rawOutput));
  }
  const record = isRecord(rawOutput) ? rawOutput : undefined;
  if (!record) {
    return undefined;
  }
  return (
    truncateToolSummary(
      readFirstString(record, ["text", "message", "error", "stdout", "stderr", "content"]) ?? "",
    ) || undefined
  );
}

function isScalarToolOutput(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function readToolKind(value: unknown): ToolKind | undefined {
  const kind = asOptionalString(value);
  return kind && TOOL_KINDS.has(kind) ? (kind as ToolKind) : undefined;
}

const TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "fetch",
  "think",
  "switch_mode",
  "other",
]);

function resolveToolCallTitle(
  payload: Record<string, unknown>,
  tag: AcpSessionUpdateTag,
): { title?: string; displayTitle: string } {
  const explicitTitle = asTrimmedString(payload.title);
  const displayTitle = explicitTitle || "tool call";
  return {
    title: tag === "tool_call_update" ? explicitTitle : displayTitle,
    displayTitle,
  };
}

function createToolCallEvent(params: {
  payload: Record<string, unknown>;
  tag: AcpSessionUpdateTag;
}): AcpRuntimeEvent {
  const { title, displayTitle } = resolveToolCallTitle(params.payload, params.tag);
  const status = asTrimmedString(params.payload.status);
  const inputSummary = summarizeToolInput(params.payload.rawInput);
  const outputSummary =
    summarizeToolContent(params.payload.content) ?? summarizeToolOutput(params.payload.rawOutput);
  const toolCallId = asString(params.payload.toolCallId);
  const kind = readToolKind(params.payload.kind);
  const summaryText = status ? `${displayTitle} (${status})` : displayTitle;
  const detailSummary =
    params.tag === "tool_call_update"
      ? (outputSummary ?? inputSummary)
      : (inputSummary ?? outputSummary);
  const event: AcpRuntimeEvent = {
    type: "tool_call",
    text: detailSummary ? `${summaryText}: ${detailSummary}` : summaryText,
    tag: params.tag,
  };
  assignToolCallEventMetadata(event, params.payload, { title, toolCallId, status, kind });
  return event;
}

function assignToolCallEventMetadata(
  event: AcpRuntimeEvent,
  payload: Record<string, unknown>,
  values: { title?: string; toolCallId?: string; status?: string; kind?: ToolKind },
): void {
  if (event.type !== "tool_call") {
    return;
  }
  if (values.toolCallId) {
    event.toolCallId = values.toolCallId;
  }
  if (values.status) {
    event.status = values.status;
  }
  if (values.title) {
    event.title = values.title;
  }
  if (values.kind) {
    event.kind = values.kind;
  }
  assignForwardedToolPayload(event, payload);
}

function assignForwardedToolPayload(
  event: Extract<AcpRuntimeEvent, { type: "tool_call" }>,
  payload: Record<string, unknown>,
): void {
  // Tool payloads remain detached JSON snapshots, including omission of undefined fields.
  const snapshot = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  if (Array.isArray(snapshot.locations)) {
    event.locations = snapshot.locations as ToolCallLocation[];
  }
  if (Object.prototype.hasOwnProperty.call(snapshot, "rawInput")) {
    event.rawInput = snapshot.rawInput;
  }
  if (Object.prototype.hasOwnProperty.call(snapshot, "rawOutput")) {
    event.rawOutput = snapshot.rawOutput;
  }
  if (Array.isArray(snapshot.content)) {
    event.content = snapshot.content as ToolCallContent[];
  }
}

export function runtimeEventFromMessage(message: unknown): AcpRuntimeEvent | null {
  if (!isRecord(message)) {
    return null;
  }
  if (asTrimmedString(message.method) !== "session/update") {
    return message.type === "client_operation" ? clientOperationEvent(message) : null;
  }
  const params = message.params;
  if (!isRecord(params) || !isRecord(params.update)) {
    return null;
  }
  const payload = params.update;
  const parser = promptEventParser(asTrimmedString(payload.sessionUpdate));
  return parser ? parser(payload) : null;
}

type PromptEventParser = (payload: Record<string, unknown>) => AcpRuntimeEvent | null;

const PROMPT_EVENT_PARSERS: Record<string, PromptEventParser> = {
  tool_call: (payload) => createToolCallEvent({ payload, tag: "tool_call" }),
  tool_call_update: (payload) => createToolCallEvent({ payload, tag: "tool_call_update" }),
  agent_message_chunk: (payload) =>
    resolveTextChunk({ payload, stream: "output", tag: "agent_message_chunk" }),
  agent_thought_chunk: (payload) =>
    resolveTextChunk({ payload, stream: "thought", tag: "agent_thought_chunk" }),
  usage_update: usageUpdateEvent,
  available_commands_update: availableCommandsUpdateEvent,
  current_mode_update: (payload) => statusUpdateEvent("current_mode_update", payload),
  config_option_update: (payload) => statusUpdateEvent("config_option_update", payload),
  session_info_update: (payload) => statusUpdateEvent("session_info_update", payload),
  plan: planUpdateEvent,
  compaction_update: (payload) => compactionUpdateEvent("compaction_update", payload),
  compaction_summary_chunk: (payload) => compactionUpdateEvent("compaction_summary_chunk", payload),
};

function promptEventParser(type: string): PromptEventParser | undefined {
  return Object.hasOwn(PROMPT_EVENT_PARSERS, type) ? PROMPT_EVENT_PARSERS[type] : undefined;
}

function usageUpdateEvent(payload: Record<string, unknown>): AcpRuntimeEvent {
  const used = asOptionalFiniteNumber(payload.used);
  const size = asOptionalFiniteNumber(payload.size);
  const meta = isRecord(payload._meta) ? payload._meta : undefined;
  return buildUsageUpdateEvent({
    used,
    size,
    cost: normalizeUsageCost(payload.cost),
    breakdown: normalizeUsageBreakdown(meta?.usage),
  });
}

function buildUsageUpdateEvent(parts: {
  used: number | undefined;
  size: number | undefined;
  cost: AcpRuntimeUsageCost | undefined;
  breakdown: AcpRuntimeUsageBreakdown | undefined;
}): AcpRuntimeEvent {
  const { used, size, cost, breakdown } = parts;
  const text = used != null && size != null ? `usage updated: ${used}/${size}` : "usage updated";
  return {
    type: "status",
    text,
    tag: "usage_update",
    ...(used != null ? { used } : {}),
    ...(size != null ? { size } : {}),
    ...(cost ? { cost } : {}),
    ...(breakdown ? { breakdown } : {}),
  };
}

function availableCommandsUpdateEvent(payload: Record<string, unknown>): AcpRuntimeEvent | null {
  const raw = Array.isArray(payload.availableCommands) ? payload.availableCommands : [];
  const availableCommands: AcpRuntimeAvailableCommand[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = asTrimmedString(entry.name);
    if (!name) {
      continue;
    }
    const description = asTrimmedString(entry.description);
    availableCommands.push({
      name,
      ...(description ? { description } : {}),
      hasInput: entry.input != null,
    });
  }
  const text =
    availableCommands.length > 0
      ? `available commands updated (${availableCommands.length})`
      : "available commands updated";
  return {
    type: "status",
    text,
    tag: "available_commands_update",
    availableCommands,
  };
}

function normalizeUsageCost(value: unknown): AcpRuntimeUsageCost | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const amount = asOptionalFiniteNumber(value.amount);
  const currency = asTrimmedString(value.currency);
  if (amount == null && !currency) {
    return undefined;
  }
  return {
    ...(amount != null ? { amount } : {}),
    ...(currency ? { currency } : {}),
  };
}

const USAGE_BREAKDOWN_FIELDS: ReadonlyArray<readonly [keyof AcpRuntimeUsageBreakdown, string[]]> = [
  ["inputTokens", ["inputTokens", "input_tokens"]],
  ["outputTokens", ["outputTokens", "output_tokens"]],
  ["cachedReadTokens", ["cachedReadTokens", "cacheReadInputTokens", "cache_read_input_tokens"]],
  [
    "cachedWriteTokens",
    ["cachedWriteTokens", "cacheCreationInputTokens", "cache_creation_input_tokens"],
  ],
  ["thoughtTokens", ["thoughtTokens", "thought_tokens"]],
  ["totalTokens", ["totalTokens", "total_tokens"]],
];

function normalizeUsageBreakdown(value: unknown): AcpRuntimeUsageBreakdown | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const breakdown: AcpRuntimeUsageBreakdown = {};
  for (const [key, aliases] of USAGE_BREAKDOWN_FIELDS) {
    const v = firstFiniteNumber(value, aliases);
    if (v != null) {
      breakdown[key] = v;
    }
  }
  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
}

function firstFiniteNumber(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = asOptionalFiniteNumber(record[key]);
    if (value != null) {
      return value;
    }
  }
  return undefined;
}

function statusUpdateEvent(
  tag: AcpSessionUpdateTag,
  payload: Record<string, unknown>,
): AcpRuntimeEvent | null {
  const text = resolveStatusTextForTag({ tag, payload });
  if (!text) {
    return null;
  }
  return { type: "status", text, tag };
}

function compactionUpdateEvent(
  tag: AcpSessionUpdateTag,
  payload: Record<string, unknown>,
): AcpRuntimeEvent | null {
  const compaction = normalizeCompactionPayload(tag, payload);
  if (!compaction) {
    return null;
  }
  return { type: "status", text: compactionStatusText(compaction), tag, compaction };
}

function normalizeCompactionPayload(
  tag: AcpSessionUpdateTag,
  payload: Record<string, unknown>,
): AcpRuntimeCompaction | undefined {
  // The JSON-RPC shape check owns validation (non-blank ID and status, kept
  // verbatim); raw queue events reach here unchecked, so apply it first.
  const { compactionId, status } = payload;
  if (
    typeof compactionId !== "string" ||
    !sessionUpdateHasRequiredFields({ ...payload, sessionUpdate: tag })
  ) {
    return undefined;
  }
  if (tag === "compaction_summary_chunk") {
    const summary = compactionSummaryText([payload.content]);
    return { compactionId, ...(summary ? { summary } : {}) };
  }
  return typeof status === "string" ? compactionUpdate(compactionId, status, payload) : undefined;
}

/**
 * A summary on `compaction_update` replaces the previous text: its text blocks,
 * or an empty string when it has none or is null. An omitted summary is left
 * out. Block shapes are validated before this point.
 */
function replacementSummary(value: unknown): string | undefined {
  if (value === null) {
    return "";
  }
  return Array.isArray(value) ? (compactionSummaryText(value) ?? "") : undefined;
}

/** An explicit null or empty error clears the previous one, reported as "". */
function replacementError(value: unknown): string | undefined {
  if (value === null) {
    return "";
  }
  return typeof value === "string" ? value : undefined;
}

function compactionUpdate(
  compactionId: string,
  status: string,
  payload: Record<string, unknown>,
): AcpRuntimeCompaction {
  const summary = replacementSummary(payload.summary);
  const error = replacementError(payload.error);
  return {
    compactionId,
    status,
    ...(summary !== undefined ? { summary } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function clientOperationEvent(payload: Record<string, unknown>): AcpRuntimeEvent {
  const method = asTrimmedString(payload.method) || "operation";
  const status = asTrimmedString(payload.status);
  const summary = asTrimmedString(payload.summary);
  return { type: "status", text: [method, status, summary].filter(Boolean).join(" ") };
}
