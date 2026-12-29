#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  agent,
  type AgentContext,
  type AnyMessage,
  type CloseSessionRequest,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type CloseSessionResponse,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeRequest,
  type InitializeResponse,
  type JsonRpcId,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionId,
  type SessionConfigOption,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SessionInfo,
  methods,
} from "@agentclientprotocol/sdk/unstable";
import { assertNotCancelled, CancelledError, sleepWithCancel } from "./mock-agent-cancellation.js";

type ParsedCommand = {
  command: string;
  args: string[];
};

type QueueLifecycleControl = {
  nonce: string;
  stopPath: string;
  cancelReceiptPath: string;
  leasePath: string;
};

function readQueueLifecycleControl(filePath: string): QueueLifecycleControl {
  const value: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  assertQueueLifecycleControl(value);
  return value;
}

function assertQueueLifecycleControl(value: unknown): asserts value is QueueLifecycleControl {
  if (
    !value ||
    typeof value !== "object" ||
    !("nonce" in value) ||
    typeof value.nonce !== "string" ||
    !value.nonce ||
    !("stopPath" in value) ||
    typeof value.stopPath !== "string" ||
    !value.stopPath ||
    !("cancelReceiptPath" in value) ||
    typeof value.cancelReceiptPath !== "string" ||
    !value.cancelReceiptPath ||
    !("leasePath" in value) ||
    typeof value.leasePath !== "string" ||
    !value.leasePath
  ) {
    throw new Error("Invalid queue lifecycle control");
  }
}

let activePromptRequestId: JsonRpcId | undefined;

type MockAgentOptions = {
  hangOnNewSession: boolean;
  newSessionMeta?: Record<string, string>;
  loadSessionMeta?: Record<string, string>;
  resumeSessionMeta?: Record<string, string>;
  supportsLoadSession: boolean;
  supportsResumeSession: boolean;
  supportsCloseSession: boolean;
  ignoreCloseSession: boolean;
  supportsListSessions: boolean;
  supportsForkSession: boolean;
  listPageSize: number;
  sessionIdMarker?: string;
  closeSessionMarker?: string;
  loadSessionNotFound: boolean;
  resumeSessionNotFound: boolean;
  loadSessionFailsOnEmpty: boolean;
  loadSessionAction?: string;
  newSessionAction?: string;
  initializeAction?: string;
  setSessionModeFails: boolean;
  setSessionModeInvalidParams: boolean;
  setSessionConfigInvalidParams: boolean;
  omitSetConfigOptions: boolean;
  setSessionModelFails: boolean;
  setSessionModelInvalidParams: boolean;
  advertiseConfigOptions: boolean;
  advertiseModels: boolean;
  advertiseDefaultModelSentinel: boolean;
  advertiseModelProvider: boolean;
  advertiseLegacyModels: boolean;
  advertiseCommandsAfterNew: boolean;
  advertiseSteering: boolean;
  modelConfigId: string;
  omitReconnectConfigOptions: boolean;
  omitReconnectModelId?: string;
  reportModelAs?: string;
  replayLoadSessionUpdates: boolean;
  loadReplayText: string;
  ignoreSigterm: boolean;
  cancelDelayMs: number;
  queueLifecycleControl?: QueueLifecycleControl;
  elicitOnNewSession: boolean;
  /** If set, the agent writes its PID to this path at startup (before ACP handshake). */
  pidFile?: string;
};

type SessionState = {
  pendingPrompt?: AbortController;
  receiveSteer?: (text: string) => void;
  hasCompletedPrompt: boolean;
  modeId: string;
  configValues: Record<string, string | boolean>;
  transientPromptAttempts: Record<string, number>;
  modelId: string;
  lastElicitationResponse?: CreateElicitationResponse;
  mcpServers?: NewSessionRequest["mcpServers"];
};

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object") {
    const fromMessage = (error as { message?: unknown }).message;
    if (typeof fromMessage === "string" && fromMessage.trim().length > 0) {
      return fromMessage;
    }

    const fromNested = (
      error as {
        error?: {
          message?: unknown;
        };
      }
    ).error?.message;
    if (typeof fromNested === "string" && fromNested.trim().length > 0) {
      return fromNested;
    }

    try {
      return JSON.stringify(error);
    } catch {
      // ignore serialization failure and fall through
    }
  }
  return String(error);
}

function getPromptText(prompt: ContentBlock[]): string {
  const parts: string[] = [];

  for (const block of prompt) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }

  return parts.join("").trim();
}

function formSchema() {
  return {
    type: "object" as const,
    properties: {
      answer: { type: "string" as const },
    },
    required: ["answer"],
  };
}

function describePromptBlocks(prompt: ContentBlock[]): string {
  return JSON.stringify(
    prompt.map((block) => {
      switch (block.type) {
        case "text":
          return { type: "text", text: block.text };
        case "image":
          return { type: "image", mimeType: block.mimeType, bytes: block.data.length };
        case "audio":
          return { type: "audio", mimeType: block.mimeType, bytes: block.data.length };
        case "resource_link":
          return { type: "resource_link", uri: block.uri };
        case "resource":
          return {
            type: "resource",
            uri: block.resource.uri,
            hasText: "text" in block.resource && typeof block.resource.text === "string",
          };
        default:
          return { type: (block as { type: string }).type };
      }
    }),
  );
}

function splitCommandLine(value: string): ParsedCommand {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const ch of value) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (escaping) {
    current += "\\";
  }

  if (quote) {
    throw new Error(`Invalid command line: ${value}`);
  }

  if (current.length > 0) {
    parts.push(current);
  }

  if (parts.length === 0) {
    throw new Error("Command is required");
  }

  return {
    command: parts[0],
    args: parts.slice(1),
  };
}

function parseOptionValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  return value.trim();
}

