import { text } from "node:stream/consumers";
import { parseOptionalMcpServers } from "../../mcp-servers.js";
import {
  runSessionQueueOwner,
  type QueueOwnerRuntimeOptions,
} from "../execution/queue-owner-runtime.js";

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as UnknownRecord;
}

export function parseQueueOwnerPayload(raw: string): QueueOwnerRuntimeOptions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // JSON errors can quote credential-bearing bootstrap bytes.
    throw new Error("queue owner payload must be valid JSON");
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new Error("queue owner payload must be an object");
  }

  if (typeof record.sessionId !== "string" || record.sessionId.trim().length === 0) {
    throw new Error("queue owner payload missing sessionId");
  }
  if (
    record.permissionMode !== "approve-all" &&
    record.permissionMode !== "approve-reads" &&
    record.permissionMode !== "deny-all"
  ) {
    throw new Error("queue owner payload has invalid permissionMode");
  }

  const options: QueueOwnerRuntimeOptions = {
    sessionId: record.sessionId,
    permissionMode: record.permissionMode,
  };

  assignQueueOwnerTransportOptions(options, record);
  assignQueueOwnerScalarOptions(options, record);
  assignQueueOwnerSessionOptions(options, record.sessionOptions);

  return options;
}

function assignQueueOwnerTransportOptions(
  options: QueueOwnerRuntimeOptions,
  record: UnknownRecord,
): void {
  const parsedMcpServers = parseOptionalMcpServers(record.mcpServers, "queue owner payload");
  if (parsedMcpServers) {
    options.mcpServers = parsedMcpServers;
  }
  if (typeof record.mcpConfigPath === "string" && record.mcpConfigPath.length > 0) {
    options.mcpConfigPath = record.mcpConfigPath;
  }
  if (typeof record.mcpConfigFingerprint === "string" && record.mcpConfigFingerprint.length > 0) {
    options.mcpConfigFingerprint = record.mcpConfigFingerprint;
  }

  assignAgentProcessEnvironment(options, record.agentProcessEnvironment);
  if (record.authCredentials && typeof record.authCredentials === "object") {
    const entries = Object.entries(record.authCredentials as UnknownRecord).filter(
      ([, value]) => typeof value === "string",
    ) as Array<[string, string]>;
    options.authCredentials = Object.fromEntries(entries);
  }
}

function assignAgentProcessEnvironment(options: QueueOwnerRuntimeOptions, value: unknown): void {
  if (!value || typeof value !== "object") {
    return;
  }
  const record = value as UnknownRecord;
  options.agentProcessEnvironment = {
    agentProcessEnv: stringRecord(record.agentProcessEnv),
    agentProcessEnvAllow: stringArray(record.agentProcessEnvAllow),
    agentProcessEnvBlock: stringArray(record.agentProcessEnvBlock),
  };
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value as UnknownRecord).filter(([, entry]) => typeof entry === "string"),
  ) as Record<string, string>;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : undefined;
}

function assignQueueOwnerScalarOptions(
  options: QueueOwnerRuntimeOptions,
  record: UnknownRecord,
): void {
  if (record.nonInteractivePermissions === "deny" || record.nonInteractivePermissions === "fail") {
    options.nonInteractivePermissions = record.nonInteractivePermissions;
  }
  if (record.authPolicy === "skip" || record.authPolicy === "fail") {
    options.authPolicy = record.authPolicy;
  }
  assignBooleanOption(options, "fs", record.fs);
  assignBooleanOption(options, "terminal", record.terminal);
  assignBooleanOption(options, "suppressSdkConsoleErrors", record.suppressSdkConsoleErrors);
  assignBooleanOption(options, "verbose", record.verbose);
  assignFiniteNumberOption(options, "ttlMs", record.ttlMs);
  assignRoundedNumberOption(options, "maxQueueDepth", record.maxQueueDepth, 1);
  assignRoundedNumberOption(options, "promptRetries", record.promptRetries, 0);
}

function assignBooleanOption(
  options: QueueOwnerRuntimeOptions,
  key: "fs" | "terminal" | "suppressSdkConsoleErrors" | "verbose",
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options[key] = value;
  }
}

function assignFiniteNumberOption(
  options: QueueOwnerRuntimeOptions,
  key: "ttlMs",
  value: unknown,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options[key] = value;
  }
}

function assignRoundedNumberOption(
  options: QueueOwnerRuntimeOptions,
  key: "maxQueueDepth" | "promptRetries",
  value: unknown,
  min: number,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options[key] = Math.max(min, Math.round(value));
  }
}

function assignQueueOwnerSessionOptions(
  options: QueueOwnerRuntimeOptions,
  rawSessionOptions: unknown,
): void {
  const sessionOpts = asRecord(rawSessionOptions);
  if (!sessionOpts) {
    return;
  }

  options.sessionOptions = {};
  assignSessionModel(options.sessionOptions, sessionOpts.model);
  assignSessionAllowedTools(options.sessionOptions, sessionOpts.allowedTools);
  assignSessionDisallowedTools(options.sessionOptions, sessionOpts.disallowedTools);
  assignSessionMaxTurns(options.sessionOptions, sessionOpts.maxTurns);
  assignSessionSystemPrompt(options.sessionOptions, sessionOpts.systemPrompt);
  assignSessionEnv(options.sessionOptions, sessionOpts.env);
}

function assignSessionModel(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.trim().length > 0) {
    options.model = value;
  }
}

function assignSessionAllowedTools(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    options.allowedTools = value.filter((tool): tool is string => typeof tool === "string");
  }
}

function assignSessionDisallowedTools(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (value == null) {
    return;
  }
  // Filtering would silently weaken a deny list, so reject the payload instead.
  if (!Array.isArray(value) || value.some((tool) => typeof tool !== "string")) {
    throw new Error("queue owner payload has invalid sessionOptions.disallowedTools");
  }
  options.disallowedTools = value.filter((tool): tool is string => typeof tool === "string");
}

function assignSessionMaxTurns(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options.maxTurns = Math.max(1, Math.round(value));
  }
}

function assignSessionSystemPrompt(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string") {
    options.systemPrompt = value;
    return;
  }

  const systemPrompt = asRecord(value);
  if (typeof systemPrompt?.append === "string") {
    options.systemPrompt = { append: systemPrompt.append };
  }
}

function assignSessionEnv(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  const env = asRecord(value);
  if (!env) {
    return;
  }
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  if (entries.length > 0) {
    options.env = Object.fromEntries(entries);
  }
}

export async function runQueueOwnerFromStdin(): Promise<void> {
  const payload = await text(process.stdin);
  if (!payload) {
    throw new Error("queue owner startup payload is empty");
  }
  await runSessionQueueOwner(parseQueueOwnerPayload(payload));
}
