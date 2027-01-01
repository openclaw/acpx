import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  type AnyMessage,
  type ClientConnection,
  type ClientCapabilities,
  type AuthMethod,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type CreateTerminalRequest,
  type CreateTerminalResponse,
  type InitializeRequest,
  type InitializeResponse,
  type JsonRpcId,
  type ForkSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type ResumeSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import {
  resolveBuiltInAgentLaunch,
  resolvePreferredInstalledAgentCommand,
} from "../agent-registry.js";
import {
  assertControlAuthority,
  TimeoutError,
  withTimeout,
  type AcpControlAuthority,
} from "../async-control.js";
import {
  AgentDisconnectedError,
  AgentSpawnError,
  AgentStartupError,
  AuthPolicyError,
  ClaudeAcpSessionCreateTimeoutError,
  GeminiAcpStartupTimeoutError,
  PermissionDeniedError,
  PermissionPromptUnavailableError,
  UnsupportedPromptContentError,
} from "../errors.js";
import { FileSystemHandlers } from "../filesystem.js";
import {
  classifyPermissionDecision,
  decisionToResponse,
  inferToolKind,
  resolvePermissionRequest,
  withPermissionMetadata,
} from "../permissions.js";
import { getUnsupportedPromptContentMessage, textPrompt } from "../prompt-content.js";
import {
  buildAgentSpawnCommand,
  buildSpawnCommandOptions,
  resolvePreferredExecutable,
} from "../spawn-command-options.js";
import type {
  AcpClientOptions,
  AcpElicitationHandler,
  AcpPermissionHandler,
  AcpElicitationMode,
  AcpProcessLaunch,
  AcpProcessLaunchScope,
  AcpProcessStarted,
  NonInteractivePermissionPolicy,
  PermissionMode,
  PermissionStats,
  PromptInput,
} from "../types.js";
import {
  acceptsMcpTransport,
  advertisesAntigravitySystemPromptAppend,
  buildClaudeAcpSessionCreateTimeoutMessage,
  buildClaudeCodeOptionsMeta,
  buildGeminiAcpStartupTimeoutMessage,
  buildQoderAcpCommandArgs,
  ensureCopilotAcpSupport,
  isClaudeAcpCommand,
  isCopilotAcpCommand,
  isDevinAcpCommand,
  isGeminiAcpCommand,
  isQoderAcpCommand,
  resolveAgentCloseAfterStdinEndMs,
  resolveClaudeAcpSessionCreateTimeoutMs,
  resolveClaudeCodeExecutable,
  resolveClaudeCodeSettingSources,
  resolveGeminiAcpStartupTimeoutMs,
  resolveGeminiCommandArgs,
  shouldIgnoreNonJsonAgentOutputLine,
  withAntigravitySystemPrompt,
} from "./agent-command.js";
import { extractAgentSessionId } from "./agent-session-id.js";
import {
  buildAgentSpawnOptions,
  readEnvCredential,
  resolveConfiguredAuthCredential,
} from "./auth-env.js";
import {
  asAbsoluteCwd,
  isoNow,
  isChildProcessRunning,
  launchLocalProcess,
  requireAgentStdio,
  resolveAgentCommandParts,
  resolveAgentSessionCwd,
  waitForChildExit,
  waitForSpawn,
} from "./client-process.js";
import { resolveClientCapabilities, resolveClientInfo } from "./client-protocol.js";
import { normalizeCodeBuddyPermissionRequest } from "./codebuddy-compat.js";
import { codexPermissionNotice, preferCodexPermissionRefusal } from "./codex-compat.js";
import {
  admitCommandProbe,
  captureCommandProbeOutput,
  CommandProbeAdmissionError,
} from "./command-probe.js";
import { extractAcpError } from "./error-shapes.js";
import { isInheritedEnvName, snapshotEnvNames, type InheritedEnvPolicy } from "./inherited-env.js";
import {
  assertRequestedModelSupported,
  modelStateFromSessionResponse,
  RequestedModelUnsupportedError,
  resolveRequestedModelId,
  type SessionModelState,
} from "./model-support.js";
import {
  AcpMessageLimitError,
  createNdJsonMessageStream,
  readMaxAcpMessageBytes,
} from "./ndjson-stream.js";
import { observeAcpStream } from "./observed-stream.js";
import { isOpenClawAcpAgent, openClawResumeMeta } from "./openclaw-session.js";
import { ProcessDescendants } from "./process-descendants.js";
import {
  formatSessionControlAcpSummary,
  maybeWrapSessionControlError,
} from "./session-control-errors.js";
import { SESSION_STEERING_METHOD } from "./steering.js";
import { TerminalManager } from "./terminal-manager.js";

export { buildSpawnCommandOptions };
export {
  buildAgentSpawnOptions,
  buildQoderAcpCommandArgs,
  resolveAgentCloseAfterStdinEndMs,
  resolveClaudeCodeSettingSources,
  shouldIgnoreNonJsonAgentOutputLine,
};
export { parseAcpJsonMessageLine } from "./ndjson-stream.js";

const REPLAY_IDLE_MS = 80;
const REPLAY_DRAIN_TIMEOUT_MS = 5_000;
const DRAIN_POLL_INTERVAL_MS = 20;
const AGENT_CLOSE_TERM_GRACE_MS = 1_500;
const AGENT_CLOSE_KILL_GRACE_MS = 1_000;
const AGENT_CLEANUP_BUDGET_MS = 8_000;
const STARTUP_STDERR_MAX_CHARS = 8_192;
const ELICITATION_CANCEL_MESSAGES = {
  inactive: "elicitation owner is no longer active",
  unavailable: "elicitation handler is unavailable",
  unsupported: "elicitation mode is not supported",
  mismatchedSession: "elicitation session is not active",
  cancelled: "elicitation request was cancelled",
  requestScoped: "request-scoped elicitation has no owner",
} as const;

function normalizeElicitationModes(
  modes: readonly AcpElicitationMode[] | undefined,
): AcpElicitationMode[] {
  return [...new Set((modes ?? []).filter((mode) => mode === "form" || mode === "url"))];
}

function cancelledElicitationResponse(message: string): CreateElicitationResponse {
  return { action: "cancel", _meta: { message } };
}

function isKnownElicitationResponse(response: unknown): response is CreateElicitationResponse {
  if (!response || typeof response !== "object") {
    return false;
  }
  const action = (response as { action?: unknown }).action;
  return action === "accept" || action === "decline" || action === "cancel";
}

function elicitationSessionId(request: CreateElicitationRequest): string | undefined {
  const value = (request as { sessionId?: unknown }).sessionId;
  return typeof value === "string" ? value : undefined;
}

function elicitationRequestScopeId(request: CreateElicitationRequest): JsonRpcId | undefined {
  const value = (request as { requestId?: unknown }).requestId;
  return value === null || typeof value === "string" || typeof value === "number"
    ? value
    : undefined;
}

async function raceWithAbort<T>(signal: AbortSignal, pending: Promise<T>): Promise<T | undefined> {
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

type LoadSessionOptions = {
  authority?: AcpControlAuthority;
  suppressReplayUpdates?: boolean;
  replayIdleMs?: number;
  replayDrainTimeoutMs?: number;
};

export type SessionCreateResult = {
  sessionId: string;
  agentSessionId?: string;
  configOptions?: SessionConfigOption[];
  models?: SessionModelState;
  configOptionsPresent: boolean;
  legacyModelMetadataPresent: boolean;
};

export type SessionLoadResult = {
  agentSessionId?: string;
  configOptions?: SessionConfigOption[];
  models?: SessionModelState;
  configOptionsPresent: boolean;
  legacyModelMetadataPresent: boolean;
  /** Legacy mode the agent reports for the reconnected session, when it reports one. */
  currentModeId?: string;
};

export type SessionResumeResult = SessionLoadResult;

type ReconnectedSessionResponse = LoadSessionResponse | ResumeSessionResponse;

function hasResponseField(response: unknown, field: string): boolean {
  return !!response && typeof response === "object" && field in response;
}

function normalizeResponseConfigOptions(
  response: { configOptions?: SessionConfigOption[] | null } | undefined,
): SessionConfigOption[] | undefined {
  if (!response || !("configOptions" in response)) {
    return undefined;
  }
  return Array.isArray(response.configOptions) ? response.configOptions : undefined;
}

function normalizeConfigOptionAcknowledgement(
  response: SetSessionConfigOptionResponse | undefined,
): SetSessionConfigOptionResponse {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return {} as SetSessionConfigOptionResponse;
  }
  if (Array.isArray(response.configOptions)) {
    return response;
  }
  const acknowledgement: Partial<SetSessionConfigOptionResponse> = { ...response };
  delete acknowledgement.configOptions;
  return acknowledgement as SetSessionConfigOptionResponse;
}

function toReconnectedSessionResult(
  response: ReconnectedSessionResponse | undefined,
): SessionLoadResult {
  const configOptions = normalizeResponseConfigOptions(response);
  return {
    agentSessionId: extractAgentSessionId(response?._meta),
    configOptions,
    models: modelStateFromSessionResponse({ configOptions, response }),
    configOptionsPresent: configOptions !== undefined,
    legacyModelMetadataPresent: hasResponseField(response, "models"),
    currentModeId: readReportedModeId(response),
  };
}

function readReportedModeId(response: ReconnectedSessionResponse | undefined): string | undefined {
  const modeId = response?.modes?.currentModeId;
  return typeof modeId === "string" && modeId.trim() ? modeId.trim() : undefined;
}

type AgentDisconnectReason = "process_exit" | "process_close" | "pipe_close" | "connection_close";

type PendingConnectionRequest = {
  settled: boolean;
  reject: (error: unknown) => void;
};

type ActivePromptState = {
  sessionId: string;
  requestId?: JsonRpcId;
  promise?: Promise<PromptResponse>;
  cancelPromise?: Promise<void>;
  onRequestWritten?: () => Promise<void> | void;
  authority?: AcpControlAuthority;
  admissionFailure?: { error: unknown };
  elicitationHandler?: AcpElicitationHandler;
  permissionHandler?: AcpPermissionHandler;
  elicitationController: AbortController;
  requestController: AbortController;
};

type DelegatedRequestOwner = AcpControlAuthority & {
  signal: AbortSignal;
  permissionHandler?: AcpPermissionHandler;
};

type ElicitationOwner = {
  active: ActivePromptState;
  handler: AcpElicitationHandler;
};

function snapshotPermissionPolicy(
  policy: AcpClientOptions["permissionPolicy"],
): AcpClientOptions["permissionPolicy"] {
  if (!policy) {
    return undefined;
  }
  return {
    ...(policy.autoApprove ? { autoApprove: [...policy.autoApprove] } : {}),
    ...(policy.autoDeny ? { autoDeny: [...policy.autoDeny] } : {}),
    ...(policy.escalate ? { escalate: [...policy.escalate] } : {}),
    ...(policy.defaultAction ? { defaultAction: policy.defaultAction } : {}),
  };
}

function snapshotProcessLaunchScope(
  scope: AcpProcessLaunchScope | undefined,
): AcpProcessLaunchScope {
  if (!scope || scope.kind === "client") {
    return Object.freeze({ kind: "client" });
  }
  if (scope.kind === "runtime-session") {
    return Object.freeze({ kind: "runtime-session", sessionKey: scope.sessionKey });
  }
  return Object.freeze({ kind: "runtime-probe", agent: scope.agent });
}

type AuthSelection = {
  methodId: string;
  credential?: string;
  source: "env" | "config" | "agent";
};

type AgentLaunchPlan = {
  spawnCommand: string;
  args: string[];
  resolvedBuiltInLaunch: ReturnType<typeof resolveBuiltInAgentLaunch>;
  devinAcp: boolean;
  geminiAcp: boolean;
  copilotAcp: boolean;
  claudeAcp: boolean;
  spawnOptions: ReturnType<typeof buildAgentSpawnOptions>;
  commandContext: Parameters<typeof resolveGeminiCommandArgs>[2];
};