function parsePositiveIntegerOption(args: string[], index: number, flag: string): number {
  const value = parseOptionValue(args, index, flag);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

type MetaFlagTarget = "newSessionMeta" | "loadSessionMeta" | "resumeSessionMeta";

type MetaFlagSpec = {
  target: MetaFlagTarget;
  key: string;
  supportsLoadSession?: boolean;
  supportsResumeSession?: boolean;
};

const META_FLAG_SPECS: Record<string, MetaFlagSpec> = {
  "--runtime-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--provider-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--codex-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--claude-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--load-runtime-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-provider-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-codex-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-claude-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--resume-runtime-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-provider-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-codex-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-claude-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
};

function parseMockAgentOptions(argv: string[]): MockAgentOptions {
  const newSessionMeta: Record<string, string> = {};
  const loadSessionMeta: Record<string, string> = {};
  const resumeSessionMeta: Record<string, string> = {};
  let supportsLoadSession = false;
  let supportsResumeSession = false;
  let supportsCloseSession = false;
  let ignoreCloseSession = false;
  let supportsListSessions = false;
  let supportsForkSession = false;
  let listPageSize = 100;
  let sessionIdMarker: string | undefined;
  let closeSessionMarker: string | undefined;
  let loadSessionNotFound = false;
  let resumeSessionNotFound = false;
  let loadSessionFailsOnEmpty = false;
  let loadSessionAction: string | undefined;
  let newSessionAction: string | undefined;
  let initializeAction: string | undefined;
  let setSessionModeFails = false;
  let setSessionModeInvalidParams = false;
  let setSessionConfigInvalidParams = false;
  let setSessionModelFails = false;
  let setSessionModelInvalidParams = false;
  let advertiseConfigOptions = false;
  let advertiseModels = false;
  let advertiseDefaultModelSentinel = false;
  let advertiseModelProvider = false;
  let advertiseLegacyModels = false;
  let advertiseCommandsAfterNew = false;
  let advertiseSteering = false;
  let modelConfigId = "model";
  let omitReconnectConfigOptions = false;
  let omitReconnectModelId: string | undefined;
  let reportModelAs: string | undefined;
  let replayLoadSessionUpdates = false;
  let loadReplayText = "replayed load session update";
  let ignoreSigterm = false;
  let cancelDelayMs = 0;
  let queueLifecycleControl: QueueLifecycleControl | undefined;
  let hangOnNewSession = false;
  let elicitOnNewSession = false;
  let pidFile: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--supports-load-session") {
      supportsLoadSession = true;
      continue;
    }

    if (token === "--load-session-action") {
      supportsLoadSession = true;
      loadSessionAction = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--new-session-action") {
      newSessionAction = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--initialize-action") {
      initializeAction = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--supports-resume-session") {
      supportsResumeSession = true;
      continue;
    }

    if (token === "--load-session-fails-on-empty") {
      supportsLoadSession = true;
      loadSessionFailsOnEmpty = true;
      continue;
    }

    if (token === "--load-session-not-found") {
      supportsLoadSession = true;
      loadSessionNotFound = true;
      continue;
    }

    if (token === "--resume-session-not-found") {
      supportsResumeSession = true;
      resumeSessionNotFound = true;
      continue;
    }

    if (token === "--set-session-mode-fails") {
      setSessionModeFails = true;
      continue;
    }

    if (token === "--set-session-mode-invalid-params") {
      setSessionModeInvalidParams = true;
      continue;
    }

    if (token === "--omit-set-config-options") {
      continue;
    }
    if (token === "--set-session-config-invalid-params") {
      setSessionConfigInvalidParams = true;
      continue;
    }

    if (token === "--set-session-model-fails") {
      setSessionModelFails = true;
      continue;
    }

    if (token === "--set-session-model-invalid-params") {
      setSessionModelInvalidParams = true;
      continue;
    }

    if (token === "--advertise-models") {
      advertiseModels = true;
      continue;
    }

    if (token === "--advertise-default-model-sentinel") {
      advertiseModels = true;
      advertiseDefaultModelSentinel = true;
      continue;
    }

    if (token === "--advertise-model-provider") {
      advertiseModels = true;
      advertiseModelProvider = true;
      continue;
    }

    if (token === "--advertise-legacy-models") {
      advertiseLegacyModels = true;
      continue;
    }

    if (token === "--advertise-commands-after-new") {
      advertiseCommandsAfterNew = true;
      continue;
    }

    if (token === "--advertise-steering") {
      advertiseSteering = true;
      continue;
    }
    if (token === "--model-config-id") {
      modelConfigId = argv[index + 1] ?? "model";
      advertiseModels = true;
      index += 1;
      continue;
    }

    if (token === "--omit-reconnect-config-options") {
      omitReconnectConfigOptions = true;
      continue;
    }

    if (token === "--omit-reconnect-model") {
      omitReconnectModelId = argv[index + 1];
      index += 1;
      continue;
    }

    if (token === "--report-model-as") {
      reportModelAs = argv[index + 1];
      index += 1;
      continue;
    }

    if (token === "--advertise-config-options") {
      advertiseConfigOptions = true;
      continue;
    }

    if (token === "--replay-load-session-updates") {
      supportsLoadSession = true;
      replayLoadSessionUpdates = true;
      continue;
    }

    if (token === "--supports-close-session") {
      supportsCloseSession = true;
      continue;
    }

    if (token === "--ignore-close-session") {
      supportsCloseSession = true;
      ignoreCloseSession = true;
      continue;
    }

    if (token === "--supports-list-sessions") {
      supportsListSessions = true;
      continue;
    }

    if (token === "--supports-fork-session") {
      supportsForkSession = true;
      continue;
    }

    if (token === "--list-page-size") {
      supportsListSessions = true;
      listPageSize = parsePositiveIntegerOption(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--session-id-marker") {
      sessionIdMarker = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--close-session-marker") {
      supportsCloseSession = true;
      closeSessionMarker = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--ignore-sigterm") {
      ignoreSigterm = true;
      continue;
    }

    if (token === "--cancel-delay-ms") {
      cancelDelayMs = parsePositiveIntegerOption(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--queue-lifecycle-control") {
      queueLifecycleControl = readQueueLifecycleControl(parseOptionValue(argv, index + 1, token));
      index += 1;
      continue;
    }

    if (token === "--hang-on-new-session") {
      hangOnNewSession = true;
      continue;
    }

    if (token === "--elicit-on-new-session") {
      elicitOnNewSession = true;
      continue;
    }

    if (token === "--pid-file") {
      pidFile = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--claude-agent-acp") {
      continue;
    }

    if (token === "--load-replay-text") {
      supportsLoadSession = true;
      replayLoadSessionUpdates = true;
      loadReplayText = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    const metaFlag = META_FLAG_SPECS[token];
    if (metaFlag) {
      const value = parseOptionValue(argv, index + 1, token);
      if (metaFlag.target === "newSessionMeta") {
        newSessionMeta[metaFlag.key] = value;
      } else if (metaFlag.target === "loadSessionMeta") {
        loadSessionMeta[metaFlag.key] = value;
      } else {
        resumeSessionMeta[metaFlag.key] = value;
      }
      if (metaFlag.supportsLoadSession) {
        supportsLoadSession = true;
      }
      if (metaFlag.supportsResumeSession) {
        supportsResumeSession = true;
      }
      index += 1;
      continue;
    }

    throw new Error(`Unknown mock-agent option: ${token}`);
  }

  return {
    hangOnNewSession,
    newSessionMeta: Object.keys(newSessionMeta).length > 0 ? { ...newSessionMeta } : undefined,
    loadSessionMeta: Object.keys(loadSessionMeta).length > 0 ? { ...loadSessionMeta } : undefined,
    resumeSessionMeta:
      Object.keys(resumeSessionMeta).length > 0 ? { ...resumeSessionMeta } : undefined,
    supportsLoadSession,
    supportsResumeSession,
    supportsCloseSession,
    ignoreCloseSession,
    supportsListSessions,
    supportsForkSession,
    listPageSize,
    sessionIdMarker,
    closeSessionMarker,
    loadSessionNotFound,
    resumeSessionNotFound,
    loadSessionFailsOnEmpty,
    loadSessionAction,
    newSessionAction,
    initializeAction,
    setSessionModeFails,
    setSessionModeInvalidParams,
    setSessionConfigInvalidParams,
    omitSetConfigOptions: argv.includes("--omit-set-config-options"),
    setSessionModelFails,
    setSessionModelInvalidParams,
    advertiseConfigOptions,
    advertiseModels:
      advertiseModels ||
      ((setSessionModelFails || setSessionModelInvalidParams) && !advertiseLegacyModels),
    advertiseDefaultModelSentinel,
    advertiseModelProvider,
    advertiseLegacyModels,
    advertiseCommandsAfterNew,
    advertiseSteering,
    modelConfigId,
    omitReconnectConfigOptions,
    omitReconnectModelId,
    reportModelAs,
    replayLoadSessionUpdates,
    loadReplayText,
    ignoreSigterm,
    cancelDelayMs,
    queueLifecycleControl,
    elicitOnNewSession,
    pidFile,
  };
}

const DEFAULT_MODEL_ID = "default-model";

function attachLegacyModels<T extends object>(
  response: T,
  session: SessionState,
  enabled: boolean,
): T {
  if (!enabled) {
    return response;
  }
  return Object.assign(response, {
    models: {
      currentModelId: session.modelId,
      availableModels: [
        { modelId: DEFAULT_MODEL_ID, name: "Default Model" },
        { modelId: "alternate-model", name: "Alternate Model" },
      ],
    },
  });
}

function createSessionState(hasCompletedPrompt = false): SessionState {
  return {
    hasCompletedPrompt,
    modeId: "auto",
    modelId: DEFAULT_MODEL_ID,
    configValues: {
      reasoning_effort: "medium",
    },
    transientPromptAttempts: {},
  };
}

function buildMockSessionInventory(cwd: string): SessionInfo[] {
  return [
    {
      sessionId: "mock-session-alpha",
      cwd,
      title: "Alpha task",
      updatedAt: "2026-05-21T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 2,
      },
    },
    {
      sessionId: "mock-session-beta",
      cwd: path.join(cwd, "other"),
      title: "Beta task",
      updatedAt: "2026-05-20T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 4,
      },
    },
    {
      sessionId: "mock-session-gamma",
      cwd,
      updatedAt: "2026-05-19T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 6,
      },
    },
  ];
}

