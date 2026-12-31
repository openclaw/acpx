import { Command, InvalidArgumentError } from "commander";
import { findSession, listSessionsForAgent } from "../session/persistence.js";
import { probeQueueOwnerHealth } from "../session/queue/ipc.js";
import type { SessionRecord } from "../types.js";
import type { ResolvedAcpxConfig } from "./config.js";
import {
  addSessionNameOption,
  resolveAgentInvocation,
  resolveGlobalFlags,
  resolveSessionNameFromFlags,
  type StatusFlags,
} from "./flags.js";
import { emitJsonResult } from "./output/json-output.js";
import { agentSessionIdPayload } from "./output/render.js";

type SessionStatusState = "running" | "idle" | "dead";

function formatUptime(startedAt: string | undefined): string | undefined {
  if (!startedAt) {
    return undefined;
  }

  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) {
    return undefined;
  }

  const elapsedMs = Math.max(0, Date.now() - startedMs);
  const seconds = Math.floor(elapsedMs / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remSeconds = seconds % 60;
  return `${hours.toString().padStart(2, "0")}:${minutes
    .toString()
    .padStart(2, "0")}:${remSeconds.toString().padStart(2, "0")}`;
}

function resolveStatusState(
  record: { lastAgentExitCode?: number | null; lastAgentExitSignal?: NodeJS.Signals | null },
  health: Awaited<ReturnType<typeof probeQueueOwnerHealth>>,
): SessionStatusState {
  if (health.healthy) {
    return "running";
  }

  if (health.hasLease) {
    return "dead";
  }

  if (record.lastAgentExitSignal || (record.lastAgentExitCode ?? 0) !== 0) {
    return "dead";
  }

  return "idle";
}

function statusSummary(state: SessionStatusState): string {
  switch (state) {
    case "running":
      return "queue owner healthy";
    case "idle":
      return "session idle; queue owner will start on next prompt";
    case "dead":
      return "queue owner unavailable";
  }
  return "queue owner unavailable";
}

export async function handleStatus(
  explicitAgentName: string | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  if (flags.all) {
    rejectStatusAllWithSessionName(flags, command);
    await printAllSessionStatuses(agent.agentCommand, globalFlags.format);
    return;
  }

  const record = await findSession({
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: resolveSessionNameFromFlags(flags, command),
    readOnly: true,
  });

  if (!record) {
    printMissingStatus(globalFlags.format, agent.agentCommand);
    return;
  }

  await printSessionStatus(record, globalFlags.format);
}

function printMissingStatus(format: ResolvedAcpxConfig["format"], agentCommand: string): void {
  if (
    emitJsonResult(format, {
      action: "status_snapshot",
      status: "no-session",
      summary: "no active session",
    })
  ) {
    return;
  }

  if (format === "quiet") {
    process.stdout.write("no-session\n");
    return;
  }

  process.stdout.write("session: -\n");
  process.stdout.write(`agent: ${agentCommand}\n`);
  process.stdout.write("pid: -\n");
  process.stdout.write("status: no-session\n");
  process.stdout.write("model: -\n");
  process.stdout.write("mode: -\n");
  process.stdout.write("uptime: -\n");
  process.stdout.write("lastPromptTime: -\n");
}

function rejectStatusAllWithSessionName(flags: StatusFlags, command: Command): void {
  if (resolveSessionNameFromFlags(flags, command)) {
    throw new InvalidArgumentError("--all cannot be combined with -s or --session");
  }
}

type StatusView = {
  payload: StatusPayload;
  json: Record<string, unknown>;
  dead: boolean;
};

async function loadStatusView(record: SessionRecord): Promise<StatusView> {
  const health = await probeQueueOwnerHealth(record.acpxRecordId);
  const statusState = resolveStatusState(record, health);
  const payload = createStatusPayload(record, health, statusState);
  const running = statusState === "running";
  const dead = statusState === "dead";
  return {
    payload,
    dead,
    json: statusJsonPayload(record, payload, statusState, running, dead),
  };
}

async function printSessionStatus(
  record: SessionRecord,
  format: ResolvedAcpxConfig["format"],
): Promise<void> {
  const view = await loadStatusView(record);
  if (emitJsonResult(format, view.json)) {
    return;
  }

  if (format === "quiet") {
    process.stdout.write(`${view.payload.status}\n`);
    return;
  }

  printTextStatus(view.payload, view.dead);
}

async function printAllSessionStatuses(
  agentCommand: string,
  format: ResolvedAcpxConfig["format"],
): Promise<void> {
  const openSessions = (await listSessionsForAgent(agentCommand)).filter(
    (session) => !session.closed,
  );
  if (openSessions.length === 0) {
    printMissingStatus(format, agentCommand);
    return;
  }

  const views: StatusView[] = [];
  for (const session of openSessions) {
    views.push(await loadStatusView(session));
  }
  printStatusViews(views, format);
}

