import type { AnyMessage, SessionNotification } from "@agentclientprotocol/sdk/unstable";

type JsonRpcId = string | number | null;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function isAcpMessageObject(value: unknown): value is AnyMessage {
  return asRecord(value) !== null;
}

function hasValidId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isErrorObject(value: unknown): value is { code: number; message: string } {
  const record = asRecord(value);
  return (
    !!record &&
    typeof record.code === "number" &&
    Number.isFinite(record.code) &&
    typeof record.message === "string"
  );
}

function hasResultOrError(value: Record<string, unknown>): boolean {
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  if (hasResult && hasError) {
    return false;
  }
  if (!hasResult && !hasError) {
    return false;
  }
  if (hasError && !isErrorObject(value.error)) {
    return false;
  }
  return true;
}

function hasMethod(value: Record<string, unknown>): boolean {
  return typeof value.method === "string" && value.method.length > 0;
}

function isJsonRpcRequest(value: Record<string, unknown>): boolean {
  return hasMethod(value) && Object.hasOwn(value, "id") && hasValidId(value.id);
}

function isJsonRpcNotificationRecord(value: Record<string, unknown>): boolean {
  return hasMethod(value) && !Object.hasOwn(value, "id");
}

function isJsonRpcResponse(value: Record<string, unknown>): boolean {
  if (hasMethod(value) || !Object.hasOwn(value, "id") || !hasValidId(value.id)) {
    return false;
  }
  return hasResultOrError(value);
}

export function isAcpJsonRpcMessage(value: unknown): value is AnyMessage {
  const record = asRecord(value);
  if (!record || record.jsonrpc !== "2.0") {
    return false;
  }

  return (
    isJsonRpcNotificationRecord(record) || isJsonRpcRequest(record) || isJsonRpcResponse(record)
  );
}

export function isJsonRpcNotification(message: AnyMessage): boolean {
  return (
    Object.hasOwn(message, "method") &&
    typeof (message as { method?: unknown }).method === "string" &&
    !Object.hasOwn(message, "id")
  );
}

export function isSessionUpdateNotification(message: AnyMessage): boolean {
  return (
    isJsonRpcNotification(message) && (message as { method?: unknown }).method === "session/update"
  );
}

/** Shape check for a `session/update` payload, shared by the CLI and runtime paths. */
export function sessionUpdateHasRequiredFields(update: Record<string, unknown>): boolean {
  const kind = update.sessionUpdate;
  if (typeof kind !== "string") {
    return false;
  }
  if (isMessageChunkKind(kind)) {
    return isChunkContent(update.content);
  }
  if (kind === "plan") {
    return Array.isArray(update.entries) && update.entries.every(isPlanEntry);
  }
  if (kind === "compaction_update") {
    return isCompactionUpdate(update);
  }
  if (kind === "compaction_summary_chunk") {
    return hasCompactionId(update) && isSummaryBlock(update.content);
  }
  return true;
}

function isMessageChunkKind(kind: string): boolean {
  return (
    kind === "agent_message_chunk" ||
    kind === "agent_thought_chunk" ||
    kind === "user_message_chunk"
  );
}

function isCompactionUpdate(update: Record<string, unknown>): boolean {
  return (
    hasCompactionId(update) &&
    isNonBlankString(update.status) &&
    (update.error === undefined || update.error === null || typeof update.error === "string") &&
    isReplacementSummary(update.summary)
  );
}

/** Omitted, null (cleared), or a list of well-formed content blocks. */
function isReplacementSummary(value: unknown): boolean {
  return (
    value === undefined || value === null || (Array.isArray(value) && value.every(isSummaryBlock))
  );
}

function hasCompactionId(update: Record<string, unknown>): boolean {
  return isNonBlankString(update.compactionId);
}

/** Non-blank strings pass; padded values are kept verbatim by callers. */
function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Fields an ACP content block of each known type requires. */
const REQUIRED_BLOCK_FIELDS: Record<string, readonly string[]> = {
  text: ["text"],
  image: ["data", "mimeType"],
  audio: ["data", "mimeType"],
  resource_link: ["uri", "name"],
};

/**
 * A compaction summary block (replacement or chunk): known types need their
 * required fields, so a malformed block is dropped rather than misread.
 */
function isSummaryBlock(value: unknown): boolean {
  const block = asRecord(value);
  if (block === null || typeof block.type !== "string") {
    return false;
  }
  if (block.type === "resource") {
    return isEmbeddedResource(block.resource);
  }
  const required = Object.hasOwn(REQUIRED_BLOCK_FIELDS, block.type)
    ? REQUIRED_BLOCK_FIELDS[block.type]
    : [];
  return required.every((field) => typeof block[field] === "string");
}

/** An embedded resource needs a `uri` and its `text` or `blob` contents. */
function isEmbeddedResource(value: unknown): boolean {
  const resource = asRecord(value);
  return (
    resource !== null &&
    typeof resource.uri === "string" &&
    (typeof resource.text === "string" || typeof resource.blob === "string")
  );
}

function isChunkContent(value: unknown): boolean {
  const content = asRecord(value);
  return (
    content !== null &&
    typeof content.type === "string" &&
    (content.type !== "text" || typeof content.text === "string")
  );
}

function isPlanEntry(value: unknown): boolean {
  const entry = asRecord(value);
  return entry !== null && typeof entry.status === "string" && typeof entry.content === "string";
}

export function extractSessionUpdateNotification(
  message: AnyMessage,
): SessionNotification | undefined {
  if (!isSessionUpdateNotification(message)) {
    return undefined;
  }

  const params = asRecord((message as { params?: unknown }).params);
  if (!params) {
    return undefined;
  }

  const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
  if (!sessionId) {
    return undefined;
  }

  const update = asRecord(params.update);
  if (!update || !sessionUpdateHasRequiredFields(update)) {
    return undefined;
  }

  return {
    sessionId,
    update: update as SessionNotification["update"],
  };
}

export function parsePromptStopReason(message: AnyMessage): string | undefined {
  if (!Object.hasOwn(message, "id") || !Object.hasOwn(message, "result")) {
    return undefined;
  }
  const record = asRecord((message as { result?: unknown }).result);
  if (!record) {
    return undefined;
  }
  return typeof record.stopReason === "string" ? record.stopReason : undefined;
}

export function parsePermissionNotice(message: AnyMessage): string | undefined {
  if (!Object.hasOwn(message, "id") || !Object.hasOwn(message, "result")) {
    return undefined;
  }
  const result = asRecord((message as { result?: unknown }).result);
  const notice = asRecord(asRecord(result?._meta)?.acpx)?.permissionNotice;
  return typeof notice === "string" ? notice : undefined;
}

export function parseJsonRpcErrorMessage(message: AnyMessage): string | undefined {
  if (!Object.hasOwn(message, "error")) {
    return undefined;
  }
  const errorRecord = asRecord((message as { error?: unknown }).error);
  if (!errorRecord || typeof errorRecord.message !== "string") {
    return undefined;
  }
  return errorRecord.message;
}