function parseListCursor(cursor: string | null | undefined): number {
  if (!cursor) {
    return 0;
  }

  const parsed = Number(cursor);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw RequestError.invalidParams({ cursor }, "Invalid list cursor");
  }
  return parsed;
}

function buildConfigOptions(
  state: SessionState,
  modelConfigId: string,
  omitModelId?: string,
  currentModelId = state.modelId,
  includeProvider = false,
  includeDefaultModelSentinel = false,
): SetSessionConfigOptionResponse["configOptions"] {
  const reasoningEffort =
    typeof state.configValues.reasoning_effort === "string"
      ? state.configValues.reasoning_effort
      : "medium";

  const modelOptions = [
    ...(includeDefaultModelSentinel ? [{ value: "default", name: "Default" }] : []),
    { value: DEFAULT_MODEL_ID, name: DEFAULT_MODEL_ID },
    { value: "fast-model", name: "fast-model" },
    { value: "smart-model", name: "smart-model" },
    { value: "gpt-5.4", name: "gpt-5.4" },
    { value: "gpt-5.2", name: "gpt-5.2" },
  ].filter((option) => option.value !== omitModelId);

  return [
    ...(includeProvider
      ? [
          {
            id: "provider",
            name: "Provider",
            type: "select",
            category: "model",
            currentValue: "fixture-provider",
            options: [{ value: "fixture-provider", name: "Fixture Provider" }],
          } satisfies SessionConfigOption,
        ]
      : []),
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: state.modeId,
      options: [
        { value: "read-only", name: "Read Only" },
        { value: "auto", name: "Default" },
        { value: "full-access", name: "Full Access" },
        { value: "plan", name: "Plan" },
        { value: "default", name: "Default" },
      ],
    },
    {
      id: modelConfigId,
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModelId,
      options: modelOptions,
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: reasoningEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Xhigh" },
      ],
    },
  ];
}

class MockAgent {
  private readonly connection: AgentContext;
  private readonly sessions = new Map<SessionId, SessionState>();
  private readonly options: MockAgentOptions;
  private readonly queueCancellationPhases = new Set<"entry" | "before-result">();
  private clientCapabilities?: InitializeRequest["clientCapabilities"];