function printStatusViews(views: StatusView[], format: ResolvedAcpxConfig["format"]): void {
  if (format === "json") {
    emitJsonResult(format, {
      action: "status_list",
      sessions: views.map((view) => view.json),
    });
    return;
  }

  if (format === "quiet") {
    for (const view of views) {
      process.stdout.write(`${view.payload.sessionId}\t${view.payload.status}\n`);
    }
    return;
  }

  for (const [index, view] of views.entries()) {
    if (index > 0) {
      process.stdout.write("\n");
    }
    printTextStatus(view.payload, view.dead);
  }
}

function createStatusPayload(
  record: SessionRecord,
  health: Awaited<ReturnType<typeof probeQueueOwnerHealth>>,
  statusState: SessionStatusState,
): StatusPayload {
  const running = statusState === "running";
  const acpx = statusAcpxFields(record);
  return {
    sessionId: record.acpxRecordId,
    agentCommand: record.agentCommand,
    pid: statusPid(health),
    status: statusState,
    model: acpx.model,
    mode: acpx.mode,
    availableModels: acpx.availableModels,
    uptime: running ? (formatUptime(record.agentStartedAt) ?? null) : null,
    lastPromptTime: record.lastPromptAt ?? null,
    exitCode: running ? null : (record.lastAgentExitCode ?? null),
    signal: running ? null : (record.lastAgentExitSignal ?? null),
    ...agentSessionIdPayload(record.agentSessionId),
  };
}

function statusAcpxFields(record: SessionRecord): {
  model: string | null;
  mode: string | null;
  availableModels: string[] | null;
} {
  return {
    model: record.acpx?.current_model_id ?? null,
    mode: record.acpx?.current_mode_id ?? null,
    availableModels: record.acpx?.available_models ?? null,
  };
}

function statusPid(health: Awaited<ReturnType<typeof probeQueueOwnerHealth>>): number | null {
  if (health.pidAlive) {
    return health.pid ?? null;
  }
  return null;
}

type StatusPayload = {
  sessionId: string;
  agentCommand: string;
  pid: number | null;
  status: SessionStatusState;
  model: string | null;
  mode: string | null;
  availableModels: string[] | null;
  uptime: string | null;
  lastPromptTime: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  agentSessionId?: string;
};

function statusJsonPayload(
  record: SessionRecord,
  payload: StatusPayload,
  statusState: SessionStatusState,
  running: boolean,
  dead: boolean,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    action: "status_snapshot",
    status: running ? "alive" : statusState,
    summary: statusSummary(statusState),
    acpxRecordId: record.acpxRecordId,
    acpxSessionId: record.acpSessionId,
    agentSessionId: record.agentSessionId,
  };
  assignDefinedJsonField(result, "pid", payload.pid);
  assignDefinedJsonField(result, "model", payload.model);
  assignDefinedJsonField(result, "mode", payload.mode);
  assignDefinedJsonField(result, "availableModels", payload.availableModels);
  assignDefinedJsonField(result, "uptime", payload.uptime);
  assignDefinedJsonField(result, "lastPromptTime", payload.lastPromptTime);
  if (dead) {
    assignDefinedJsonField(result, "exitCode", payload.exitCode);
    assignDefinedJsonField(result, "signal", payload.signal);
  }
  return result;
}

function assignDefinedJsonField(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value !== null && value !== undefined) {
    target[key] = value;
  }
}

function printTextStatus(payload: StatusPayload, dead: boolean): void {
  process.stdout.write(`session: ${payload.sessionId}\n`);
  if ("agentSessionId" in payload) {
    process.stdout.write(`agentSessionId: ${payload.agentSessionId}\n`);
  }
  process.stdout.write(`agent: ${payload.agentCommand}\n`);
  process.stdout.write(`pid: ${payload.pid ?? "-"}\n`);
  process.stdout.write(`status: ${payload.status}\n`);
  process.stdout.write(`model: ${payload.model ?? "-"}\n`);
  process.stdout.write(`mode: ${payload.mode ?? "-"}\n`);
  process.stdout.write(`uptime: ${payload.uptime ?? "-"}\n`);
  process.stdout.write(`lastPromptTime: ${payload.lastPromptTime ?? "-"}\n`);
  if (dead) {
    printDeadStatusDetails(payload);
  }
}

function printDeadStatusDetails(payload: StatusPayload): void {
  process.stdout.write(`exitCode: ${payload.exitCode ?? "-"}\n`);
  process.stdout.write(`signal: ${payload.signal ?? "-"}\n`);
}

export function registerStatusCommand(
  parent: Command,
  explicitAgentName: string | undefined,
  config: ResolvedAcpxConfig,
  description: string,
): void {
  const statusCommand = parent.command("status").description(description);
  addSessionNameOption(statusCommand);
  statusCommand.option("--all", "Show status for every open saved session for this agent");
  statusCommand.action(async function (this: Command, flags: StatusFlags) {
    await handleStatus(explicitAgentName, flags, this, config);
  });
}
