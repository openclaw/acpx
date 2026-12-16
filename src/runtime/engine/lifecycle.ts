import type { InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { normalizeAgentSessionId } from "../../acp/agent-session-id.js";
import type { AgentLifecycleSnapshot } from "../../acp/client.js";
import { createSessionConversation } from "../../session/conversation-model.js";
import { defaultSessionEventLog } from "../../session/event-log.js";
import type { SessionConversation, SessionRecord } from "../../types.js";

export function createInitialSessionRecord(params: {
  recordId: string;
  name?: string;
  sessionId: string;
  agentCommand: string;
  agentArgv?: string[];
  cwd: string;
  agentSessionId?: string;
  sessionOrigin?: "new" | "resume";
}): SessionRecord {
  const now = new Date().toISOString();
  return {
    schema: "acpx.session.v1",
    acpxRecordId: params.recordId,
    acpSessionId: params.sessionId,
    agentSessionId: params.agentSessionId,
    agentCommand: params.agentCommand,
    agentArgv: params.agentArgv,
    cwd: params.cwd,
    name: params.name,
    createdAt: now,
    lastUsedAt: now,
    lastSeq: 0,
    eventLog: defaultSessionEventLog(params.recordId),
    closed: false,
    closedAt: undefined,
    ...createSessionConversation(now),
    acpx: params.sessionOrigin ? { session_origin: params.sessionOrigin } : {},
  };
}

export function applyInitializeResultToRecord(
  record: SessionRecord,
  result: InitializeResponse | undefined,
): void {
  record.protocolVersion = result?.protocolVersion;
  record.agentCapabilities = result?.agentCapabilities;
  const info = result?.agentInfo;
  record.agentInfo = info
    ? {
        name: info.name,
        version: info.version,
        ...(info.title == null ? {} : { title: info.title }),
      }
    : undefined;
  record.initializeMeta = result?._meta ?? undefined;
}

export function applyLifecycleSnapshotToRecord(
  record: SessionRecord,
  snapshot: AgentLifecycleSnapshot | undefined,
): void {
  if (!snapshot) {
    return;
  }

  record.pid = snapshot.running ? snapshot.pid : undefined;
  record.agentStartedAt = snapshot.startedAt;

  if (snapshot.lastExit) {
    record.lastAgentExitCode = snapshot.lastExit.exitCode;
    record.lastAgentExitSignal = snapshot.lastExit.signal;
    record.lastAgentExitAt = snapshot.lastExit.exitedAt;
    record.lastAgentDisconnectReason = snapshot.lastExit.reason;
    return;
  }

  record.lastAgentExitCode = undefined;
  record.lastAgentExitSignal = undefined;
  record.lastAgentExitAt = undefined;
  record.lastAgentDisconnectReason = undefined;
}

export function reconcileAgentSessionId(
  record: SessionRecord,
  agentSessionId: string | undefined,
): void {
  const normalized = normalizeAgentSessionId(agentSessionId);
  if (!normalized) {
    return;
  }

  record.agentSessionId = normalized;
}

export function sessionHasAgentMessages(
  recordOrConversation: Pick<SessionRecord, "messages"> | SessionConversation,
): boolean {
  return recordOrConversation.messages.some(
    (message) => typeof message === "object" && message !== null && "Agent" in message,
  );
}

export function sessionHasAtMostOneUserMessage(
  recordOrConversation: Pick<SessionRecord, "messages"> | SessionConversation,
): boolean {
  let userMessageCount = 0;
  for (const message of recordOrConversation.messages) {
    if (typeof message === "object" && message !== null && "User" in message) {
      userMessageCount += 1;
      if (userMessageCount > 1) {
        return false;
      }
    }
  }
  return true;
}

export function sessionHasUserMessages(
  recordOrConversation: Pick<SessionRecord, "messages"> | SessionConversation,
): boolean {
  return recordOrConversation.messages.some(
    (message) => typeof message === "object" && message !== null && "User" in message,
  );
}

export function applyConversation(record: SessionRecord, conversation: SessionConversation): void {
  record.title = conversation.title;
  record.updated_at = conversation.updated_at;
  record.messages = conversation.messages;
  record.cumulative_token_usage = conversation.cumulative_token_usage;
  record.cumulative_cost = conversation.cumulative_cost;
  record.request_token_usage = conversation.request_token_usage;
}