  constructor(connection: AgentContext, options: MockAgentOptions) {
    this.connection = connection;
    this.options = options;
  }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.clientCapabilities = structuredClone(params.clientCapabilities);
    const sessionCapabilities = {
      ...(this.options.supportsCloseSession ? { close: {} } : {}),
      ...(this.options.supportsListSessions ? { list: {} } : {}),
      ...(this.options.supportsForkSession ? { fork: {} } : {}),
      ...(this.options.supportsResumeSession ? { resume: {} } : {}),
    };
    await this.runOptionalAction("initialize", this.options.initializeAction);
    return {
      protocolVersion: PROTOCOL_VERSION,
      authMethods: [],
      agentCapabilities: {
        mcpCapabilities: { http: true, sse: true },
        ...(this.options.supportsLoadSession ? { loadSession: true } : {}),
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        ...(Object.keys(sessionCapabilities).length > 0 ? { sessionCapabilities } : {}),
      },
      ...(this.options.advertiseSteering ? { _meta: { steering: { supported: true } } } : {}),
    };
  }

  async authenticate(): Promise<void> {
    return;
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    if (this.options.hangOnNewSession) {
      return await new Promise<NewSessionResponse>(() => {});
    }

    const sessionId = randomUUID();
    this.sessions.set(sessionId, { ...createSessionState(false), mcpServers: params.mcpServers });
    if (this.options.sessionIdMarker) {
      writeFileSync(this.options.sessionIdMarker, `${sessionId}\n`);
    }

    await this.runOptionalAction(sessionId, this.options.newSessionAction);

    if (this.options.elicitOnNewSession) {
      const response = await this.connection.request(methods.client.elicitation.create, {
        mode: "form",
        requestId: "session-new",
        message: "Configure the session",
        requestedSchema: formSchema(),
      });
      this.ensureSession(sessionId).lastElicitationResponse = response;
    }

    const response: NewSessionResponse = { sessionId };

    if (this.options.newSessionMeta) {
      response._meta = { ...this.options.newSessionMeta };
    }

    if (this.options.advertiseModels || this.options.advertiseConfigOptions) {
      response.configOptions = buildConfigOptions(
        this.sessions.get(sessionId) ?? createSessionState(false),
        this.options.modelConfigId,
        this.options.omitReconnectModelId,
        undefined,
        this.options.advertiseModelProvider,
        this.options.advertiseDefaultModelSentinel,
      );
    }

    const result = attachLegacyModels(
      response,
      this.ensureSession(sessionId),
      this.options.advertiseLegacyModels,
    );
    if (this.options.advertiseCommandsAfterNew) {
      setImmediate(() => {
        void this.sendAvailableCommands(sessionId);
      });
    }
    return result;
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    if (!this.options.supportsLoadSession) {
      throw new Error("loadSession is not supported");
    }

    if (this.options.loadSessionNotFound) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    this.assertMarkedSession(params.sessionId);

    const existing = this.sessions.get(params.sessionId);
    if (this.options.loadSessionFailsOnEmpty && (!existing || !existing.hasCompletedPrompt)) {
      const error = new Error("Internal error") as Error & {
        code: number;
        data: {
          details: string;
        };
      };
      error.code = -32603;
      error.data = {
        details: "Query closed before response received",
      };
      throw error;
    }

    this.sessions.set(params.sessionId, {
      ...(existing ?? createSessionState(false)),
      mcpServers: params.mcpServers,
    });

    if (this.options.loadSessionAction) {
      await this.handlePrompt(
        params.sessionId,
        this.options.loadSessionAction,
        new AbortController().signal,
      );
    }

    if (this.options.replayLoadSessionUpdates) {
      await this.sendAssistantMessage(params.sessionId, this.options.loadReplayText);
    }

    return this.buildSessionReconnectResponse(params.sessionId, this.options.loadSessionMeta);
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    if (!this.options.supportsResumeSession) {
      throw new Error("resumeSession is not supported");
    }

    if (this.options.resumeSessionNotFound) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    this.assertMarkedSession(params.sessionId);

    const existing = this.sessions.get(params.sessionId);
    this.sessions.set(params.sessionId, existing ?? createSessionState(false));

    return this.buildSessionReconnectResponse(params.sessionId, this.options.resumeSessionMeta);
  }

  private buildSessionReconnectResponse(
    sessionId: SessionId,
    responseMeta: Record<string, string> | undefined,
  ): LoadSessionResponse {
    const response: LoadSessionResponse = {};

    if (responseMeta) {
      response._meta = { ...responseMeta };
    }

    if (
      !this.options.omitReconnectConfigOptions &&
      (this.options.advertiseModels || this.options.advertiseConfigOptions)
    ) {
      response.configOptions = buildConfigOptions(
        this.sessions.get(sessionId) ?? createSessionState(false),
        this.options.modelConfigId,
        this.options.omitReconnectModelId,
        undefined,
        this.options.advertiseModelProvider,
        this.options.advertiseDefaultModelSentinel,
      );
    }

    return attachLegacyModels(
      response,
      this.ensureSession(sessionId),
      this.options.advertiseLegacyModels,
    );
  }

  private assertMarkedSession(sessionId: SessionId): void {
    if (!this.options.sessionIdMarker) {
      return;
    }
    const expectedSessionId = readFileSync(this.options.sessionIdMarker, "utf8").trim();
    if (sessionId !== expectedSessionId) {
      throw RequestError.resourceNotFound(sessionId);
    }
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    this.sessions.delete(params.sessionId);
    if (this.options.closeSessionMarker) {
      writeFileSync(this.options.closeSessionMarker, `${params.sessionId}\n`, { flag: "a" });
    }
    if (this.options.ignoreCloseSession) {
      return await new Promise(() => {});
    }
    return {};
  }

  async forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    if (!this.options.supportsForkSession) {
      throw RequestError.methodNotFound("session/fork");
    }
    const sessionId = `${params.sessionId}-fork`;
    this.sessions.set(sessionId, {
      ...createSessionState(false),
      mcpServers: params.mcpServers ?? [],
    });
    return { sessionId };
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    if (!this.options.supportsListSessions) {
      throw RequestError.methodNotFound("session/list");
    }

    const start = parseListCursor(params.cursor);
    const cwd = params.cwd ?? undefined;
    const sessions = buildMockSessionInventory(cwd ?? process.cwd()).filter((session) =>
      cwd ? session.cwd === cwd : true,
    );
    for (const [sessionId, state] of this.sessions) {
      if (state.hasCompletedPrompt && (!cwd || cwd === process.cwd())) {
        sessions.push({ sessionId, cwd: process.cwd(), title: "Read fixture notes" });
      }
    }
    const pageEnd = start + this.options.listPageSize;
    return {
      _meta: {
        source: "mock-agent-list",
      },
      sessions: sessions.slice(start, pageEnd),
      nextCursor: pageEnd < sessions.length ? String(pageEnd) : undefined,
    };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        `Unknown session: ${params.sessionId}`,
      );
    }

    session.pendingPrompt?.abort();
    const promptAbort = new AbortController();
    session.pendingPrompt = promptAbort;
    const text = getPromptText(params.prompt);

    if (text === "partial-retryable-error" || text === "late-retryable-error") {
      try {
        if (text === "late-retryable-error") {
          setTimeout(() => {
            void this.sendAssistantMessage(params.sessionId, "partial update").catch(() => {});
          }, 50);
        } else {
          await this.sendAssistantMessage(params.sessionId, "partial update");
        }
        const error = new Error("Internal error") as Error & {
          code: number;
          data: {
            details: string;
          };
        };
        error.code = -32603;
        error.data = {
          details: "transient failure after partial output",
        };
        throw error;
      } finally {
        if (session.pendingPrompt === promptAbort) {
          session.pendingPrompt = undefined;
        }
      }
    }

    if (text === "retryable-error-once") {
      const attempts = session.transientPromptAttempts[text] ?? 0;
      session.transientPromptAttempts[text] = attempts + 1;
      if (attempts === 0) {
        try {
          const error = new Error("Internal error") as Error & {
            code: number;
            data: {
              details: string;
            };
          };
          error.code = -32603;
          error.data = {
            details: "transient failure before output",
          };
          throw error;
        } finally {
          if (session.pendingPrompt === promptAbort) {
            session.pendingPrompt = undefined;
          }
        }
      }
    }

    if (text.startsWith("prompt-error ")) {
      try {
        return await this.failPrompt(params.sessionId, text.slice("prompt-error ".length));
      } finally {
        if (session.pendingPrompt === promptAbort) {
          session.pendingPrompt = undefined;
        }
      }
    }

    try {
      const response =
        text === "inspect-prompt"
          ? describePromptBlocks(params.prompt)
          : await this.handlePrompt(params.sessionId, text, promptAbort.signal);
      session.hasCompletedPrompt = true;
      await this.sendAssistantMessage(params.sessionId, response);
      return { stopReason: "end_turn" };
    } catch (error) {
      if (promptAbort.signal.aborted || error instanceof CancelledError) {
        this.recordQueueCancellation(params.sessionId, "before-result");
        return { stopReason: "cancelled" };
      }

      await this.sendAssistantMessage(params.sessionId, `error: ${toErrorMessage(error)}`);
      return { stopReason: "end_turn" };
    } finally {
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
    }
  }

  private recordQueueCancellation(sessionId: SessionId, phase: "entry" | "before-result"): void {
    const control = this.options.queueLifecycleControl;
    if (!control || this.queueCancellationPhases.has(phase)) {
      return;
    }
    let lease: { pid: unknown; ownerGeneration: unknown } | null = null;
    try {
      const value: unknown = JSON.parse(readFileSync(control.leasePath, "utf8"));
      if (value && typeof value === "object" && "pid" in value && "ownerGeneration" in value) {
        lease = { pid: value.pid, ownerGeneration: value.ownerGeneration };
      }
    } catch {
      // Missing or unreadable lease evidence must fail the test without holding cancellation.
    }
    const pending = this.sessions.get(sessionId)?.pendingPrompt;
    writeFileSync(
      control.cancelReceiptPath,
      `${JSON.stringify({
        nonce: control.nonce,
        pid: process.pid,
        phase,
        lease,
        promptPending: pending !== undefined,
        promptAborted: pending?.signal.aborted ?? false,
      })}\n`,
      { flag: "a" },
    );
    this.queueCancellationPhases.add(phase);
  }

  async cancel(params: { sessionId: SessionId }): Promise<void> {
    this.recordQueueCancellation(params.sessionId, "entry");
    if (this.options.cancelDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.options.cancelDelayMs));
    }
    this.sessions.get(params.sessionId)?.pendingPrompt?.abort();
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = this.ensureSession(params.sessionId);
    if (this.options.setSessionModeInvalidParams) {
      const error = new Error("Invalid params") as Error & {
        code: number;
        data: {
          method: string;
          modeId: string;
        };
      };
      error.code = -32602;
      error.data = {
        method: "session/set_mode",
        modeId: params.modeId,
      };
      throw error;
    }
    if (this.options.setSessionModeFails) {
      throw new Error("setSessionMode failed");
    }
    session.modeId = params.modeId;
    return {};
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.ensureSession(params.sessionId);
    if (
      this.options.setSessionConfigInvalidParams ||
      (params.configId === this.options.modelConfigId && this.options.setSessionModelInvalidParams)
    ) {
      const error = new Error("Invalid params") as Error & {
        code: number;
        data: {
          method: string;
          configId: string;
          value: string | boolean;
        };
      };
      error.code = -32602;
      error.data = {
        method: "session/set_config_option",
        configId: params.configId,
        value: params.value,
      };
      throw error;
    }
    if (params.configId === "mode" && typeof params.value === "string") {
      session.modeId = params.value;
    } else if (params.configId === this.options.modelConfigId && typeof params.value === "string") {
      if (this.options.setSessionModelFails) {
        throw new Error("setSessionModel failed");
      }
      session.modelId = params.value;
    } else {
      session.configValues[params.configId] = params.value;
    }

    if (this.options.omitSetConfigOptions) {
      // Exercise a nonconforming acknowledgement without an option catalog.
      return {} as SetSessionConfigOptionResponse;
    }

    return {
      configOptions: buildConfigOptions(
        session,
        this.options.modelConfigId,
        this.options.omitReconnectModelId,
        this.options.reportModelAs,
        this.options.advertiseModelProvider,
        this.options.advertiseDefaultModelSentinel,
      ),
    };
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === "session/steering" || method === "_session/steering") {
      return this.steer(params);
    }
    if (method !== "session/set_model") {
      throw RequestError.methodNotFound(method);
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const modelId = typeof params.modelId === "string" ? params.modelId : "";
    if (!sessionId || !modelId) {
      throw RequestError.invalidParams({ method, params });
    }
    if (this.options.setSessionModelInvalidParams) {
      throw RequestError.invalidParams({ method, params });
    }
    if (this.options.setSessionModelFails) {
      throw new Error("setSessionModel failed");
    }
    this.ensureSession(sessionId).modelId = modelId;
    return {};
  }

  private steer(params: Record<string, unknown>): Record<string, unknown> {
    if (!this.options.advertiseSteering) {
      throw RequestError.methodNotFound("_session/steering");
    }
    const session =
      typeof params.sessionId === "string" ? this.sessions.get(params.sessionId) : undefined;
    const receive = session?.pendingPrompt ? session.receiveSteer : undefined;
    if (!receive || !Array.isArray(params.prompt)) {
      return { outcome: "promptRequired" };
    }
    receive(getPromptText(params.prompt as PromptRequest["prompt"]));
    return { outcome: "injected" };
  }

  private async sendAssistantMessage(sessionId: SessionId, text: string): Promise<void> {
    await this.connection.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text,
        },
      },
    });
  }

  /**
   * `prompt-error {"streamText"?, "code", "message", "data"?}` optionally streams
   * assistant text, then fails the prompt with exactly that JSON-RPC error.
   */
  private async failPrompt(sessionId: SessionId, spec: string): Promise<never> {
    const parsed: unknown = JSON.parse(spec);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("code" in parsed) ||
      typeof parsed.code !== "number" ||
      !("message" in parsed) ||
      typeof parsed.message !== "string"
    ) {
      throw new Error(`Invalid prompt-error spec: ${spec}`);
    }
    if ("streamText" in parsed && typeof parsed.streamText === "string") {
      await this.sendAssistantMessage(sessionId, parsed.streamText);
    }
    throw new RequestError(parsed.code, parsed.message, "data" in parsed ? parsed.data : undefined);
  }

  private async sendAvailableCommands(sessionId: SessionId): Promise<void> {
    await this.connection.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            name: "fixture-command",
            description: "Advertised after session creation",
          },
        ],
      },
    });
  }

  private emitLateToolCall(sessionId: SessionId, delayMs: number, text: string): void {
    const scheduledDelay = Math.max(0, Math.round(delayMs));
    const toolCallId = randomUUID();

    setTimeout(() => {
      void (async () => {
        await this.connection.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "LateTool",
            kind: "other",
            status: "in_progress",
            rawInput: {
              text,
            },
          },
        });

        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });

        await this.connection.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "LateTool",
            kind: "other",
            status: "completed",
            rawInput: {
              text,
            },
            rawOutput: {
              echoedText: text,
            },
          },
        });
      })().catch((error: unknown) => {
        process.stderr.write(`late-tool failed: ${toErrorMessage(error)}\n`);
      });
    }, scheduledDelay);
  }

  private ensureSession(sessionId: SessionId): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = createSessionState(false);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private async runOptionalAction(sessionId: SessionId, action: string | undefined): Promise<void> {
    if (!action) {
      return;
    }
    try {
      await this.handlePrompt(sessionId, action, new AbortController().signal);
    } catch {
      // Keep the handshake going after a rejected or failed callback.
    }
  }

  private async handlePrompt(
    sessionId: SessionId,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    assertNotCancelled(signal);

    if (text.startsWith("echo ")) {
      return text.slice("echo ".length);
    }
    if (text === "echo") {
      return "";
    }
    if (text.startsWith("env ")) {
      const names = text.slice("env ".length).split(" ");
      return JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name]])));
    }
    if (text === "retryable-error-once") {
      return "recovered after retry";
    }

    if (text === "session-mcp-servers") {
      return JSON.stringify(this.ensureSession(sessionId).mcpServers);
    }

    if (text === "client-capabilities") {
      return JSON.stringify(this.clientCapabilities);
    }

    if (text.startsWith("elicitation ")) {
      return await this.handleElicitation(sessionId, text.slice("elicitation ".length), signal);
    }

    if (text.startsWith("extension-notification ")) {
      const rest = text.slice("extension-notification ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: extension-notification <method> <message>");
      }

      const method = rest.slice(0, firstSpace).trim();
      const message = rest.slice(firstSpace + 1).trim();
      if (message.length === 0) {
        throw new Error("Usage: extension-notification <method> <message>");
      }

      await this.connection.notify(method, { message });
      return `extension notification accepted: ${method}`;
    }

    if (text.startsWith("extension-request ")) {
      const rest = text.slice("extension-request ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: extension-request <method> <message>");
      }

      const method = rest.slice(0, firstSpace).trim();
      const message = rest.slice(firstSpace + 1).trim();
      const response = await this.connection.request<Record<string, unknown>>(method, { message });
      return `extension request accepted: ${method} ${JSON.stringify(response)}`;
    }

    if (text.startsWith("late-tool ")) {
      const rest = text.slice("late-tool ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: late-tool <milliseconds> <text>");
      }

      const rawMs = rest.slice(0, firstSpace).trim();
      const lateText = rest.slice(firstSpace + 1).trim();
      const delayMs = Number(rawMs);

      if (!Number.isFinite(delayMs) || delayMs < 0 || lateText.length === 0) {
        throw new Error("Usage: late-tool <milliseconds> <text>");
      }

      await this.sendAssistantMessage(sessionId, "writing now");
      this.emitLateToolCall(sessionId, delayMs, lateText);
      return `late-tool scheduled: ${lateText}`;
    }

    if (text.startsWith("read ")) {
      const filePath = text.slice("read ".length).trim();
      if (!filePath) {
        throw new Error("Usage: read <path>");
      }

      const readResult = await this.connection.request(methods.client.fs.readTextFile, {
        sessionId,
        path: filePath,
      });
      return readResult.content;
    }

    if (text.startsWith("read-tool ")) {
      const filePath = text.slice("read-tool ".length).trim();
      if (!filePath) {
        throw new Error("Usage: read-tool <path>");
      }

      const toolCallId = randomUUID();
      await this.connection.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Read",
          kind: "read",
          status: "in_progress",
          rawInput: {
            filePath,
          },
        },
      });

      const readResult = await this.connection.request(methods.client.fs.readTextFile, {
        sessionId,
        path: filePath,
      });

      await this.connection.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          title: "Read",
          kind: "read",
          status: "completed",
          rawInput: {
            filePath,
          },
          rawOutput: {
            content: readResult.content,
          },
        },
      });

      return `read complete: ${filePath}`;
    }

    if (text.startsWith("permission-write ")) {
      const write = text.slice("permission-write ".length);
      const permission = await this.handlePrompt(sessionId, `permission edit ${write}`, signal);
      return permission === "permission selected:allow"
        ? await this.handlePrompt(
            sessionId,
            `write ${path.resolve(write.slice(0, write.indexOf(" ")))} ${write.slice(write.indexOf(" ") + 1)}`,
            signal,
          )
        : permission;
    }

    if (text.startsWith("write ")) {
      const rest = text.slice("write ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: write <path> <content>");
      }

      const filePath = rest.slice(0, firstSpace).trim();
      const content = rest.slice(firstSpace + 1);

      await this.connection.request(methods.client.fs.writeTextFile, {
        sessionId,
        path: filePath,
        content,
      });

      return `wrote ${filePath}`;
    }

    if (text.startsWith("permission ") || text.startsWith("permission-options ")) {
      const duplicateOptions = text.startsWith("permission-options ");
      const prefix = duplicateOptions ? "permission-options " : "permission ";
      const rest = text.slice(prefix.length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: permission <kind> <title>");
      }

      const rawKind = rest.slice(0, firstSpace).trim();
      const title = rest.slice(firstSpace + 1).trim();
      const toolCallId = randomUUID();
      const response = await this.connection.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId,
          title,
          kind: rawKind as RequestPermissionRequest["toolCall"]["kind"],
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          ...(duplicateOptions
            ? [
                {
                  optionId: "allow-alternative",
                  name: "Allow alternative",
                  kind: "allow_once" as const,
                },
              ]
            : []),
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });

      if (response.outcome.outcome === "selected") {
        return `permission selected:${response.outcome.optionId}`;
      }
      return "permission cancelled";
    }

    if (text.startsWith("terminal ")) {
      const rawCommand = text.slice("terminal ".length).trim();
      if (!rawCommand) {
        throw new Error("Usage: terminal <command>");
      }

      return await this.runTerminalCommand(sessionId, rawCommand, signal);
    }

    if (text.startsWith("sleep ")) {
      const rawMs = text.slice("sleep ".length).trim();
      if (!rawMs) {
        throw new Error("Usage: sleep <milliseconds>");
      }

      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Usage: sleep <milliseconds>");
      }

      await sleepWithCancel(Math.round(ms), signal);
      return `slept ${Math.round(ms)}ms`;
    }

    if (text.startsWith("wait-steer ")) {
      const ms = Number(text.slice("wait-steer ".length).trim());
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Usage: wait-steer <milliseconds>");
      }
      const session = this.ensureSession(sessionId);
      const steered = new Promise<string>((resolve) => {
        session.receiveSteer = resolve;
      });
      const stop = new AbortController();
      const timedOut = sleepWithCancel(Math.round(ms), AbortSignal.any([signal, stop.signal])).then(
        () => undefined,
      );
      try {
        await this.sendAssistantMessage(sessionId, "waiting for steer");
        const outcome = await Promise.race([steered, timedOut]);
        return outcome === undefined ? "no steer" : `steered: ${outcome}`;
      } finally {
        session.receiveSteer = undefined;
        stop.abort();
        await timedOut.catch(() => {});
      }
    }

    if (text.startsWith("stream-wait-file ")) {
      const releaseFile = text.slice("stream-wait-file ".length).trim();
      if (!releaseFile) {
        throw new Error("Usage: stream-wait-file <release-file>");
      }
      await this.sendAssistantMessage(sessionId, "flow-held");
      while (!existsSync(releaseFile)) {
        await sleepWithCancel(10, signal);
      }
      return "stream-wait-file done: flow-held";
    }

    if (text.startsWith("stream-sleep ")) {
      const rest = text.slice("stream-sleep ".length).trim();
      const firstSpace = rest.search(/\s/);
      if (firstSpace <= 0) {
        throw new Error("Usage: stream-sleep <milliseconds> <text>");
      }

      const rawMs = rest.slice(0, firstSpace).trim();
      const liveText = rest.slice(firstSpace + 1).trim();
      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0 || liveText.length === 0) {
        throw new Error("Usage: stream-sleep <milliseconds> <text>");
      }

      await this.sendAssistantMessage(sessionId, liveText);
      await sleepWithCancel(Math.round(ms), signal);
      return `stream-sleep done: ${liveText}`;
    }

    if (text === "disconnect-after-output") {
      await this.sendAssistantMessage(sessionId, "partial ");
      process.exit(91);
    }

    if (text.startsWith("disconnect ")) {
      const rawMs = text.slice("disconnect ".length).trim();
      if (!rawMs) {
        throw new Error("Usage: disconnect <milliseconds>");
      }

      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Usage: disconnect <milliseconds>");
      }

      if (disconnectGateDirectory) {
        writeFileSync(path.join(disconnectGateDirectory, "ready"), "ready\n", { flag: "wx" });
        while (!existsSync(path.join(disconnectGateDirectory, "release"))) {
          await sleepWithCancel(10, signal);
        }
      }
      await sleepWithCancel(Math.round(ms), signal);
      if (disconnectGateDirectory) {
        writeFileSync(path.join(disconnectGateDirectory, "disconnect-exit"), "91\n", {
          flag: "wx",
        });
      }
      process.exit(91);
    }

    if (text.startsWith("kill-terminal ")) {
      const rawCommand = text.slice("kill-terminal ".length).trim();
      if (!rawCommand) {
        throw new Error("Usage: kill-terminal <command>");
      }

      return await this.runKillTerminalCommand(sessionId, rawCommand, signal);
    }

    if (text === "compaction-demo") {
      await this.sendAssistantMessage(sessionId, "before");
      if (!this.clientCapabilities?.session?.compaction) {
        // Like real adapters, fall back to a tool call for clients without the capability.
        await this.connection.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "demo", title: "Compacting" },
        });
        await this.sendAssistantMessage(sessionId, "after");
        return "compaction-demo done";
      }
      await this.connection.notify(methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "compaction_update", compactionId: "demo", status: "in_progress" },
      });
      await this.connection.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "compaction_summary_chunk",
          compactionId: "demo",
          content: { type: "text", text: "Retained context" },
        },
      });
      await this.connection.notify(methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "compaction_update", compactionId: "demo", status: "completed" },
      });
      await this.sendAssistantMessage(sessionId, "after");
      return "compaction-demo done";
    }

    return `unrecognized prompt: ${text}`;
  }

  private async handleElicitation(
    sessionId: SessionId,
    command: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (command === "complete") {
      await this.connection.notify(methods.client.elicitation.complete, {
        elicitationId: "elicitation-123",
      });
      return "elicitation complete accepted";
    }

    if (command === "last-response") {
      return JSON.stringify(this.ensureSession(sessionId).lastElicitationResponse ?? null);
    }

    const request: CreateElicitationRequest =
      command === "request-scoped"
        ? {
            mode: "form",
            requestId: activePromptRequestId ?? "missing-prompt-request",
            message: "Choose a value",
            requestedSchema: formSchema(),
          }
        : command === "mismatched-session"
          ? {
              mode: "form",
              sessionId: "wrong-session",
              toolCallId: "tool-123",
              message: "Choose a value",
              requestedSchema: formSchema(),
            }
          : command === "custom-mode"
            ? {
                mode: "future-mode",
                sessionId,
                message: "Choose a value",
              }
            : {
                mode: command === "url" ? "url" : "form",
                sessionId,
                toolCallId: "tool-123",
                message: "Choose a value",
                ...(command === "url"
                  ? { elicitationId: "elicitation-123", url: "https://example.invalid/input" }
                  : { requestedSchema: formSchema() }),
              };

    if (command === "late") {
      void this.connection.request(methods.client.elicitation.create, request).then((response) => {
        this.ensureSession(sessionId).lastElicitationResponse = response;
      });
      return "elicitation dispatched";
    }

    if (command === "timeout-late") {
      void this.connection.request(methods.client.elicitation.create, request).then((response) => {
        this.ensureSession(sessionId).lastElicitationResponse = response;
      });
      await sleepWithCancel(5_000, signal);
      return "elicitation timeout completed";
    }

    if (command === "request-cancel") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30);
      try {
        const response = await this.connection.request(methods.client.elicitation.create, request, {
          cancellationSignal: controller.signal,
        });
        return `elicitation request completed:${JSON.stringify(response)}:aborted:${controller.signal.aborted}`;
      } catch {
        return `elicitation request cancelled:${controller.signal.aborted}`;
      } finally {
        clearTimeout(timer);
      }
    }

    const response = await this.connection.request(methods.client.elicitation.create, request, {
      cancellationSignal: signal,
    });
    this.ensureSession(sessionId).lastElicitationResponse = response;
    if (command === "form-no-echo") {
      return `elicitation ${response.action}`;
    }
    return JSON.stringify(response);
  }

  private async runTerminalCommand(
    sessionId: SessionId,
    rawCommand: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { command, args } = splitCommandLine(rawCommand);
    const terminal = await this.connection.createTerminal({
      sessionId,
      command,
      args,
    });

    try {
      let outputSnapshot = await terminal.currentOutput();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        assertNotCancelled(signal);
        if (outputSnapshot.exitStatus) {
          break;
        }

        await sleepWithCancel(40, signal);
        outputSnapshot = await terminal.currentOutput();
      }

      const exitStatus = await terminal.waitForExit();
      const finalOutput = await terminal.currentOutput();

      return [
        finalOutput.output.trimEnd(),
        `exit: ${exitStatus.exitCode ?? "null"} signal: ${exitStatus.signal ?? "null"}`,
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    } finally {
      await terminal.release();
    }
  }

  private async runKillTerminalCommand(
    sessionId: SessionId,
    rawCommand: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { command, args } = splitCommandLine(rawCommand);
    const terminal = await this.connection.createTerminal({
      sessionId,
      command,
      args,
    });

    try {
      await sleepWithCancel(120, signal);
      await terminal.kill();
      const exitStatus = await terminal.waitForExit();
      const finalOutput = await terminal.currentOutput();

      return [
        `killed terminal`,
        `exit: ${exitStatus.exitCode ?? "null"} signal: ${exitStatus.signal ?? "null"}`,
        finalOutput.output.trimEnd(),
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    } finally {
      await terminal.release();
    }
  }
}