type StartupFailureWatcher = {
  promise: Promise<never>;
  dispose: () => void;
  getError: () => AgentStartupError | undefined;
};

export type AgentExitInfo = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  exitedAt: string;
  reason: AgentDisconnectReason;
  unexpectedDuringPrompt: boolean;
};

export type AgentLifecycleSnapshot = {
  pid?: number;
  startedAt?: string;
  running: boolean;
  lastExit?: AgentExitInfo;
};

function childProcessIsRunning(
  agent: ChildProcessByStdio<Writable, Readable, Readable> | undefined,
): boolean {
  if (!agent) {
    return false;
  }
  return agent.exitCode == null && agent.signalCode == null && !agent.killed;
}

function cancelledPermissionResponse(): RequestPermissionResponse {
  return {
    outcome: {
      outcome: "cancelled",
    },
  };
}

export class AcpClient {
  private readonly launchProcess: NonNullable<AcpClientOptions["launchProcess"]>;
  private options: AcpClientOptions & { elicitationModes: readonly AcpElicitationMode[] };
  private connection?: ClientConnection;
  private agent?: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly agentDescendants = new WeakMap<ChildProcess, ProcessDescendants>();
  private readonly agentCleanups = new WeakMap<ChildProcess, Promise<void>>();
  private readonly pendingSpawns = new WeakMap<ChildProcess, Promise<void>>();
  private readonly commandProbes = new Set<ChildProcess>();
  private initResult?: InitializeResponse;
  private mcpSkipWarnedFor?: InitializeResponse;
  private loadedSessionId?: string;
  private resumeRetryPending = false;
  private loadedModelControl?: { sessionId: string; configId: string | undefined };
  private eventHandlers: Pick<
    AcpClientOptions,
    | "onAcpMessage"
    | "onAcpOutputMessage"
    | "onSessionUpdate"
    | "onClientOperation"
    | "onPermissionEscalation"
  >;
  private readonly permissionStats: PermissionStats = {
    requested: 0,
    approved: 0,
    denied: 0,
    cancelled: 0,
  };
  private readonly filesystem: FileSystemHandlers;
  private readonly terminalManager: TerminalManager;
  private sessionUpdateChain: Promise<void> = Promise.resolve();
  private observedSessionUpdates = 0;
  private processedSessionUpdates = 0;
  private suppressSessionUpdates = false;
  private activePrompt?: ActivePromptState;
  private readonly pendingPromptOwners: ActivePromptState[] = [];
  private readonly cancellingSessionIds = new Set<string>();
  private readonly permissionAbortControllers = new Map<string, AbortController>();
  private closing = false;
  private closeTask?: Promise<void>;
  // Bumped by close() so a start() still launching can tell it was abandoned.
  private closeEpoch = 0;
  private agentStartedAt?: string;
  private lastAgentExit?: AgentExitInfo;
  private lastKnownPid?: number;
  private readonly promptPermissionFailures = new Map<string, PermissionPromptUnavailableError>();
  private readonly pendingConnectionRequests = new Set<PendingConnectionRequest>();

  constructor(options: AcpClientOptions) {
    this.launchProcess = options.launchProcess ?? launchLocalProcess;
    this.options = {
      ...options,
      cwd: asAbsoluteCwd(options.cwd),
      agentProcessEnv: options.agentProcessEnv ? { ...options.agentProcessEnv } : undefined,
      agentProcessEnvAllow: snapshotEnvNames("agentProcessEnvAllow", options.agentProcessEnvAllow),
      agentProcessEnvBlock: snapshotEnvNames("agentProcessEnvBlock", options.agentProcessEnvBlock),
      authPolicy: options.authPolicy ?? "skip",
      permissionPolicy: snapshotPermissionPolicy(options.permissionPolicy),
      elicitationModes: normalizeElicitationModes(options.elicitationModes),
    };
    this.eventHandlers = {
      onAcpMessage: this.options.onAcpMessage,
      onAcpOutputMessage: this.options.onAcpOutputMessage,
      onSessionUpdate: this.options.onSessionUpdate,
      onClientOperation: this.options.onClientOperation,
      onPermissionEscalation: this.options.onPermissionEscalation,
    };

    this.filesystem = new FileSystemHandlers({
      cwd: this.options.cwd,
      permissionMode: this.options.permissionMode,
      nonInteractivePermissions: this.options.nonInteractivePermissions,
      onOperation: (operation) => {
        this.eventHandlers.onClientOperation?.(operation);
      },
    });
    this.terminalManager = new TerminalManager(
      {
        cwd: this.options.cwd,
        inheritedEnv: this.inheritedEnvPolicy(),
        permissionMode: this.options.permissionMode,
        nonInteractivePermissions: this.options.nonInteractivePermissions,
        onOperation: (operation) => {
          this.eventHandlers.onClientOperation?.(operation);
        },
      },
      this.launchProcess,
    );
  }

  get initializeResult(): InitializeResponse | undefined {
    return this.initResult;
  }

  getAgentPid(): number | undefined {
    return this.agent?.pid ?? this.lastKnownPid;
  }

  getPermissionStats(): PermissionStats {
    return { ...this.permissionStats };
  }

  getAgentLifecycleSnapshot(): AgentLifecycleSnapshot {
    const pid = this.agent?.pid ?? this.lastKnownPid;
    const running = childProcessIsRunning(this.agent);
    return {
      pid,
      startedAt: this.agentStartedAt,
      running,
      lastExit: this.lastAgentExit ? { ...this.lastAgentExit } : undefined,
    };
  }

  supportsLoadSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.loadSession);
  }

  supportsResumeSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.resume);
  }

  supportsCloseSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.close);
  }

  supportsListSessions(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.list);
  }

  supportsForkSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.fork);
  }

  setEventHandlers(
    handlers: Pick<
      AcpClientOptions,
      | "onAcpMessage"
      | "onAcpOutputMessage"
      | "onSessionUpdate"
      | "onClientOperation"
      | "onPermissionEscalation"
    >,
  ): void {
    this.eventHandlers = { ...handlers };
  }

  clearEventHandlers(): void {
    this.eventHandlers = {};
  }

  updateRuntimeOptions(options: {
    permissionMode?: PermissionMode;
    nonInteractivePermissions?: NonInteractivePermissionPolicy;
    permissionPolicy?: AcpClientOptions["permissionPolicy"];
    fs?: boolean;
    terminal?: boolean;
    suppressSdkConsoleErrors?: boolean;
    verbose?: boolean;
  }): void {
    const shouldRefreshPermissionPolicy =
      options.permissionMode !== undefined || options.nonInteractivePermissions !== undefined;
    if (options.permissionMode) {
      this.options.permissionMode = options.permissionMode;
    }
    if (options.nonInteractivePermissions !== undefined) {
      this.options.nonInteractivePermissions = options.nonInteractivePermissions;
    }
    if (Object.prototype.hasOwnProperty.call(options, "permissionPolicy")) {
      this.options.permissionPolicy = snapshotPermissionPolicy(options.permissionPolicy);
    }
    this.updateClientCapabilityPreferences(options);
    this.refreshRuntimePermissionPolicy(shouldRefreshPermissionPolicy);
    if (options.suppressSdkConsoleErrors !== undefined) {
      this.options.suppressSdkConsoleErrors = options.suppressSdkConsoleErrors;
    }
    if (options.verbose !== undefined) {
      this.options.verbose = options.verbose;
    }
  }

  private updateClientCapabilityPreferences(options: { fs?: boolean; terminal?: boolean }): void {
    if (options.fs !== undefined) {
      this.options.fs = options.fs;
    }
    if (options.terminal !== undefined) {
      this.options.terminal = options.terminal;
    }
  }

  private refreshRuntimePermissionPolicy(enabled: boolean): void {
    if (!enabled) {
      return;
    }
    this.filesystem.updatePermissionPolicy(
      this.options.permissionMode,
      this.options.nonInteractivePermissions,
    );
    this.terminalManager.updatePermissionPolicy(
      this.options.permissionMode,
      this.options.nonInteractivePermissions,
    );
  }

  private hasLiveConnection(): boolean {
    return (
      !this.closing &&
      this.connection != null &&
      !this.connection.signal.aborted &&
      this.agent != null &&
      isChildProcessRunning(this.agent)
    );
  }

  hasReusableSession(sessionId: string): boolean {
    return this.hasLiveConnection() && this.loadedSessionId === sessionId;
  }

  liveModelConfigId(sessionId: string): string | undefined {
    return this.hasReusableSession(sessionId) && this.loadedModelControl?.sessionId === sessionId
      ? this.loadedModelControl.configId
      : undefined;
  }

  get retryingResume(): boolean {
    return this.resumeRetryPending;
  }

  async withResumeRetry<T>(operation: () => Promise<T>): Promise<T> {
    this.resumeRetryPending = true;
    try {
      return await operation();
    } finally {
      this.resumeRetryPending = false;
    }
  }

  hasActivePrompt(sessionId?: string): boolean {
    if (!this.activePrompt) {
      return false;
    }
    if (sessionId == null) {
      return true;
    }
    return this.activePrompt.sessionId === sessionId;
  }

  hasUnresolvedPrompt(): boolean {
    return this.activePrompt !== undefined;
  }

  private abortSessionRequests(sessionId: string): void {
    const owners = this.pendingPromptOwners.filter((owner) => owner.sessionId === sessionId);
    const fallback = this.takePermissionAbortController(sessionId);
    for (const owner of owners) {
      owner.elicitationHandler = undefined;
      owner.elicitationController.abort();
      owner.requestController.abort();
    }
    fallback?.abort();
  }

  async start(
    authority?: AcpControlAuthority,
    options?: Pick<AcpClientOptions, "sessionOptions">,
  ): Promise<void> {
    assertControlAuthority(authority);
    if (options) {
      this.options.sessionOptions = structuredClone(options.sessionOptions);
    }
    if (this.hasLiveConnection()) {
      return;
    }
    const epoch = await this.waitForPreviousClose();
    const maxMessageBytes = readMaxAcpMessageBytes();
    const launch = await this.resolveAgentLaunchPlan(epoch, authority);
    this.assertCommandProbeActive(epoch, authority);
    this.logAgentLaunch(launch);
    await this.ensureLaunchSupport(launch);
    this.assertCommandProbeActive(epoch, authority);
    const { child, process: startedProcess } = await this.spawnAgentProcess(launch, authority);
    if (this.closeEpoch === epoch) {
      this.agent = child;
      this.closing = false;
      this.agentStartedAt = startedProcess.startedAt;
      this.lastAgentExit = undefined;
      this.lastKnownPid = startedProcess.pid;
    }
    const startupStderr: string[] = [];

    child.stderr.on("data", (chunk: Buffer | string) => {
      this.captureStartupStderr(startupStderr, chunk);
      if (!this.options.verbose) {
        return;
      }
      process.stderr.write(chunk);
    });
    const startupFailure = this.createStartupFailureWatcher(child, startupStderr);
    try {
      await this.admitAndObserveSpawnedProcess(child, startedProcess, authority);
      const admissionExit = startupFailure.getError();
      if (admissionExit) {
        throw admissionExit;
      }
    } catch (error) {
      startupFailure.dispose();
      throw error;
    }
    await this.stopIfClosedDuringLaunch(epoch, child, startupFailure, authority);

    const input = Writable.toWeb(child.stdin);
    const output = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    let connection: ClientConnection | undefined;
    const stream = this.createTappedStream(
      createNdJsonMessageStream(
        this.options.agentCommand,
        input,
        output,
        maxMessageBytes,
        (error) => {
          this.rejectPendingConnectionRequests(error);
          connection?.close(error);
        },
        // Read per line: shared queue clients change this option between turns.
        () => this.options.suppressSdkConsoleErrors === true,
      ),
    );

    const capabilities = resolveClientCapabilities({
      devinAcp: launch.devinAcp,
      fs: this.options.fs !== false,
      terminal: this.options.terminal !== false,
      elicitationModes: this.options.elicitationModes,
    });
    connection = this.createConnection(stream, launch, capabilities);
    const onConnectionClose = () => {
      this.handleAgentDisconnect(
        child,
        "connection_close",
        child.exitCode ?? null,
        child.signalCode ?? null,
      );
    };
    connection.signal.addEventListener("abort", onConnectionClose, { once: true });
    await this.initializeAgentConnection({
      child,
      connection,
      startupFailure,
      startupStderr,
      launch,
      capabilities,
    });
    if (connection.signal.aborted) {
      onConnectionClose();
    }
  }

  private async waitForPreviousClose(): Promise<number> {
    const cleanup = this.closeTask ?? (this.connection || this.agent ? this.close() : undefined);
    const epoch = this.closeEpoch;
    await cleanup;
    // A start may wait for retirement, but a later close must still cancel it.
    if (this.closeEpoch !== epoch) {
      throw new Error("ACP client was closed while the agent was starting");
    }
    return epoch;
  }

  private async resolveAgentLaunchPlan(
    epoch: number,
    authority?: AcpControlAuthority,
  ): Promise<AgentLaunchPlan> {
    const configuredCommand = resolveAgentCommandParts(
      this.options.agentCommand,
      this.options.agentArgv,
    );
    const resolvedBuiltInLaunch = resolveBuiltInAgentLaunch(this.options.agentCommand);
    const spawnOptions = buildAgentSpawnOptions(
      this.options.cwd,
      this.options.authCredentials,
      this.options.sessionOptions?.env,
      this.options.agentProcessEnv,
      this.inheritedEnvPolicy(),
    );
    const launchCommand =
      resolvedBuiltInLaunch ??
      resolvePreferredInstalledAgentCommand(configuredCommand, (command) =>
        resolvePreferredExecutable(command, spawnOptions),
      ) ??
      configuredCommand;
    const spawnCommand = launchCommand.command;
    const commandContext: AgentLaunchPlan["commandContext"] = {
      env: spawnOptions.env,
      readOutput: async (command, args, timeoutMs, diagnostic = false) => {
        try {
          const output = await this.readAgentCommandOutput(
            command,
            args,
            timeoutMs,
            spawnOptions,
            epoch,
            authority,
          );
          // Retirement may await while close() revokes this startup generation.
          await admitCommandProbe(() => this.assertCommandProbeActive(epoch, authority));
          return output;
        } catch (error) {
          if (error instanceof CommandProbeAdmissionError) {
            if (diagnostic) {
              return undefined;
            }
            throw error.reason;
          }
          throw error;
        }
      },
    };
    let args = [...launchCommand.args];
    args = await resolveGeminiCommandArgs(spawnCommand, args, commandContext);
    if (isQoderAcpCommand(spawnCommand, args)) {
      args = buildQoderAcpCommandArgs(args, this.options);
    }
    return {
      spawnCommand,
      args,
      resolvedBuiltInLaunch,
      devinAcp: isDevinAcpCommand(spawnCommand, args),
      geminiAcp: isGeminiAcpCommand(spawnCommand, args),
      copilotAcp: isCopilotAcpCommand(spawnCommand, args),
      claudeAcp: isClaudeAcpCommand(spawnCommand, args),
      spawnOptions,
      commandContext,
    };
  }

  private logAgentLaunch(plan: AgentLaunchPlan): void {
    const launch = plan.resolvedBuiltInLaunch;
    if (launch?.source === "installed") {
      this.log(
        `spawning installed built-in agent ${launch.packageName}${launch.packageVersion ? `@${launch.packageVersion}` : ""} via ${plan.spawnCommand} ${plan.args.join(" ")}`,
      );
      return;
    }
    if (launch?.source === "package-exec") {
      this.log(
        `spawning built-in agent ${launch.packageName}@${launch.packageRange} via current Node package exec bridge ${plan.spawnCommand} ${plan.args.join(" ")}`,
      );
      return;
    }
    this.log(`spawning agent: ${plan.spawnCommand} ${plan.args.join(" ")}`);
  }

  private async ensureLaunchSupport(plan: AgentLaunchPlan): Promise<void> {
    if (plan.copilotAcp) {
      await ensureCopilotAcpSupport(plan.spawnCommand, plan.commandContext);
    }
    if (!plan.claudeAcp) {
      return;
    }
    const claudeExe = resolveClaudeCodeExecutable(
      process.platform,
      plan.spawnOptions.env,
      plan.spawnOptions.cwd,
    );
    if (claudeExe) {
      plan.spawnOptions.env.CLAUDE_CODE_EXECUTABLE = claudeExe;
      this.log(`resolved system Claude Code executable: ${claudeExe}`);
    }
  }

  private prepareProcessLaunch(
    command: string,
    args: readonly string[],
    options: Pick<ReturnType<typeof buildAgentSpawnOptions>, "cwd" | "env">,
  ): { launch: AcpProcessLaunch; windowsVerbatimArguments?: boolean } {
    const resolved = buildAgentSpawnCommand(
      command,
      args,
      process.platform,
      options.env,
      options.cwd,
    );
    return {
      launch: Object.freeze({
        launchId: randomUUID(),
        scope: snapshotProcessLaunchScope(this.options.processLaunchScope),
        command: resolved.command,
        args: Object.freeze([...resolved.args]),
        cwd: options.cwd,
      }),
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    };
  }

  private startedProcess(launch: AcpProcessLaunch, pid: number): AcpProcessStarted {
    return Object.freeze({ ...launch, pid, startedAt: isoNow() });
  }

  private async spawnAgentProcess(
    plan: AgentLaunchPlan,
    authority?: AcpControlAuthority,
  ): Promise<{
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    process: AcpProcessStarted;
  }> {
    const prepared = this.prepareProcessLaunch(plan.spawnCommand, plan.args, plan.spawnOptions);
    const { launch } = prepared;
    await this.options.processLifecycle?.onBeforeSpawn?.(launch);
    assertControlAuthority(authority);

    let spawnedChild: ChildProcess | undefined;
    try {
      spawnedChild = this.launchProcess(launch.command, [...launch.args], {
        ...plan.spawnOptions,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      });
      await waitForSpawn(spawnedChild);
      this.agentDescendants.set(spawnedChild, new ProcessDescendants(spawnedChild));
      const child = requireAgentStdio(spawnedChild);
      if (child.pid === undefined) {
        throw new Error("spawned agent process did not expose a PID");
      }
      return { child, process: this.startedProcess(launch, child.pid) };
    } catch (error) {
      const spawnError = new AgentSpawnError(this.options.agentCommand, error, {
        command: launch.command,
        cwd: launch.cwd,
        env: plan.spawnOptions.env,
      });
      this.notifyProcessSpawnFailure(launch, spawnError);
      if (spawnedChild) {
        await this.terminateAgentProcess(spawnedChild);
      }
      throw spawnError;
    }
  }

  private assertCommandProbeActive(epoch: number, authority?: AcpControlAuthority): void {
    assertControlAuthority(authority);
    if (this.closeEpoch !== epoch) {
      throw new Error("ACP client was closed while the agent was starting");
    }
  }

  private async readAgentCommandOutput(
    command: string,
    args: readonly string[],
    timeoutMs: number,
    options: Pick<ReturnType<typeof buildAgentSpawnOptions>, "cwd" | "env">,
    epoch: number,
    authority?: AcpControlAuthority,
  ): Promise<string | undefined> {
    const prepared = this.prepareProcessLaunch(command, args, options);
    const { launch } = prepared;
    await admitCommandProbe(async () => {
      this.assertCommandProbeActive(epoch, authority);
      await this.options.processLifecycle?.onBeforeSpawn?.(launch);
    });
    // No await may separate this check from the actual probe spawn.
    try {
      this.assertCommandProbeActive(epoch, authority);
    } catch (error) {
      throw new CommandProbeAdmissionError(error);
    }

    let child: ChildProcess;
    try {
      child = this.launchProcess(launch.command, [...launch.args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      this.notifyProcessSpawnFailure(
        launch,
        new AgentSpawnError(command, error, {
          command: launch.command,
          cwd: launch.cwd,
          env: options.env,
        }),
      );
      return undefined;
    }
    this.commandProbes.add(child);
    this.agentDescendants.set(child, new ProcessDescendants(child, { ownProcessGroup: true }));
    const spawned = waitForSpawn(child);
    this.pendingSpawns.set(
      child,
      spawned.catch(() => {}),
    );
    const capture = captureCommandProbeOutput(child, timeoutMs, () =>
      this.terminateAgentProcess(child),
    );
    try {
      try {
        await spawned;
      } catch (error) {
        this.notifyProcessSpawnFailure(
          launch,
          new AgentSpawnError(command, error, {
            command: launch.command,
            cwd: launch.cwd,
            env: options.env,
          }),
        );
        return undefined;
      }
      if (child.pid === undefined) {
        this.notifyProcessSpawnFailure(
          launch,
          new AgentSpawnError(command, new Error("spawned probe did not expose a PID")),
        );
        return undefined;
      }
      const started = this.startedProcess(launch, child.pid);
      await this.admitSpawnedProcess(
        child,
        (barrier) => this.attachProcessExitObserver(child, started, barrier),
        () =>
          admitCommandProbe(async () => {
            await this.options.processLifecycle?.onSpawned?.(started);
            this.assertCommandProbeActive(epoch, authority);
          }),
      );
      const output = await capture.result;
      await admitCommandProbe(() => this.assertCommandProbeActive(epoch, authority));
      return output;
    } finally {
      try {
        await this.terminateAgentProcess(child);
      } finally {
        capture.dispose();
        this.commandProbes.delete(child);
      }
    }
  }

  private async admitAndObserveSpawnedProcess(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    process: AcpProcessStarted,
    authority?: AcpControlAuthority,
  ): Promise<void> {
    await this.admitSpawnedProcess(
      child,
      (barrier) => this.attachAgentLifecycleObservers(child, process, barrier),
      async () => {
        await this.options.processLifecycle?.onSpawned?.(process);
        assertControlAuthority(authority);
      },
    );
  }

  private async admitSpawnedProcess(
    child: ChildProcess,
    observe: (barrier: Promise<void>) => void,
    admit: () => Promise<void>,
  ): Promise<void> {
    let releaseExitNotification = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseExitNotification = resolve;
    });
    observe(barrier);
    try {
      await admit();
    } catch (error) {
      await this.terminateAgentProcess(child);
      throw error;
    } finally {
      releaseExitNotification();
    }
  }

  private createConnection(
    stream: {
      readable: ReadableStream<AnyMessage>;
      writable: WritableStream<AnyMessage>;
    },
    launch: Pick<AgentLaunchPlan, "devinAcp">,
    capabilities: ClientCapabilities,
  ): ClientConnection {
    const app = client({ name: "acpx" })
      .onNotification(methods.client.session.update, async ({ params }) => {
        await this.handleSessionUpdate(params);
      })
      .onNotification(methods.client.elicitation.complete, async () => {})
      .onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
        return await this.handlePermissionRequest(params, signal);
      })
      .onRequest(methods.client.elicitation.create, async ({ params, requestId, signal }) => {
        return await this.handleElicitationRequest(params, requestId, signal);
      });

    if (capabilities.fs?.readTextFile) {
      app.onRequest(methods.client.fs.readTextFile, async ({ params, signal }) => {
        return await this.handleReadTextFile(params, signal);
      });
    }
    if (capabilities.fs?.writeTextFile) {
      app.onRequest(methods.client.fs.writeTextFile, async ({ params, signal }) => {
        return await this.handleWriteTextFile(params, signal);
      });
    }
    if (capabilities.terminal) {
      app
        .onRequest(methods.client.terminal.create, async ({ params, signal }) => {
          return await this.handleCreateTerminal(params, signal);
        })
        .onRequest(methods.client.terminal.output, async ({ params }) => {
          return await this.terminalManager.terminalOutput(params);
        })
        .onRequest(methods.client.terminal.waitForExit, async ({ params }) => {
          return await this.terminalManager.waitForTerminalExit(params);
        })
        .onRequest(methods.client.terminal.kill, async ({ params }) => {
          return await this.terminalManager.killTerminal(params);
        })
        .onRequest(methods.client.terminal.release, async ({ params }) => {
          return await this.terminalManager.releaseTerminal(params);
        });
    }

    if (launch.devinAcp) {
      app.onRequest(
        "_cognition.ai/request_diagnostics",
        (params): Record<string, unknown> => {
          return params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        },
        async () => ({}),
      );
    }

    return app.connect(stream);
  }

  private async initializeAgentConnection(params: {
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    connection: ClientConnection;
    startupFailure: StartupFailureWatcher;
    startupStderr: string[];
    launch: AgentLaunchPlan;
    capabilities: ClientCapabilities;
  }): Promise<void> {
    try {
      const initResult = await Promise.race([
        this.initializeProtocolConnection(params.connection, params.launch, params.capabilities),
        params.startupFailure.promise,
      ]);
      params.startupFailure.dispose();
      this.connection = params.connection;
      this.initResult = initResult;
      await this.captureAgentDescendants(params.child);
      this.log(`initialized protocol version ${initResult.protocolVersion}`);
    } catch (error) {
      params.connection.close(error);
      await this.handleInitializeFailure(params, error);
    }
  }

  private async initializeProtocolConnection(
    connection: ClientConnection,
    launch: Pick<AgentLaunchPlan, "devinAcp" | "geminiAcp">,
    capabilities: ClientCapabilities,
  ): Promise<InitializeResponse> {
    const initializePromise = connection.agent.request<InitializeResponse, InitializeRequest>(
      methods.agent.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: capabilities,
        clientInfo: resolveClientInfo(launch.devinAcp),
      },
    );
    const initialized = launch.geminiAcp
      ? await withTimeout(initializePromise, resolveGeminiAcpStartupTimeoutMs())
      : await initializePromise;
    await this.authenticateIfRequired(connection, initialized.authMethods ?? []);
    return initialized;
  }

  private async handleInitializeFailure(
    params: {
      child: ChildProcessByStdio<Writable, Readable, Readable>;
      startupFailure: StartupFailureWatcher;
      startupStderr: string[];
      launch: AgentLaunchPlan;
    },
    error: unknown,
  ): Promise<never> {
    params.startupFailure.dispose();
    await this.captureAgentDescendants(params.child);
    const normalizedError =
      error instanceof AcpMessageLimitError
        ? error
        : await this.normalizeInitializeError(error, params.child, params.startupStderr);
    await this.terminateAgentProcess(params.child);
    if (params.launch.geminiAcp && error instanceof TimeoutError) {
      throw new GeminiAcpStartupTimeoutError(
        await buildGeminiAcpStartupTimeoutMessage(
          params.launch.spawnCommand,
          params.launch.commandContext,
        ),
        {
          cause: error,
          retryable: true,
        },
      );
    }
    throw normalizedError;
  }

  private createTappedStream(base: {
    readable: ReadableStream<AnyMessage>;
    writable: WritableStream<AnyMessage>;
  }): ReturnType<typeof observeAcpStream> {
    const { command } = resolveAgentCommandParts(this.options.agentCommand, this.options.agentArgv);
    return observeAcpStream(base, {
      normalizeInbound: (message) =>
        normalizeCodeBuddyPermissionRequest(message, command, this.initResult?.agentInfo?.name),
      onMessage: (direction, message) => {
        this.eventHandlers.onAcpOutputMessage?.(direction, message);
        this.eventHandlers.onAcpMessage?.(direction, message);
      },
      suppressReplaySessionUpdates: () => this.suppressSessionUpdates,
      bindPromptOwner: (owner) => this.bindPromptOwner(owner),
      assertPromptActive: (active) => this.assertPromptActive(active),
      onPromptRequestWritten: (active, owner) => this.onPromptRequestWritten(active, owner),
    });
  }

  private isOpenClawAgent(): boolean {
    return isOpenClawAcpAgent(
      this.options.agentCommand,
      this.options.agentArgv,
      this.initResult?.agentInfo?.name,
    );
  }

  private sessionMcpServers(): McpServer[] {
    const agentCapabilities = this.initResult?.agentCapabilities;
    const servers = this.options.mcpServers ?? [];
    const supported = servers.filter(
      (server) => !("type" in server) || acceptsMcpTransport(agentCapabilities, server.type),
    );
    const skipped = servers.flatMap((server) =>
      "type" in server && !supported.includes(server) ? [`${server.name} (${server.type})`] : [],
    );
    if (skipped.length > 0 && this.mcpSkipWarnedFor !== this.initResult) {
      this.mcpSkipWarnedFor = this.initResult;
      if (!this.options.suppressSdkConsoleErrors) {
        process.stderr.write(
          `[acpx] Skipped MCP servers whose transport the agent did not advertise: ${skipped.join(", ")}\n`,
        );
      }
    }
    return supported;
  }

  private sessionMeta(): Record<string, unknown> | undefined {
    const { command, args } = resolveAgentCommandParts(
      this.options.agentCommand,
      this.options.agentArgv,
    );
    const meta = buildClaudeCodeOptionsMeta(
      this.options.sessionOptions,
      isClaudeAcpCommand(command, args),
    );
    return advertisesAntigravitySystemPromptAppend(this.initResult?.agentCapabilities?._meta)
      ? withAntigravitySystemPrompt(meta, this.options.sessionOptions?.systemPrompt)
      : meta;
  }

  async createSession(
    cwd = this.options.cwd,
    authority?: AcpControlAuthority,
  ): Promise<SessionCreateResult> {
    assertControlAuthority(authority);
    const connection = this.getConnection();
    const { command, args } = resolveAgentCommandParts(
      this.options.agentCommand,
      this.options.agentArgv,
    );
    const claudeAcp = isClaudeAcpCommand(command, args);
    const sessionCwd = await resolveAgentSessionCwd(cwd, this.options.agentCommand);

    let result: NewSessionResponse;
    try {
      const createPromise = this.runConnectionRequest(
        () =>
          connection.agent.request(methods.agent.session.new, {
            cwd: sessionCwd,
            mcpServers: this.sessionMcpServers(),
            _meta: this.sessionMeta(),
          }),
        authority,
      );
      result = claudeAcp
        ? await withTimeout(createPromise, resolveClaudeAcpSessionCreateTimeoutMs())
        : await createPromise;
    } catch (error) {
      if (claudeAcp && error instanceof TimeoutError) {
        throw new ClaudeAcpSessionCreateTimeoutError(buildClaudeAcpSessionCreateTimeoutMessage(), {
          cause: error,
          retryable: true,
        });
      }
      throw error;
    }

    this.loadedSessionId = result.sessionId;
    const configOptions = normalizeResponseConfigOptions(result);
    const models = modelStateFromSessionResponse({ configOptions, response: result });
    this.loadedModelControl = { sessionId: result.sessionId, configId: models?.configId };
    await this.captureAgentDescendants(this.agent);

    return {
      sessionId: result.sessionId,
      agentSessionId: extractAgentSessionId(result._meta),
      configOptions,
      models,
      configOptionsPresent: configOptions !== undefined,
      legacyModelMetadataPresent: hasResponseField(result, "models"),
    };
  }

  async loadSession(sessionId: string, cwd = this.options.cwd): Promise<SessionLoadResult> {
    this.getConnection();
    return await this.loadSessionWithOptions(sessionId, cwd, {});
  }

  async loadSessionWithOptions(
    sessionId: string,
    cwd = this.options.cwd,
    options: LoadSessionOptions = {},
  ): Promise<SessionLoadResult> {
    if (this.isOpenClawAgent()) {
      return await this.resumeSession(sessionId, cwd, options.authority);
    }
    const connection = this.getConnection();
    const sessionCwd = await resolveAgentSessionCwd(cwd, this.options.agentCommand);
    assertControlAuthority(options.authority);
    const previousSuppression = this.suppressSessionUpdates;
    this.suppressSessionUpdates = previousSuppression || Boolean(options.suppressReplayUpdates);

    let response: LoadSessionResponse | undefined;

    try {
      response = await this.runConnectionRequest(
        () =>
          connection.agent.request(methods.agent.session.load, {
            sessionId,
            cwd: sessionCwd,
            mcpServers: this.sessionMcpServers(),
            _meta: this.sessionMeta(),
          }),
        options.authority,
      );

      await this.waitForSessionUpdateDrain(
        options.replayIdleMs ?? REPLAY_IDLE_MS,
        options.replayDrainTimeoutMs ?? REPLAY_DRAIN_TIMEOUT_MS,
      );
    } finally {
      this.suppressSessionUpdates = previousSuppression;
    }

    this.loadedSessionId = sessionId;
    const result = toReconnectedSessionResult(response);
    this.loadedModelControl = { sessionId, configId: result.models?.configId };
    await this.captureAgentDescendants(this.agent);
    return result;
  }

  private canLoadAfterResumeFailure(error: unknown): error is { code: number } {
    return (
      !this.closing &&
      !this.isOpenClawAgent() &&
      this.supportsLoadSession() &&
      error instanceof RequestError &&
      [-32603, -32601, -32002].includes(error.code)
    );
  }

  async resumeSession(
    sessionId: string,
    cwd = this.options.cwd,
    authority?: AcpControlAuthority,
    beginLoadRetry: (resumeCode: number) => AcpControlAuthority | undefined = () => authority,
  ): Promise<SessionResumeResult> {
    assertControlAuthority(authority);
    const openClaw = this.isOpenClawAgent();
    if (openClaw && !this.supportsResumeSession()) {
      throw new Error(
        "OpenClaw recovery requires session/resume support; update OpenClaw before resuming this session.",
      );
    }
    const connection = this.getConnection();
    const sessionCwd = await resolveAgentSessionCwd(cwd, this.options.agentCommand);
    let response: ResumeSessionResponse;
    try {
      response = await this.runConnectionRequest(
        () =>
          connection.agent.request(methods.agent.session.resume, {
            sessionId,
            cwd: sessionCwd,
            mcpServers: this.sessionMcpServers(),
            _meta: openClaw
              ? {
                  ...this.sessionMeta(),
                  ...openClawResumeMeta(
                    sessionId,
                    this.options.agentCommand,
                    this.options.agentArgv,
                  ),
                }
              : this.sessionMeta(),
          }),
        authority,
      );
    } catch (error) {
      if (!this.canLoadAfterResumeFailure(error)) {
        throw error;
      }
      const retryAuthority = beginLoadRetry(error.code);
      assertControlAuthority(retryAuthority);
      return await this.withResumeRetry(async () => {
        const loaded = await this.loadSessionWithOptions(sessionId, cwd, {
          suppressReplayUpdates: true,
          authority: {
            // Setup can time out while the retry translates its working directory.
            assertActive: () => {
              assertControlAuthority(retryAuthority);
              if (this.closing || this.connection !== connection) {
                throw error;
              }
            },
          },
        });
        assertControlAuthority(retryAuthority);
        return loaded;
      });
    }

    this.loadedSessionId = sessionId;
    const result = toReconnectedSessionResult(response);
    this.loadedModelControl = { sessionId, configId: result.models?.configId };
    await this.captureAgentDescendants(this.agent);
    return result;
  }

  async prompt(
    sessionId: string,
    prompt: PromptInput | string,
    onRequestWritten?: () => Promise<void> | void,
    onElicitation?: AcpElicitationHandler,
    onPermissionRequest?: AcpPermissionHandler,
    authority?: AcpControlAuthority,
    options?: { steer?: boolean },
  ): Promise<PromptResponse> {
    const connection = this.getConnection();
    const normalizedPrompt = this.normalizePromptForAgent(prompt);

    const { steered, previousActivePrompt, replacedOwners } = this.resolvePromptSuccession(
      sessionId,
      options?.steer === true,
    );
    const activePrompt = this.beginActivePrompt(
      sessionId,
      onRequestWritten,
      onElicitation,
      onPermissionRequest,
      authority,
      steered,
    );

    try {
      const promptPromise = this.runConnectionRequest(
        () =>
          connection.agent.request(methods.agent.session.prompt, {
            sessionId,
            prompt: normalizedPrompt,
          }),
        authority,
      );
      activePrompt.promise = promptPromise;
      // Queue this prompt before abort listeners can cancel its newly published owner.
      previousActivePrompt?.elicitationController?.abort();
      for (const owner of replacedOwners) {
        owner.requestController.abort();
      }
      return this.returnPromptResponseOrPermissionFailure(sessionId, await promptPromise);
    } catch (error) {
      if (activePrompt.admissionFailure) {
        throw activePrompt.admissionFailure.error;
      }
      this.throwPromptPermissionFailureIfPresent(sessionId);
      throw error;
    } finally {
      this.clearActivePrompt(activePrompt);
    }
  }

  private resolvePromptSuccession(
    sessionId: string,
    steer: boolean,
  ): {
    steered?: ActivePromptState;
    previousActivePrompt?: ActivePromptState;
    replacedOwners: ActivePromptState[];
  } {
    const sessionOwners = this.pendingPromptOwners.filter((owner) => owner.sessionId === sessionId);
    if (steer) {
      return { steered: sessionOwners.at(-1), replacedOwners: [] };
    }
    return { previousActivePrompt: this.activePrompt, replacedOwners: sessionOwners };
  }

  private beginActivePrompt(
    sessionId: string,
    onRequestWritten: (() => Promise<void> | void) | undefined,
    elicitationHandler: AcpElicitationHandler | undefined,
    permissionHandler: AcpPermissionHandler | undefined,
    authority: AcpControlAuthority | undefined,
    steered?: ActivePromptState,
  ): ActivePromptState {
    if (!steered) {
      this.cancellingSessionIds.delete(sessionId);
    }
    // A steer continues the steered prompt's turn, so open requests keep their owner.
    const active: ActivePromptState = {
      sessionId,
      onRequestWritten,
      authority,
      elicitationHandler,
      permissionHandler,
      elicitationController: steered?.elicitationController ?? new AbortController(),
      requestController: steered?.requestController ?? new AbortController(),
    };
    this.activePrompt = active;
    this.pendingPromptOwners.push(active);
    return active;
  }

  private bindPromptOwner(owner: {
    requestId: JsonRpcId;
    sessionId: string;
  }): ActivePromptState | undefined {
    const active = this.pendingPromptOwners.find((candidate) => {
      return candidate.requestId === undefined && candidate.sessionId === owner.sessionId;
    });
    if (active) {
      active.requestId = owner.requestId;
    }
    return active;
  }

  private assertPromptActive(active: ActivePromptState): void {
    try {
      assertControlAuthority(active.authority);
    } catch (error) {
      // Connection close observers may otherwise replace this with a disconnect error.
      active.admissionFailure = { error };
      throw error;
    }
  }

  private onPromptRequestWritten(
    active: ActivePromptState,
    owner: { requestId: JsonRpcId; sessionId: string },
  ): void {
    if (active.requestId !== owner.requestId || active.sessionId !== owner.sessionId) {
      return;
    }
    try {
      void Promise.resolve(active.onRequestWritten?.()).catch(() => {});
    } catch {
      // Readiness observation must not own a request accepted by the transport.
    }
  }

  private clearActivePrompt(active: ActivePromptState): void {
    // Other sessions may be globally active while a newer same-session prompt still owns state.
    const pendingIndex = this.pendingPromptOwners.indexOf(active);
    const clearSession = !this.pendingPromptOwners.some(
      (candidate, index) => index > pendingIndex && candidate.sessionId === active.sessionId,
    );
    if (pendingIndex >= 0) {
      this.pendingPromptOwners.splice(pendingIndex, 1);
    }
    const continuation = this.pendingPromptOwners.findLast(
      (candidate) => candidate.requestController === active.requestController,
    );
    if (this.activePrompt === active) {
      this.activePrompt = continuation;
    }
    let permissionController: AbortController | undefined;
    if (clearSession) {
      this.cancellingSessionIds.delete(active.sessionId);
      permissionController = this.takePermissionAbortController(active.sessionId);
      this.promptPermissionFailures.delete(active.sessionId);
    }
    // Finish bookkeeping before callbacks can admit another prompt or permission request.
    if (!continuation) {
      active.elicitationController.abort();
      active.requestController.abort();
    }
    permissionController?.abort();
  }

  private normalizePromptForAgent(prompt: PromptInput | string): PromptInput {
    const agentCapabilities = this.initResult?.agentCapabilities;
    const normalizedPrompt = (typeof prompt === "string" ? textPrompt(prompt) : prompt).filter(
      (block) =>
        block.type !== "image" ||
        block._meta?.["ai.openclaw/optional"] !== true ||
        agentCapabilities?.promptCapabilities?.image === true,
    );
    const unsupportedPromptContent = getUnsupportedPromptContentMessage(
      normalizedPrompt,
      agentCapabilities,
    );
    if (unsupportedPromptContent) {
      throw new UnsupportedPromptContentError(unsupportedPromptContent);
    }
    return normalizedPrompt;
  }

  private returnPromptResponseOrPermissionFailure(
    sessionId: string,
    response: PromptResponse,
  ): PromptResponse {
    this.throwPromptPermissionFailureIfPresent(sessionId);
    return response;
  }

  private throwPromptPermissionFailureIfPresent(sessionId: string): void {
    const permissionFailure = this.consumePromptPermissionFailure(sessionId);
    if (permissionFailure) {
      throw permissionFailure;
    }
  }

  async setSessionMode(
    sessionId: string,
    modeId: string,
    authority?: AcpControlAuthority,
  ): Promise<void> {
    const connection = this.getConnection();
    await this.runConnectionRequest(
      () =>
        connection.agent.request(methods.agent.session.setMode, {
          sessionId,
          modeId,
        }),
      authority,
      (error) => maybeWrapSessionControlError("session/set_mode", error, `for mode "${modeId}"`),
    );
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    models: SessionModelState | undefined,
    authority?: AcpControlAuthority,
  ): Promise<SetSessionConfigOptionResponse> {
    assertControlAuthority(authority);
    const resolvedValue =
      models?.configId === configId ? this.resolveSessionModelId(value, models) : value;
    const connection = this.getConnection();
    const response = await this.runConnectionRequest(
      () =>
        connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId,
          value: resolvedValue,
        }),
      authority,
      (error) =>
        maybeWrapSessionControlError(
          "session/set_config_option",
          error,
          `for "${configId}"="${value}"`,
        ),
    );
    return normalizeConfigOptionAcknowledgement(response);
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
    models: SessionModelState | undefined,
    authority?: AcpControlAuthority,
  ): Promise<SetSessionConfigOptionResponse | undefined> {
    assertControlAuthority(authority);
    if (!models) {
      throw new RequestedModelUnsupportedError(
        `Cannot set model "${modelId}": the ACP session did not advertise a model config option or legacy session/set_model support.`,
        "missing-capability",
      );
    }
    const resolvedModelId = this.resolveSessionModelId(modelId, models);
    return models.configId
      ? await this.setSessionModelThroughConfig(
          sessionId,
          resolvedModelId,
          models.configId,
          authority,
        )
      : await this.setSessionModelThroughLegacyMethod(sessionId, resolvedModelId, authority);
  }

  private resolveSessionModelId(modelId: string, models: SessionModelState): string {
    const params = {
      requestedModel: modelId,
      models,
      agentCommand: this.options.agentCommand,
    };
    assertRequestedModelSupported({ ...params, context: "apply" });
    return resolveRequestedModelId(params);
  }

  private async setSessionModelThroughConfig(
    sessionId: string,
    modelId: string,
    configId: string,
    authority?: AcpControlAuthority,
  ): Promise<SetSessionConfigOptionResponse> {
    const connection = this.getConnection();
    const response = await this.runConnectionRequest(
      () =>
        connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId,
          value: modelId,
        }),
      authority,
      (error) => this.throwSessionModelError("session/set_config_option", modelId, error),
    );
    return normalizeConfigOptionAcknowledgement(response);
  }

  private async setSessionModelThroughLegacyMethod(
    sessionId: string,
    modelId: string,
    authority?: AcpControlAuthority,
  ): Promise<undefined> {
    const connection = this.getConnection();
    await this.runConnectionRequest(
      () =>
        connection.agent.request<Record<string, unknown>, Record<string, unknown>>(
          "session/set_model",
          {
            sessionId,
            modelId,
          },
        ),
      authority,
      (error) => this.throwSessionModelError("session/set_model", modelId, error),
    );
    return undefined;
  }

  private throwSessionModelError(
    method: "session/set_model" | "session/set_config_option",
    modelId: string,
    error: unknown,
  ): never {
    const wrapped = maybeWrapSessionControlError(method, error, `for model "${modelId}"`);
    if (wrapped !== error) {
      throw wrapped;
    }
    const acp = extractAcpError(error);
    const summary = acp
      ? formatSessionControlAcpSummary(acp)
      : error instanceof Error
        ? error.message
        : String(error);
    throw new Error(`Failed ${method} for model "${modelId}": ${summary}`, {
      cause: error,
    });
  }

  async cancel(sessionId: string): Promise<void> {
    const connection = this.getConnection();
    const owners = this.pendingPromptOwners.filter((owner) => owner.sessionId === sessionId);
    const active = owners.at(-1);
    // Queue and latch before abort listeners can reenter cancellation or start another prompt.
    const cancellation: Promise<void> =
      active?.cancelPromise ??
      this.runConnectionRequest(() =>
        connection.agent.notify(methods.agent.session.cancel, { sessionId }),
      ).catch((error: unknown) => {
        if (active?.cancelPromise === cancellation) {
          active.cancelPromise = undefined;
        }
        throw error;
      });
    const permissionController = this.takePermissionAbortController(sessionId);
    if (active) {
      active.cancelPromise = cancellation;
      this.cancellingSessionIds.add(sessionId);
    } else {
      this.cancellingSessionIds.delete(sessionId);
    }
    for (const owner of owners) {
      owner.elicitationController.abort();
      owner.requestController.abort();
    }
    permissionController?.abort();
    await cancellation;
  }

  async steer(
    sessionId: string,
    prompt: PromptInput | string,
    authority?: AcpControlAuthority,
  ): Promise<string | undefined> {
    const connection = this.getConnection();
    const response = await this.runConnectionRequest(
      () =>
        connection.agent.request<Record<string, unknown>, Record<string, unknown>>(
          SESSION_STEERING_METHOD,
          {
            sessionId,
            prompt: this.normalizePromptForAgent(prompt),
            _meta: { steering: { idleBehavior: "promptRequired" } },
          },
        ),
      authority,
    );
    return typeof response?.outcome === "string" ? response.outcome : undefined;
  }

  async closeSession(sessionId: string): Promise<void> {
    const connection = this.getConnection();
    this.cancellingSessionIds.add(sessionId);
    this.abortSessionRequests(sessionId);
    await this.runConnectionRequest(() =>
      connection.agent.request(methods.agent.session.close, {
        sessionId,
      }),
    );
    if (this.loadedSessionId === sessionId) {
      this.loadedSessionId = undefined;
    }
  }

  async listSessions(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
    const connection = this.getConnection();
    return await this.runConnectionRequest(() =>
      connection.agent.request(methods.agent.session.list, params),
    );
  }

  async forkSession(sessionId: string, cwd = this.options.cwd): Promise<ForkSessionResponse> {
    const connection = this.getConnection();
    const sessionCwd = await resolveAgentSessionCwd(cwd, this.options.agentCommand);
    const response = await this.runConnectionRequest(() =>
      connection.agent.request(methods.agent.session.fork, {
        sessionId,
        cwd: sessionCwd,
        mcpServers: this.sessionMcpServers(),
        _meta: this.sessionMeta(),
      }),
    );
    this.loadedSessionId = response.sessionId;
    return response;
  }

  async requestCancelActivePrompt(): Promise<boolean> {
    const active = this.activePrompt;
    if (!active) {
      return false;
    }
    await this.cancel(active.sessionId);
    return true;
  }

  async cancelActivePrompt(waitMs = 2_500): Promise<PromptResponse | undefined> {
    const active = this.activePrompt;
    if (!active) {
      return undefined;
    }

    try {
      await this.cancel(active.sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`failed to send session/cancel: ${message}`);
    }

    if (waitMs <= 0) {
      return undefined;
    }
    const activePromise = active.promise;
    if (!activePromise) {
      return undefined;
    }

    let timer: NodeJS.Timeout | number | undefined;
    const timeoutPromise = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });

    try {
      return await Promise.race([
        activePromise.then(
          (response) => response,
          () => undefined,
        ),
        timeoutPromise,
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  close(): Promise<void> {
    this.closing = true;
    this.closeEpoch += 1;
    if (this.closeTask) {
      return this.closeTask;
    }
    // Publish retirement before callbacks can start a replacement. Every closer
    // must await the same cleanup so an older close cannot reset a newer launch.
    this.closeTask = Promise.resolve()
      .then(() => this.finishClose())
      .finally(() => {
        this.closeTask = undefined;
      });
    return this.closeTask;
  }

  private async finishClose(): Promise<void> {
    const permissionControllers = [...this.permissionAbortControllers.values()];
    this.permissionAbortControllers.clear();
    const owners = [...this.pendingPromptOwners];
    this.abortActiveElicitation();
    for (const owner of owners) {
      owner.requestController.abort();
    }
    for (const controller of permissionControllers) {
      controller.abort();
    }

    await this.retireNativeResources();

    this.sessionUpdateChain = Promise.resolve();
    this.observedSessionUpdates = 0;
    this.processedSessionUpdates = 0;
    this.suppressSessionUpdates = false;
    this.activePrompt = undefined;
    this.pendingPromptOwners.length = 0;
    this.cancellingSessionIds.clear();
    for (const controller of this.permissionAbortControllers.values()) {
      controller.abort();
    }
    this.permissionAbortControllers.clear();
    this.promptPermissionFailures.clear();
    this.loadedSessionId = undefined;
    this.initResult = undefined;
    this.connection = undefined;
    this.agent = undefined;
  }

  private async retireNativeResources(): Promise<void> {
    const owned = [...this.commandProbes, ...(this.agent ? [this.agent] : [])];
    const failures: unknown[] = [];
    try {
      await this.terminalManager.shutdown();
    } catch (error) {
      failures.push(error);
    }
    // A launcher that never reports its spawn keeps custody for a late child but
    // cannot hold teardown past the cleanup budget.
    const budget = new AbortController();
    const retired = await Promise.allSettled(
      owned.map((child) =>
        child.pid === undefined
          ? Promise.race([
              this.terminateAgentProcess(child),
              delay(AGENT_CLEANUP_BUDGET_MS, undefined, { signal: budget.signal }),
            ])
          : this.terminateAgentProcess(child),
      ),
    ).finally(() => budget.abort());
    for (const result of retired) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
    // Transport retirement must unblock owned requests even when native cleanup fails.
    try {
      this.closeConnection();
    } finally {
      this.rejectPendingConnectionRequests(
        this.lastAgentExit
          ? new AgentDisconnectedError(
              this.lastAgentExit.reason,
              this.lastAgentExit.exitCode,
              this.lastAgentExit.signal,
              {
                outputAlreadyEmitted: Boolean(this.activePrompt),
              },
            )
          : new AgentDisconnectedError("connection_close", null, null, {
              outputAlreadyEmitted: Boolean(this.activePrompt),
            }),
      );
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "ACP client cleanup failed", { cause: failures[0] });
    }
  }

  // Retire only this launch: close() may already have been followed by a replacement start().
  private async stopIfClosedDuringLaunch(
    epoch: number,
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    startupFailure: StartupFailureWatcher,
    authority?: AcpControlAuthority,
  ): Promise<void> {
    if (this.closeEpoch === epoch) {
      return;
    }
    startupFailure.dispose();
    await this.terminateAgentProcess(child);
    assertControlAuthority(authority);
    throw new Error("ACP client was closed while the agent was starting");
  }

  private abortActiveElicitation(): void {
    this.activePrompt?.elicitationController?.abort();
  }

  private closeConnection(): void {
    this.connection?.close();
  }

  private async captureAgentDescendants(child: ChildProcess | undefined): Promise<void> {
    const descendants = child && this.agentDescendants.get(child);
    if (descendants && !(await descendants.capture())) {
      this.log("could not verify agent descendants; skipping unverified process cleanup");
    }
  }

  private terminateAgentProcess(child: ChildProcess): Promise<void> {
    let cleanup = this.agentCleanups.get(child);
    if (!cleanup) {
      // A host launcher can publish the PID after a probe deadline or close; retire
      // descendant custody only once the spawn outcome is known.
      cleanup = (this.pendingSpawns.get(child) ?? Promise.resolve()).then(async () => {
        if (child.pid === undefined) {
          this.agentDescendants.get(child)?.retire();
          this.detachAgentHandles(child, true);
          return;
        }
        await this.cleanupAgentProcess(child);
      });
      this.agentCleanups.set(child, cleanup);
    }
    return cleanup;
  }

  private async cleanupAgentProcess(child: ChildProcess): Promise<void> {
    const descendants = this.agentDescendants.get(child);
    const deadline = performance.now() + AGENT_CLEANUP_BUDGET_MS;
    const stdinCloseGraceMs = resolveAgentCloseAfterStdinEndMs(this.options.agentCommand);
    try {
      if (descendants) {
        await descendants.capture(Math.max(1, deadline - performance.now()));
      }
      this.endAgentStdin(child);
      await waitForChildExit(
        child,
        Math.min(stdinCloseGraceMs, Math.max(0, deadline - performance.now())),
      );
      const exited = await this.signalAgentAndDescendants(
        child,
        "SIGTERM",
        AGENT_CLOSE_TERM_GRACE_MS,
        deadline,
      );
      if (!exited) {
        this.log("agent processes did not exit after SIGTERM; forcing SIGKILL");
        await this.signalAgentAndDescendants(child, "SIGKILL", AGENT_CLOSE_KILL_GRACE_MS, deadline);
      }
    } finally {
      descendants?.retire();
      // Stdio must not keep acpx alive after teardown, even if an OS query failed.
      this.detachAgentHandles(child, isChildProcessRunning(child));
    }
  }

  private endAgentStdin(child: ChildProcess): void {
    // Closing stdin is the most graceful shutdown signal for stdio-based ACP agents.
    if (!child.stdin || child.stdin.destroyed) {
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // best effort
    }
  }

  private async signalAgentAndDescendants(
    child: ChildProcess,
    signal: NodeJS.Signals,
    waitMs: number,
    deadline: number,
  ): Promise<boolean> {
    const descendants = this.agentDescendants.get(child);
    if (descendants && performance.now() < deadline) {
      await descendants.signal(signal, deadline - performance.now());
    }
    if (isChildProcessRunning(child)) {
      try {
        child.kill(signal);
      } catch {
        // The direct child may have exited during descendant inspection.
      }
    }
    const remaining = Math.min(waitMs, Math.max(0, deadline - performance.now()));
    const [exited, descendantsExited] = await Promise.all([
      waitForChildExit(child, remaining),
      descendants ? descendants.waitForExit(remaining) : Promise.resolve(true),
    ]);
    return exited && descendantsExited;
  }

  private detachAgentHandles(agent: ChildProcess, unref: boolean): void {
    const stdin = agent.stdin;
    const stdout = agent.stdout;
    const stderr = agent.stderr;

    stdin?.destroy();
    stdout?.destroy();
    stderr?.destroy();

    if (unref) {
      try {
        agent.unref();
      } catch {
        // best effort
      }
    }
  }

  private getConnection(): ClientConnection {
    if (!this.connection) {
      throw new Error("ACP client not started");
    }
    return this.connection;
  }

  private log(message: string): void {
    if (!this.options.verbose) {
      return;
    }
    process.stderr.write(`[acpx] ${message}\n`);
  }

  private captureStartupStderr(target: string[], chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (text.length === 0) {
      return;
    }
    target.push(text);
    const overflow = target.join("").length - STARTUP_STDERR_MAX_CHARS;
    if (overflow <= 0) {
      return;
    }
    const joined = target.join("");
    target.splice(0, target.length, joined.slice(-STARTUP_STDERR_MAX_CHARS));
  }

  private summarizeStartupStderr(target: string[]): string | undefined {
    const joined = target.join("").trim();
    if (!joined) {
      return undefined;
    }
    const collapsed = joined.replace(/\s+/gu, " ").trim();
    return collapsed.slice(0, STARTUP_STDERR_MAX_CHARS);
  }

  private createStartupFailureWatcher(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    startupStderr: string[],
  ): StartupFailureWatcher {
    let settled = false;
    let failure: AgentStartupError | undefined;
    let rejectPromise: (error: unknown) => void;

    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
      child.off("close", onClose);
    };

    const finish = (error?: AgentStartupError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error) {
        failure = error;
        rejectPromise(error);
      }
    };

    const createError = (params?: {
      cause?: unknown;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
    }) =>
      new AgentStartupError({
        agentCommand: this.options.agentCommand,
        exitCode: params?.exitCode ?? child.exitCode ?? null,
        signal: params?.signal ?? child.signalCode ?? null,
        stderrSummary: this.summarizeStartupStderr(startupStderr),
        cause: params?.cause,
      });

    const onError = (error: Error) => {
      finish(createError({ cause: error }));
    };

    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      finish(createError({ exitCode, signal }));
    };

    const onClose = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      finish(createError({ exitCode, signal }));
    };

    const promise = new Promise<never>((_resolve, reject) => {
      rejectPromise = reject;
      child.once("error", onError);
      child.once("exit", onExit);
      child.once("close", onClose);
      if (child.exitCode !== null || child.signalCode !== null) {
        onExit(child.exitCode, child.signalCode);
      }
    });
    void promise.catch(() => {});

    return {
      promise,
      dispose: () => finish(),
      getError: () => failure,
    };
  }

  private async normalizeInitializeError(
    error: unknown,
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    startupStderr: string[],
  ): Promise<unknown> {
    if (error instanceof AgentStartupError) {
      return error;
    }

    const connectionClosedDuringInitialize =
      error instanceof Error && /acp connection closed/i.test(error.message);
    await waitForChildExit(child, 100);
    const childExited = child.exitCode !== null || child.signalCode !== null;
    if (!connectionClosedDuringInitialize && !childExited) {
      return error;
    }

    return new AgentStartupError({
      agentCommand: this.options.agentCommand,
      exitCode: child.exitCode ?? null,
      signal: child.signalCode ?? null,
      stderrSummary: this.summarizeStartupStderr(startupStderr),
      cause: error,
    });
  }

  private selectAuthMethod(methods: AuthMethod[]): AuthSelection | undefined {
    for (const method of methods) {
      const envCredential = readEnvCredential(method.id);
      if (envCredential) {
        return {
          methodId: method.id,
          credential: envCredential,
          source: "env",
        };
      }

      const configCredential = resolveConfiguredAuthCredential(
        method.id,
        this.options.authCredentials,
      );
      if (typeof configCredential === "string" && configCredential.trim().length > 0) {
        return {
          methodId: method.id,
          credential: configCredential,
          source: "config",
        };
      }

      const agentSpecificEnvCredential = this.readAgentSpecificEnvCredential(method.id);
      if (agentSpecificEnvCredential) {
        return {
          methodId: method.id,
          credential: agentSpecificEnvCredential,
          source: "env",
        };
      }
    }

    for (const method of methods) {
      const agentManagedSelection = this.selectAgentManagedAuthMethod(method.id);
      if (agentManagedSelection) {
        return agentManagedSelection;
      }
    }

    return undefined;
  }

  private inheritedEnvPolicy(): InheritedEnvPolicy {
    return { allow: this.options.agentProcessEnvAllow, block: this.options.agentProcessEnvBlock };
  }

  private readAgentSpecificEnvCredential(methodId: string): string | undefined {
    if (
      !this.isGrokBuildAcpCommand() ||
      methodId !== "xai.api_key" ||
      !isInheritedEnvName(this.inheritedEnvPolicy(), "XAI_API_KEY")
    ) {
      return undefined;
    }
    const value = process.env.XAI_API_KEY;
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  }

  private selectAgentManagedAuthMethod(methodId: string): AuthSelection | undefined {
    if (!this.isGrokBuildAcpCommand() || methodId !== "cached_token") {
      return undefined;
    }
    return {
      methodId,
      source: "agent",
    };
  }

  private isGrokBuildAcpCommand(): boolean {
    const { command, args } = resolveAgentCommandParts(
      this.options.agentCommand,
      this.options.agentArgv,
    );
    const executable = command
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\.(cmd|exe|ps1)$/iu, "")
      .toLowerCase();
    const transport = args[1] === "--no-leader" ? args[2] : args[1];
    return executable === "grok" && args[0] === "agent" && transport === "stdio";
  }

  private async authenticateIfRequired(
    connection: ClientConnection,
    authMethods: AuthMethod[],
  ): Promise<void> {
    if (authMethods.length === 0) {
      return;
    }

    const selected = this.selectAuthMethod(authMethods);
    if (!selected) {
      if (this.options.authPolicy === "fail") {
        throw new AuthPolicyError(
          `agent advertised auth methods [${authMethods.map((m) => m.id).join(", ")}] but no matching credentials found`,
        );
      }

      this.log(
        `agent advertised auth methods [${authMethods.map((m) => m.id).join(", ")}] but no matching credentials found — skipping (agent may handle auth internally)`,
      );
      return;
    }

    await connection.agent.request(methods.agent.authenticate, {
      methodId: selected.methodId,
    });

    this.log(`authenticated with method ${selected.methodId} (${selected.source})`);
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
    requestSignal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const owner = this.captureDelegatedRequestOwner(params.sessionId, requestSignal);
    if (!this.isDelegatedRequestActive(owner)) {
      return cancelledPermissionResponse();
    }
    if (!this.hasPermissionOwner(params.sessionId)) {
      return this.finishPermissionRequest(params, owner, cancelledPermissionResponse());
    }

    // Antigravity encodes questions as permissions, with answers marked allow_once.
    // Neither permission policies nor the host's allow/reject API can answer them.
    // Its servers report different agent names, so only the tool-call prefix identifies them.
    if (params.toolCall.toolCallId.startsWith("interaction_")) {
      const response = this.handleModePermissionError(
        params.sessionId,
        new PermissionPromptUnavailableError(
          "Antigravity requested a user answer. acpx cannot answer Antigravity interaction questions; continue in an interactive client.",
        ),
      );
      return this.finishPermissionRequest(params, owner, response);
    }

    const response =
      (await this.tryHandlePermissionRequestWithHost(params, owner)) ??
      (await this.resolvePermissionRequestFromMode(params, owner));
    return this.finishPermissionRequest(params, owner, response);
  }

  private finishPermissionRequest(
    params: RequestPermissionRequest,
    owner: DelegatedRequestOwner,
    response: RequestPermissionResponse,
  ): RequestPermissionResponse {
    const result = this.isDelegatedRequestActive(owner) ? response : cancelledPermissionResponse();
    this.recordPermissionDecision(classifyPermissionDecision(params, result));
    return result;
  }

  private hasPermissionOwner(sessionId: string): boolean {
    // Unowned requests must not bypass a pending turn's permission handler via fallback policy.
    return (
      !this.pendingPromptOwners.some((owner) => owner.permissionHandler !== undefined) ||
      this.pendingPromptOwners.some((owner) => owner.sessionId === sessionId)
    );
  }

  private async handleElicitationRequest(
    request: CreateElicitationRequest,
    requestId: JsonRpcId,
    requestSignal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const resolved = this.resolveElicitationOwner(request);
    if ("response" in resolved) {
      return resolved.response;
    }
    const { active, handler } = resolved.owner;

    const signal = AbortSignal.any(
      [requestSignal, active.elicitationController.signal, active.authority?.signal].filter(
        (candidate): candidate is AbortSignal => candidate !== undefined,
      ),
    );
    const handlerAttempt = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        return await handler(request, { requestId, signal });
      })
      .then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
    const outcome = await raceWithAbort(signal, handlerAttempt);

    if (!this.isCurrentElicitationOwner(active)) {
      return cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.inactive);
    }
    if (!outcome || signal.aborted) {
      return cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.cancelled);
    }
    if (outcome.kind === "error" || !isKnownElicitationResponse(outcome.response)) {
      return cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.unavailable);
    }
    return outcome.response;
  }

  private isCurrentElicitationOwner(active: ActivePromptState): boolean {
    return this.activePrompt?.elicitationController === active.elicitationController;
  }

  private resolveElicitationOwner(
    request: CreateElicitationRequest,
  ): { owner: ElicitationOwner } | { response: CreateElicitationResponse } {
    if (!this.options.elicitationModes?.includes(request.mode as AcpElicitationMode)) {
      return { response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.unsupported) };
    }
    const active = this.activePrompt;
    if (!active) {
      return { response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.inactive) };
    }
    const scope = this.resolveElicitationScope(request, active);
    if ("response" in scope) {
      return scope;
    }
    if (this.isElicitationSessionCancelling(scope.sessionId)) {
      return { response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.cancelled) };
    }
    if (!active.elicitationHandler) {
      return { response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.unavailable) };
    }
    return { owner: { active, handler: active.elicitationHandler } };
  }

  private resolveElicitationScope(
    request: CreateElicitationRequest,
    active: ActivePromptState,
  ): { sessionId: string } | { response: CreateElicitationResponse } {
    const sessionId = elicitationSessionId(request);
    if (sessionId) {
      return sessionId === active.sessionId
        ? { sessionId }
        : {
            response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.mismatchedSession),
          };
    }
    const requestScopeId = elicitationRequestScopeId(request);
    if (requestScopeId === undefined || requestScopeId !== active.requestId) {
      return {
        response: cancelledElicitationResponse(ELICITATION_CANCEL_MESSAGES.requestScoped),
      };
    }
    return { sessionId: active.sessionId };
  }

  private isElicitationSessionCancelling(sessionId: string): boolean {
    return this.closing || this.cancellingSessionIds.has(sessionId);
  }

  private captureDelegatedRequestOwner(
    sessionId: string,
    requestSignal?: AbortSignal,
  ): DelegatedRequestOwner {
    const active = this.pendingPromptOwners.findLast((owner) => owner.sessionId === sessionId);
    const signal = AbortSignal.any(
      [
        active?.requestController.signal ?? this.cancellationSignalForSession(sessionId),
        active?.authority?.signal,
        requestSignal,
      ].filter((candidate): candidate is AbortSignal => candidate !== undefined),
    );
    const epoch = this.closeEpoch;
    return {
      signal,
      permissionHandler: active?.permissionHandler ?? this.options.onPermissionRequest,
      assertActive: () => {
        if (this.closing || this.closeEpoch !== epoch || this.cancellingSessionIds.has(sessionId)) {
          throw RequestError.requestCancelled();
        }
      },
    };
  }

  private isDelegatedRequestActive(owner: DelegatedRequestOwner): boolean {
    try {
      assertControlAuthority(owner);
      return true;
    } catch {
      return false;
    }
  }

  private async tryHandlePermissionRequestWithHost(
    params: RequestPermissionRequest,
    owner: DelegatedRequestOwner,
  ): Promise<RequestPermissionResponse | undefined> {
    const handler = owner.permissionHandler;
    if (!handler) {
      return undefined;
    }
    const { signal } = owner;
    if (!this.isDelegatedRequestActive(owner)) {
      return cancelledPermissionResponse();
    }
    try {
      const decision = await raceWithAbort(
        signal,
        handler(
          {
            sessionId: params.sessionId,
            raw: params,
            inferredKind: inferToolKind(params),
          },
          { signal },
        ),
      );
      return this.hostPermissionDecisionResponse(params, owner, decision);
    } catch (error) {
      return this.hostPermissionErrorResponse(owner, error);
    }
  }

  private hostPermissionDecisionResponse(
    params: RequestPermissionRequest,
    owner: DelegatedRequestOwner,
    decision: Parameters<typeof decisionToResponse>[1] | undefined,
  ): RequestPermissionResponse | undefined {
    if (!this.isDelegatedRequestActive(owner)) {
      return cancelledPermissionResponse();
    }
    if (!decision) {
      return undefined;
    }
    const response = decisionToResponse(
      preferCodexPermissionRefusal(params, this.initResult?.agentInfo?.name),
      decision,
    );
    return decision.outcome === "cancel"
      ? response
      : this.explainPermissionRefusal(params, response);
  }

  private hostPermissionErrorResponse(
    owner: DelegatedRequestOwner,
    error: unknown,
  ): RequestPermissionResponse | undefined {
    if (!this.isDelegatedRequestActive(owner)) {
      return cancelledPermissionResponse();
    }
    // Fall through to the mode-based resolver so a host UI error
    // doesn't take down the turn.
    this.log(
      `onPermissionRequest threw, falling through to mode-based resolver: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }

  private async resolvePermissionRequestFromMode(
    params: RequestPermissionRequest,
    owner: DelegatedRequestOwner,
  ): Promise<RequestPermissionResponse> {
    try {
      assertControlAuthority(owner);
      const result = await resolvePermissionRequest(
        preferCodexPermissionRefusal(params, this.initResult?.agentInfo?.name),
        this.options.permissionMode,
        this.options.nonInteractivePermissions ?? "deny",
        this.options.permissionPolicy,
        owner.signal,
      );
      assertControlAuthority(owner);
      this.emitPermissionEscalation(result.escalation);
      return this.explainPermissionRefusal(params, result.response);
    } catch (error) {
      if (!this.isDelegatedRequestActive(owner)) {
        return cancelledPermissionResponse();
      }
      return this.handleModePermissionError(params.sessionId, error);
    }
  }

  private explainPermissionRefusal(
    params: RequestPermissionRequest,
    response: RequestPermissionResponse,
  ): RequestPermissionResponse {
    const notice = codexPermissionNotice(params, response, this.initResult?.agentInfo?.name);
    if (!notice || this.cancellingSessionIds.has(params.sessionId)) {
      return response;
    }
    try {
      this.eventHandlers.onClientOperation?.({
        method: "session/request_permission",
        status: "completed",
        summary: notice,
        timestamp: isoNow(),
      });
    } catch {
      // A diagnostic observer must not change the resolved permission decision.
    }
    return withPermissionMetadata(response, { permissionNotice: notice });
  }

  private emitPermissionEscalation(
    escalation: Parameters<NonNullable<AcpClientOptions["onPermissionEscalation"]>>[0] | undefined,
  ): void {
    if (escalation) {
      this.eventHandlers.onPermissionEscalation?.(escalation);
    }
  }

  private handleModePermissionError(sessionId: string, error: unknown): RequestPermissionResponse {
    if (!(error instanceof PermissionPromptUnavailableError)) {
      throw error;
    }
    this.notePromptPermissionFailure(sessionId, error);
    return cancelledPermissionResponse();
  }

  private attachAgentLifecycleObservers(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    startedProcess: AcpProcessStarted,
    exitNotificationBarrier: Promise<void>,
  ): void {
    this.attachProcessExitObserver(
      child,
      startedProcess,
      exitNotificationBarrier,
      (exitCode, signal) => {
        this.handleAgentDisconnect(child, "process_exit", exitCode, signal);
        void this.terminateAgentProcess(child);
      },
    );

    child.once("close", (exitCode, signal) => {
      this.handleAgentDisconnect(child, "process_close", exitCode, signal);
    });

    child.stdout.once("close", () => {
      this.handleAgentDisconnect(
        child,
        "pipe_close",
        child.exitCode ?? null,
        child.signalCode ?? null,
      );
    });
  }

  private attachProcessExitObserver(
    child: ChildProcess,
    started: AcpProcessStarted,
    barrier: Promise<void>,
    onProcessExit?: (exitCode: number | null, signal: NodeJS.Signals | null) => void,
  ): void {
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      const exitedAt = isoNow();
      onProcessExit?.(exitCode, signal);
      void barrier.then(() => this.notifyProcessExit(started, exitCode, signal, exitedAt));
    };
    child.once("exit", onExit);
    // Short probes may finish before their spawned-admission observer is attached.
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off("exit", onExit);
      onExit(child.exitCode, child.signalCode);
    }
  }

  private handleAgentDisconnect(
    child: ChildProcess,
    reason: AgentDisconnectReason,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.recordAgentExit(child, reason, exitCode, signal);
    // Initialization owns its failure cleanup so retirement cannot replace the
    // original protocol error with the process exit caused by that cleanup.
    if (this.agent !== child || this.closing || !this.connection) {
      return;
    }
    // Idle owners have no turn finalizer to retire a broken transport's agent
    // and delegated terminals. Stale launch events must not close a replacement.
    void this.close().catch((error: unknown) => {
      this.log(`disconnected agent cleanup failed: ${String(error)}`);
    });
  }

  private notifyProcessSpawnFailure(launch: AcpProcessLaunch, error: unknown): void {
    const handler = this.options.processLifecycle?.onSpawnFailed;
    if (!handler) {
      return;
    }
    const event = Object.freeze({
      ...launch,
      error,
      failedAt: isoNow(),
    });
    try {
      void Promise.resolve(handler(event)).catch((observerError: unknown) => {
        this.logProcessLifecycleError("onSpawnFailed", observerError);
      });
    } catch (observerError) {
      this.logProcessLifecycleError("onSpawnFailed", observerError);
    }
  }

  private notifyProcessExit(
    startedProcess: AcpProcessStarted,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    exitedAt: string,
  ): void {
    const handler = this.options.processLifecycle?.onExit;
    if (!handler) {
      return;
    }
    const event = Object.freeze({
      ...startedProcess,
      exitCode,
      signal,
      exitedAt,
    });
    try {
      void Promise.resolve(handler(event)).catch((error: unknown) => {
        this.logProcessLifecycleError("onExit", error);
      });
    } catch (error) {
      this.logProcessLifecycleError("onExit", error);
    }
  }

  private logProcessLifecycleError(hook: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.log(`process lifecycle ${hook} hook failed: ${message}`);
  }

  private recordAgentExit(
    child: ChildProcess,
    reason: AgentDisconnectReason,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.agent !== child) {
      return;
    }
    const recorded = this.lastAgentExit;
    if (recorded) {
      // A crash usually closes the pipe before Node reports the exit status.
      // Keep the first reason and add that status, but never a signal acpx
      // sent while retiring the agent itself.
      if (
        recorded.unexpectedDuringPrompt &&
        recorded.exitCode === null &&
        recorded.signal === null
      ) {
        this.lastAgentExit = { ...recorded, exitCode, signal };
      }
      return;
    }

    this.lastAgentExit = {
      exitCode,
      signal,
      exitedAt: isoNow(),
      reason,
      unexpectedDuringPrompt: !this.closing && Boolean(this.activePrompt),
    };
    this.rejectPendingConnectionRequests(
      new AgentDisconnectedError(reason, exitCode, signal, {
        outputAlreadyEmitted: Boolean(this.activePrompt),
      }),
    );
  }

  private notePromptPermissionFailure(
    sessionId: string,
    error: PermissionPromptUnavailableError,
  ): void {
    if (!this.promptPermissionFailures.has(sessionId)) {
      this.promptPermissionFailures.set(sessionId, error);
    }
  }

  private consumePromptPermissionFailure(
    sessionId: string,
  ): PermissionPromptUnavailableError | undefined {
    const error = this.promptPermissionFailures.get(sessionId);
    if (error) {
      this.promptPermissionFailures.delete(sessionId);
    }
    return error;
  }

  private async runConnectionRequest<T>(
    run: () => Promise<T>,
    authority?: AcpControlAuthority,
    mapRequestError?: (error: unknown) => unknown,
  ): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const rejectRequestError = (error: unknown) => {
        try {
          reject(mapRequestError ? mapRequestError(error) : error);
        } catch (mappedError) {
          reject(mappedError);
        }
      };
      const pending: PendingConnectionRequest = {
        settled: false,
        reject: rejectRequestError,
      };

      const finish = (cb: () => void) => {
        if (pending.settled) {
          return;
        }
        pending.settled = true;
        this.pendingConnectionRequests.delete(pending);
        cb();
      };

      this.pendingConnectionRequests.add(pending);
      void Promise.resolve()
        .then(async () => {
          if (pending.settled) {
            return { started: false as const };
          }
          // Check in the dispatch microtask; once sent, the native response must still settle.
          try {
            assertControlAuthority(authority);
          } catch (error) {
            finish(() => reject(error));
            return { started: false as const };
          }
          return { started: true as const, value: await run() };
        })
        .then(
          (outcome) => {
            if (outcome.started) {
              finish(() => resolve(outcome.value));
            }
          },
          (error) => finish(() => rejectRequestError(error)),
        );
    });
  }

  private rejectPendingConnectionRequests(error: unknown): void {
    for (const pending of this.pendingConnectionRequests) {
      if (pending.settled) {
        this.pendingConnectionRequests.delete(pending);
        continue;
      }
      pending.settled = true;
      this.pendingConnectionRequests.delete(pending);
      pending.reject(error);
    }
  }

  private async handleReadTextFile(
    params: ReadTextFileRequest,
    requestSignal?: AbortSignal,
  ): Promise<ReadTextFileResponse> {
    try {
      return await this.runDelegatedOperation(params.sessionId, requestSignal, (owner) =>
        this.filesystem.readTextFile(params, owner),
      );
    } catch (error) {
      if (
        (error instanceof FsSafeError && error.code === "not-found") ||
        (error instanceof Error && "code" in error && error.code === "ENOENT")
      ) {
        throw RequestError.resourceNotFound(pathToFileURL(params.path).href);
      }
      throw error;
    }
  }

  private async handleWriteTextFile(
    params: WriteTextFileRequest,
    requestSignal?: AbortSignal,
  ): Promise<WriteTextFileResponse> {
    return await this.runDelegatedOperation(params.sessionId, requestSignal, (owner) =>
      this.filesystem.writeTextFile(params, owner),
    );
  }

  private async handleCreateTerminal(
    params: CreateTerminalRequest,
    requestSignal?: AbortSignal,
  ): Promise<CreateTerminalResponse> {
    return await this.runDelegatedOperation(params.sessionId, requestSignal, (owner) =>
      this.terminalManager.createTerminal(params, owner),
    );
  }

  private async runDelegatedOperation<T>(
    sessionId: string,
    requestSignal: AbortSignal | undefined,
    run: (owner: DelegatedRequestOwner) => Promise<T>,
  ): Promise<T> {
    const owner = this.captureDelegatedRequestOwner(sessionId, requestSignal);
    try {
      assertControlAuthority(owner);
      const result = await run(owner);
      assertControlAuthority(owner);
      return result;
    } catch (error) {
      if (!this.isDelegatedRequestActive(owner)) {
        throw RequestError.requestCancelled();
      }
      this.recordPermissionError(sessionId, error);
      throw error;
    }
  }

  private cancellationSignalForSession(sessionId: string): AbortSignal {
    let controller = this.permissionAbortControllers.get(sessionId);
    if (!controller) {
      controller = new AbortController();
      this.permissionAbortControllers.set(sessionId, controller);
    }
    return controller.signal;
  }

  private takePermissionAbortController(sessionId: string): AbortController | undefined {
    const controller = this.permissionAbortControllers.get(sessionId);
    this.permissionAbortControllers.delete(sessionId);
    return controller;
  }

  private recordPermissionDecision(decision: "approved" | "denied" | "cancelled"): void {
    this.permissionStats.requested += 1;
    if (decision === "approved") {
      this.permissionStats.approved += 1;
      return;
    }
    if (decision === "denied") {
      this.permissionStats.denied += 1;
      return;
    }
    this.permissionStats.cancelled += 1;
  }

  private recordPermissionError(sessionId: string, error: unknown): void {
    if (error instanceof PermissionPromptUnavailableError) {
      this.notePromptPermissionFailure(sessionId, error);
      this.recordPermissionDecision("cancelled");
      return;
    }
    if (error instanceof PermissionDeniedError) {
      this.recordPermissionDecision("denied");
    }
  }

  private async handleSessionUpdate(notification: SessionNotification): Promise<void> {
    const sequence = ++this.observedSessionUpdates;
    this.sessionUpdateChain = this.sessionUpdateChain.then(async () => {
      try {
        if (!this.suppressSessionUpdates) {
          this.eventHandlers.onSessionUpdate?.(notification);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`session update handler failed: ${message}`);
      } finally {
        this.processedSessionUpdates = sequence;
      }
    });

    await this.sessionUpdateChain;
  }

  private async waitForSessionUpdateDrain(idleMs: number, timeoutMs: number): Promise<void> {
    const normalizedIdleMs = Math.max(0, idleMs);
    const normalizedTimeoutMs = Math.max(normalizedIdleMs, timeoutMs);
    const deadline = Date.now() + normalizedTimeoutMs;
    let lastObserved = this.observedSessionUpdates;
    let idleSince = Date.now();

    while (Date.now() <= deadline) {
      const observed = this.observedSessionUpdates;
      if (observed !== lastObserved) {
        lastObserved = observed;
        idleSince = Date.now();
      }

      if (
        this.processedSessionUpdates === this.observedSessionUpdates &&
        Date.now() - idleSince >= normalizedIdleMs
      ) {
        await this.sessionUpdateChain;
        if (this.processedSessionUpdates === this.observedSessionUpdates) {
          return;
        }
      }

      await new Promise<void>((resolve) => {
        setTimeout(resolve, DRAIN_POLL_INTERVAL_MS);
      });
    }

    throw new Error(`Timed out waiting for session replay drain after ${normalizedTimeoutMs}ms`);
  }

  async waitForSessionUpdatesIdle(options?: {
    idleMs?: number;
    timeoutMs?: number;
  }): Promise<void> {
    await this.waitForSessionUpdateDrain(options?.idleMs ?? 0, options?.timeoutMs ?? 0);
  }
}
