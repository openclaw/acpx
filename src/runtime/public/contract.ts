import type { AcpAgentRegistry } from "../../agent-registry.js";
import type { AcpControlAuthority } from "../../async-control.js";
export type { AcpAgentRegistry } from "../../agent-registry.js";
import type {
  InitializeResponse,
  SetSessionConfigOptionResponse,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import type { SessionWatchEvent } from "../../session/journal.js";
import type {
  AcpClientOptions,
  AcpJsonRpcMessage,
  AcpMessageDirection,
  AcpElicitationHandler,
  AcpElicitationMode,
  AcpPermissionHandler,
  AcpProcessLifecycle,
  McpServer,
  NonInteractivePermissionPolicy,
  OutputErrorOrigin,
  PermissionMode,
  PermissionPolicy,
  SessionRecord,
} from "../../types.js";
import type { SessionAgentOptions } from "../engine/session-options.js";

export type { SessionAgentOptions, SystemPromptOption } from "../engine/session-options.js";

export type {
  AcpJsonRpcMessage,
  AcpMessageDirection,
  AcpElicitationHandler,
  AcpElicitationMode,
  AcpElicitationContext,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpPermissionDecision,
  AcpPermissionHandler,
  AcpPermissionRequest,
  AcpProcessExit,
  AcpProcessLaunch,
  AcpProcessLaunchScope,
  AcpProcessLifecycle,
  AcpProcessSpawnFailure,
  AcpProcessStarted,
  PermissionPolicy,
} from "../../types.js";

/**
 * A "steer" turn is admitted like "prompt": it waits behind any active turn on
 * the same session and does not change that turn. Shared runtimes reject
 * "steer". Use `AcpRuntime.steerTurn` to add input to the active turn instead.
 */
export type AcpRuntimePromptMode = "prompt" | "steer";

export type AcpRuntimeSessionMode = "persistent" | "oneshot";

export type AcpSessionUpdateTag =
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "usage_update"
  | "available_commands_update"
  | "current_mode_update"
  | "config_option_update"
  | "session_info_update"
  | "plan"
  | "compaction_update"
  | "compaction_summary_chunk"
  | (string & {});

export type AcpRuntimeControl =
  | "session/set_mode"
  | "session/set_model"
  | "session/set_config_option"
  | "session/status";

export type AcpRuntimeHandle = {
  sessionKey: string;
  backend: string;
  runtimeSessionName: string;
  cwd?: string;
  acpxRecordId?: string;
  backendSessionId?: string;
  agentSessionId?: string;
};

export type AcpRuntimeEnsureInput = {
  sessionKey: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  /**
   * Resume this exact ACP session. The in-process runtime keeps matching local
   * history and saved configuration, and later prompt/control reconnects refuse
   * replacement if this target cannot load. Same-record aliases cannot relax
   * this constraint. Adding the constraint requires an idle arrangement;
   * explicit lifecycle reset remains separate. Supply the
   * target again when attaching through another runtime instance.
   */
  resumeSessionId?: string;
  cwd?: string;
  /**
   * Per-session agent options applied when a fresh ACP session is created.
   * Threaded into `_meta.systemPrompt` (and `_meta.claudeCode.options.*`)
   * on the underlying `session/new` request, and persisted onto the new
   * record. Ignored when an existing persistent session is reused — system
   * prompts are fixed at `newSession` time, so changing them requires a
   * different sessionKey or prepareFreshSession on the prior record first.
   * Saved options, including `disallowedTools`, are reapplied from the
   * record whenever the reused session reconnects.
   */
  sessionOptions?: SessionAgentOptions;
};

export type AcpRuntimeTurnAttachment = {
  /**
   * Media type for binary prompt attachments. The runtime currently maps
   * image/* and audio/* attachments to ACP prompt content blocks.
   */
  mediaType: string;
  data: string;
  /** Omit this image when the live peer lacks image support. Other media stays required. */
  optional?: boolean;
};

/**
 * In-process turns check synchronous host authority before prompt dispatch.
 * A throwing assertActive rejects admission without aborting the signal.
 */
export type AcpRuntimeTurnInput = AcpControlAuthority & {
  handle: AcpRuntimeHandle;
  text: string;
  attachments?: AcpRuntimeTurnAttachment[];
  mode: AcpRuntimePromptMode;
  requestId: string;
  timeoutMs?: number;
  /**
   * Overrides the client's default callback for this prompt turn. Throwing or
   * returning undefined falls through to configured permission policy, not the
   * default callback.
   */
  onPermissionRequest?: AcpPermissionHandler;
  /** Handles ACP elicitation requests owned by this prompt turn. */
  onElicitation?: AcpElicitationHandler;
};

/**
 * Input added to the turn running on `handle`. The runtime sends it as a
 * concurrent `session/prompt` to agents that steer with the next prompt, or as
 * `_session/steering` to agents advertising `InitializeResponse._meta.steering.supported`.
 */
export type AcpRuntimeSteerInput = AcpControlAuthority & {
  handle: AcpRuntimeHandle;
  text: string;
  attachments?: AcpRuntimeTurnAttachment[];
  requestId: string;
};

/** Agent identity from ACP `initialize`, as last recorded for the session. */
export type AcpRuntimeAgentInfo = {
  name: string;
  version: string;
  title?: string;
};

/** Caller-owned snapshot; local mutations do not change runtime capabilities. */
export type AcpRuntimeCapabilities = {
  controls: AcpRuntimeControl[];
  configOptionKeys?: string[];
  /** True when `steerTurn` can add input to an active turn on this session. */
  steer?: boolean;
  agentInfo?: AcpRuntimeAgentInfo;
  /** `InitializeResponse._meta` as last recorded for the session. */
  initializeMeta?: Record<string, unknown>;
};

export type AcpRuntimeSessionModels = {
  currentModelId?: string;
  availableModelIds: string[];
  /** Native display names, when retained by the session snapshot. */
  availableModels?: Array<{ modelId: string; name: string }>;
};

/**
 * Cumulative session cost as reported by the agent. Mirrors ACP's
 * `Cost`, but both fields are optional here because not every adapter
 * populates them on every event.
 */
export type AcpRuntimeUsageCost = {
  amount?: number;
  currency?: string;
};

/**
 * Per-turn token breakdown. Sourced from final prompt response usage or
 * `UsageUpdate._meta.usage` on adapters that populate it. All fields optional —
 * consumers should treat missing fields as "unknown", not "zero".
 */
export type AcpRuntimeUsageBreakdown = {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
};

/**
 * Agent-advertised slash command. The runtime only surfaces enough to
 * drive a picker UI ("does the agent advertise /compact?"). The full
 * `AvailableCommandInput` schema from ACP is intentionally not plumbed
 * through.
 */
export type AcpRuntimeAvailableCommand = {
  name: string;
  description?: string;
  /** True/false when ACP advertised whether this command has an input schema. */
  hasInput?: boolean;
};

/**
 * One ACP session-compaction notification. It mirrors a single wire update;
 * consumers that track a compaction across updates key on `compactionId`.
 */
export type AcpRuntimeCompaction = {
  compactionId: string;
  /**
   * Status from `compaction_update`, verbatim (in_progress, completed, failed,
   * cancelled, or a future value). Absent on `compaction_summary_chunk`.
   */
  status?: string;
  /**
   * Summary text in this update. On `compaction_update` it replaces the
   * summary text; an empty string means the new summary has no text (cleared,
   * or only non-text blocks). On `compaction_summary_chunk` it is appended to
   * the summary.
   */
  summary?: string;
  /**
   * Error details from `compaction_update`, typically on failure. An empty
   * string means the agent cleared a previous error.
   */
  error?: string;
};

/**
 * An entry in an ACP plan snapshot. Each update replaces the previous list.
 * Priority is omitted unless the agent advertises a valid value.
 */
export type AcpRuntimePlanEntry = {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
};

/**
 * Session-level usage roll-up surfaced through `getStatus()`. The
 * reducer persists the breakdowns onto the session record; this type
 * exposes them on the runtime contract.
 */
export type AcpRuntimeSessionUsage = {
  cumulative?: AcpRuntimeUsageBreakdown;
  /** Cumulative session cost when the agent reported it. */
  cost?: AcpRuntimeUsageCost;
  /** Keyed by user-message id, matching the persisted reducer state. */
  perRequest?: Record<string, AcpRuntimeUsageBreakdown>;
};

export type AcpRuntimeStatus = {
  /** Most recent host request id admitted for a prompt on this session. */
  lastRequestId?: string;
  /**
   * Origin of the record's current agent session: `resume` when `ensureSession` first
   * attached it through `resumeSessionId`, `new` when acpx created it. Reusing a record
   * whose session already matches `resumeSessionId` keeps its origin, and a reconnect
   * that has to replace the session reports `new`; re-read it when `backendSessionId`
   * changes. `new` says acpx created the session, not that it has no history. Absent
   * (unknown) when the record has no stored origin, for example one written by an older
   * acpx.
   */
  sessionOrigin?: "new" | "resume";
  summary?: string;
  acpxRecordId?: string;
  backendSessionId?: string;
  agentSessionId?: string;
  models?: AcpRuntimeSessionModels;
  /** Token usage and cost from the persisted session record. */
  usage?: AcpRuntimeSessionUsage;
  /**
   * Commands the agent advertised via `available_commands_update`.
   * Sourced from the persisted record — older session files only
   * preserve `name`, so `description` and `hasInput` may be undefined
   * even when a more recent live event would have carried both.
   */
  availableCommands?: AcpRuntimeAvailableCommand[];
  details?: Record<string, unknown>;
};

export type AcpRuntimeDoctorReport = {
  ok: boolean;
  code?: string;
  message: string;
  installCommand?: string;
  details?: string[];
  /** Agent identity advertised during the diagnostic handshake. */
  agentInfo?: AcpRuntimeAgentInfo;
  /** Capabilities advertised during the diagnostic handshake, not verified support. */
  agentCapabilities?: InitializeResponse["agentCapabilities"];
};

/**
 * Fail-closed origin metadata on `text_delta` events.
 * Only these optional string fields are preserved from ACP wire `_meta`.
 */
export type AcpTextDeltaOriginMeta = {
  origin?: string;
  kind?: string;
  source?: string;
};

export type AcpRuntimeEvent =
  | {
      type: "text_delta";
      text: string;
      stream?: "output" | "thought";
      tag?: AcpSessionUpdateTag;
      /**
       * The exact `messageId` of the originating ACP session update. Absent when
       * the wire id is missing, not a string, empty, or whitespace-only.
       * Opaque producer-supplied routing hint only: ACPX does not authenticate
       * this value. Do not treat it as proof of authorship or as an
       * authorization boundary. Useful for correlating chunks from the same
       * producer message when the adapter includes an id.
       */
      messageId?: string;
      /**
       * Allowlisted origin fields from the ACP update `_meta`.
       * Only the documented string keys `origin`, `kind`, and `source` are
       * preserved. All other keys (including nested objects and secret-like
       * producer-controlled names) are dropped. Omitted when none remain.
       * These values are opaque producer-supplied routing hints, not
       * authenticated authorship or provenance. Consumers must not use them
       * as an authorization boundary.
       */
      meta?: AcpTextDeltaOriginMeta;
    }
  | {
      type: "status";
      text: string;
      tag?: AcpSessionUpdateTag;
      used?: number;
      size?: number;
      /** Populated on `usage_update` events when the agent reported a cost. */
      cost?: AcpRuntimeUsageCost;
      /**
       * Populated on `usage_update` events when the agent attached a
       * per-turn breakdown via `_meta.usage` (Claude Code does this; not
       * every adapter does).
       */
      breakdown?: AcpRuntimeUsageBreakdown;
      /**
       * Populated on `available_commands_update` events. The list is a
       * normalized view of the wire payload — names, descriptions, and
       * a `hasInput` flag derived from whether the agent advertised a
       * non-null `input` schema.
       */
      availableCommands?: AcpRuntimeAvailableCommand[];
      /**
       * Normalized entries on `plan` events; malformed entries are skipped.
       * Replace the displayed plan when present, including clearing it for [].
       */
      entries?: AcpRuntimePlanEntry[];
      /** Present on `compaction_update` and `compaction_summary_chunk` events. */
      compaction?: AcpRuntimeCompaction;
    }
  | {
      type: "tool_call";
      text: string;
      tag?: AcpSessionUpdateTag;
      toolCallId?: string;
      status?: string;
      /**
       * Omitted on `tool_call_update` events when the agent did not include a
       * new title, so hosts can preserve the title from the initial `tool_call`.
       */
      title?: string;
      kind?: ToolKind;
      locations?: ToolCallLocation[];
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: ToolCallContent[];
    }
  /**
   * Compatibility terminal event emitted by runTurn(...). startTurn(...).events
   * does not emit terminal events; use AcpRuntimeTurn.result instead.
   */
  | {
      type: "done";
      stopReason?: string;
      _meta?: Record<string, unknown> | null;
    }
  /**
   * Compatibility failure event emitted by runTurn(...). startTurn(...).events
   * does not emit terminal events; use AcpRuntimeTurn.result instead.
   */
  | {
      type: "error";
      message: string;
      code?: string;
      detailCode?: string;
      retryable?: boolean;
    };

export type AcpRuntimeTurnResultError = {
  message: string;
  code?: string;
  detailCode?: string;
  retryable?: boolean;
  /** The layer that classified the failure, as recorded by acpx error normalization. */
  origin?: OutputErrorOrigin;
  /**
   * Selected facts from an ACP-native error. Unlike streamed ACP messages, the
   * terminal result never forwards other `data` fields. Treat these strings
   * as untrusted, potentially sensitive agent output.
   */
  acp?: {
    code: number;
    message: string;
    /** Present when the agent supplied a nonblank string `message` or any string `details`. */
    data?: { message?: string; details?: string };
  };
};

export type AcpRuntimeTurnResult =
  | {
      status: "completed";
      stopReason?: string;
      _meta?: Record<string, unknown> | null;
    }
  | {
      status: "cancelled";
      stopReason?: string;
      _meta?: Record<string, unknown> | null;
    }
  | {
      status: "failed";
      error: AcpRuntimeTurnResultError;
    };

export interface AcpRuntimeTurn {
  readonly requestId: string;
  /** Resolves after the underlying writable transport accepts the prompt request. */
  readonly promptStarted: Promise<void>;
  readonly events: AsyncIterable<AcpRuntimeEvent>;
  /**
   * Canonical completion signal for the turn. Resolves only after final record
   * checkpoint/persistence and runtime client pooling or close cleanup attempts
   * have settled.
   */
  readonly result: Promise<AcpRuntimeTurnResult>;
  cancel(input?: { reason?: string }): Promise<void>;
  closeStream(input?: { reason?: string }): Promise<void>;
}

export interface AcpRuntime {
  /** Passively replays and follows recorded turns when the backend supports a shared journal. */
  watchSession?(input: {
    handle: AcpRuntimeHandle;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<SessionWatchEvent>;
  /** Stops owned connections and joins admitted work; stored sessions remain resumable. */
  shutdown?(): Promise<void>;
  /** Finds a persistent session handle without starting or reconnecting an agent. */
  findSession?(input: { sessionKey: string; agent: string }): Promise<AcpRuntimeHandle | undefined>;
  ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle>;
  startTurn(input: AcpRuntimeTurnInput): AcpRuntimeTurn;
  /**
   * Adds input to the turn active on the handle without cancelling it. Resolves
   * once the agent accepted the input; its output streams through the active
   * turn, whose result settles after every steered prompt. Rejects with
   * `ACP_TURN_NOT_ACTIVE` when no turn is running and with
   * `ACP_STEERING_UNSUPPORTED`, before anything is sent, when the agent cannot steer.
   */
  steerTurn?(input: AcpRuntimeSteerInput): Promise<void>;
  /**
   * Compatibility adapter for consumers that expect terminal status in the
   * event stream. Prefer startTurn(...), which separates live events from the
   * terminal result.
   */
  runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent>;
  getCapabilities?(input: {
    handle?: AcpRuntimeHandle;
  }): Promise<AcpRuntimeCapabilities> | AcpRuntimeCapabilities;
  getStatus?(input: { handle: AcpRuntimeHandle; signal?: AbortSignal }): Promise<AcpRuntimeStatus>;
  /** Authority gates dispatch; an issued control still settles its response and saved state. */
  setMode?(input: AcpControlAuthority & { handle: AcpRuntimeHandle; mode: string }): Promise<void>;
  setModel?(
    input: AcpControlAuthority & { handle: AcpRuntimeHandle; model: string },
  ): Promise<void>;
  setConfigOption?(
    input: AcpControlAuthority & {
      handle: AcpRuntimeHandle;
      key: string;
      value: string;
    },
  ): Promise<SetSessionConfigOptionResponse | void>;
  doctor?(): Promise<AcpRuntimeDoctorReport>;
  cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void>;
  /** Locally closes the session and persists fresh creation on the next ensure without resumeSessionId. */
  prepareFreshSession?(input: { handle: AcpRuntimeHandle }): Promise<void>;
  /**
   * Prepares a fresh session only when the supplied native ID is current and work has finished.
   * Rejects without cancelling queued or active turns.
   */
  prepareFreshSessionIfIdle?(input: {
    handle: AcpRuntimeHandle;
    expectedBackendSessionId: string;
  }): Promise<void>;
  close(input: {
    handle: AcpRuntimeHandle;
    reason: string;
    discardPersistentState?: boolean;
  }): Promise<void>;
}

export type AcpSessionRecord = SessionRecord;

export interface AcpSessionStore {
  load(sessionId: string): Promise<AcpSessionRecord | undefined>;
  save(record: AcpSessionRecord): Promise<void>;
}

export type AcpRuntimeSessionContext = {
  sessionKey: string;
  cwd: string;
  agentCommand: string;
  agentArgv?: string[];
};

export type AcpRuntimeSessionPermissions = Partial<
  Pick<
    AcpRuntimeOptions,
    "permissionMode" | "nonInteractivePermissions" | "permissionPolicy" | "onPermissionRequest"
  >
>;

export type AcpRuntimeOptions = {
  /** Local runtime only. Defaults preserve late update draining and title discovery. */
  turnCompletion?: {
    /**
     * Use "ordered" only when all turn updates precede the successful reply.
     * Agents supporting steering always keep the default wait.
     */
    sessionUpdates?: (session: {
      /** Host identity, independent of the identifiers reported by the peer. */
      sessionKey: string;
      acpxRecordId: string;
      sessionId: string;
      agentName: string | undefined;
    }) => "allow-late" | "ordered";
    /** Set false when the host owns conversation titles. Does not suppress agent title updates. */
    lookupFirstTurnTitle?: boolean;
  };
  cwd: string;
  /** Trusted child-only environment, snapshotted at construction and never persisted. */
  agentProcessEnv?: Record<string, string>;
  /**
   * Opt-in allowlist for agent children, command probes and ACP terminals: when set, they
   * inherit only process essentials, these parent names and `ACPX_AUTH_*` grants.
   * Snapshotted at construction. Explicit grants and overlays still apply.
   */
  agentProcessEnvAllow?: readonly string[];
  /**
   * Parent environment names withheld from agent children, command probes and ACP
   * terminals, applied after `agentProcessEnvAllow` and snapshotted at construction.
   * Explicit grants and overlays still apply.
   */
  agentProcessEnvBlock?: readonly string[];
  sessionStore: AcpSessionStore;
  agentRegistry: AcpAgentRegistry;
  /**
   * Servers for new and reconnected session clients. A resolver runs at connection
   * creation with the session's stored identity; its result is never persisted.
   * Retained connections keep their original servers. Initialization-only health
   * probes do not call the resolver.
   */
  mcpServers?: McpServer[] | ((session: AcpRuntimeSessionContext) => McpServer[]);
  /**
   * Client permissions for new and reconnected sessions, resolved from stored
   * identity. Unspecified fields inherit runtime defaults. Retained clients keep
   * their original policy; health probes do not call this resolver. Neither the
   * policy nor its callback is persisted.
   */
  sessionPermissions?: (
    session: AcpRuntimeSessionContext,
  ) => AcpRuntimeSessionPermissions | undefined;
  permissionMode: PermissionMode;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: PermissionPolicy;
  timeoutMs?: number;
  probeAgent?: string;
  verbose?: boolean;
  /** ACP elicitation modes the embedding host can render for prompt turns. */
  elicitationModes?: readonly AcpElicitationMode[];
  /**
   * Best-effort wire observation for owned session clients, including setup and
   * reconnects. Inventory responses, elicitation payloads and suppressed replay updates are omitted.
   * Outbound observations precede transport writes; they are not delivery receipts.
   * Callback failures are ignored. Treat observed messages as read-only.
   */
  onAcpMessage?: (direction: AcpMessageDirection, message: AcpJsonRpcMessage) => void;
  /** Optional lifecycle observer for ACP agent processes owned by this runtime. */
  processLifecycle?: AcpProcessLifecycle;
  /**
   * Trusted in-process launcher. Return before emitting spawn or error and bound any
   * preparation: even on cancellation, acpx awaits that event to retire a late child.
   * The PID and requested pipes must be available at spawn. Apply the spawn options as given
   * (including `detached` and `stdio`) and report the host-visible PID of the launched process.
   */
  launchProcess?: AcpClientOptions["launchProcess"];
  onPermissionRequest?: AcpPermissionHandler;
  /**
   * ACP filesystem callback capability for new and reconnected session clients.
   * Omitted defaults to enabled, matching `AcpClientOptions`. Retained clients
   * keep their original capability. Health probes disable filesystem callbacks
   * and ignore this option. Disabling is a protocol callback policy, not an OS
   * sandbox for the agent's own filesystem access. The setting is not persisted.
   */
  fs?: boolean;
  /**
   * ACP terminal callback capability for new and reconnected session clients.
   * Omitted defaults to enabled, matching `AcpClientOptions`. Retained clients
   * keep their original capability. Health probes disable terminal callbacks
   * and ignore this option. Disabling is a protocol callback policy, not an OS
   * sandbox for the agent's own process access. The setting is not persisted.
   */
  terminal?: boolean;
};

export type AcpFileSessionStoreOptions = {
  stateDir: string;
};

export type AcpFileSessionStorePruneOptions = {
  before?: Date;
  olderThanMs?: number;
  dryRun?: boolean;
};

export type AcpFileSessionStorePruneResult = {
  pruned: AcpSessionRecord[];
  bytesFreed: number;
  dryRun: boolean;
};

export interface AcpFileSessionStore extends AcpSessionStore {
  prune(options?: AcpFileSessionStorePruneOptions): Promise<AcpFileSessionStorePruneResult>;
}