const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const baseStream = ndJsonStream(output, input);
const stream = {
  readable: new ReadableStream<AnyMessage>({
    async start(controller) {
      const reader = baseStream.readable.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          if ("method" in value && value.method === methods.agent.session.prompt && "id" in value) {
            activePromptRequestId = value.id;
          }
          const requestLog = process.env.ACPX_TEST_REQUEST_LOG;
          if (requestLog) {
            appendFileSync(requestLog, `${JSON.stringify({ pid: process.pid, ...value })}\n`);
          }
          controller.enqueue(value);
        }
      } finally {
        reader.releaseLock();
        controller.close();
      }
    },
  }),
  writable: baseStream.writable,
};
const mockAgentOptions = parseMockAgentOptions(process.argv.slice(2));

const queueLifecycleControl = mockAgentOptions.queueLifecycleControl;
if (queueLifecycleControl) {
  const retireIfRequested = () => {
    let request: string;
    try {
      request = readFileSync(queueLifecycleControl.stopPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (request === queueLifecycleControl.nonce) {
      writeFileSync(
        `${queueLifecycleControl.stopPath}.ack`,
        JSON.stringify({ nonce: request, pid: process.pid }),
      );
      process.exit(94);
    }
  };
  setInterval(retireIfRequested, 20).unref();
  retireIfRequested();
}

// Publish only after the optional fixture-owned retirement channel is installed.
if (mockAgentOptions.pidFile) {
  writeFileSync(mockAgentOptions.pidFile, `${process.pid}\n`, "utf8");
}

if (mockAgentOptions.ignoreSigterm) {
  process.on("SIGTERM", () => {
    // Intentionally ignore to exercise ACP client SIGKILL fallback behavior.
  });
}

const disconnectGateDirectory = process.env.ACPX_TEST_DISCONNECT_GATE;
if (disconnectGateDirectory) {
  setTimeout(() => {
    process.stderr.write("Synthetic disconnect gate exceeded its 30-second safety bound\n");
    process.exit(92);
  }, 30_000);
}

let mockAgent: MockAgent;
const connection = agent()
  .onRequest(methods.agent.initialize, ({ params }) => mockAgent.initialize(params))
  .onRequest(methods.agent.authenticate, () => mockAgent.authenticate())
  .onRequest(methods.agent.session.new, ({ params }) => mockAgent.newSession(params))
  .onRequest(methods.agent.session.load, ({ params }) => mockAgent.loadSession(params))
  .onRequest(methods.agent.session.resume, ({ params }) => mockAgent.resumeSession(params))
  .onRequest(methods.agent.session.close, ({ params }) => mockAgent.closeSession(params))
  .onRequest(methods.agent.session.list, ({ params }) => mockAgent.listSessions(params))
  .onRequest(methods.agent.session.fork, ({ params }) => mockAgent.forkSession(params))
  .onRequest(methods.agent.session.prompt, ({ params }) => mockAgent.prompt(params))
  .onRequest(methods.agent.session.setMode, ({ params }) => mockAgent.setSessionMode(params))
  .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
    mockAgent.setSessionConfigOption(params),
  )
  .onRequest("*", ({ method, params }) =>
    mockAgent.extMethod(method, (params ?? {}) as Record<string, unknown>),
  )
  .onNotification(methods.agent.session.cancel, ({ params }) => mockAgent.cancel(params))
  .connect(stream);
mockAgent = new MockAgent(connection.client, mockAgentOptions);
