import { normalizeAgentCommandInput, resolveAgentSessionCwd } from "../../acp/client-process.js";
import { AcpClient } from "../../acp/client.js";
import { DEFAULT_AGENT_NAME } from "../../agent-registry.js";
import { TimeoutError, withTimeout } from "../../async-control.js";
import type {
  AcpRuntimeDoctorReport,
  AcpRuntimeOptions,
  AcpRuntimeSessionModels,
} from "./contract.js";
import { AcpRuntimeError } from "./errors.js";

export type RuntimeHealthReport = Pick<
  AcpRuntimeDoctorReport,
  "agentInfo" | "agentCapabilities"
> & {
  ok: boolean;
  message: string;
  details?: string[];
};

export type ProbeRuntimeDeps = {
  clientFactory?: (options: ConstructorParameters<typeof AcpClient>[0]) => AcpClient;
};

export type InspectAgentModelsOptions = Pick<AcpRuntimeOptions, "launchProcess"> & {
  agentCommand: string[];
  cwd: string;
  signal?: AbortSignal;
  /** Positive startup/session discovery deadline; defaults to 120 seconds. Cleanup is awaited. */
  timeoutMs?: number;
  /** Trusted child-only environment overlay; never persisted. */
  agentProcessEnv?: Record<string, string>;
  /** Opt-in allowlist of parent environment names the inspected agent inherits. */
  agentProcessEnvAllow?: readonly string[];
  /** Parent environment names the inspected agent does not inherit. */
  agentProcessEnvBlock?: readonly string[];
};

export type ListAgentSessionsOptions = InspectAgentModelsOptions & {
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
};

export type ForkAgentSessionOptions = InspectAgentModelsOptions & {
  /** Native ACP session to fork. */
  sessionId: string;
};

export type AcpAgentSessionInfo = {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  additionalDirectories?: string[];
};

export type AcpAgentSessionPage = {
  sessions: AcpAgentSessionInfo[];
  nextCursor?: string;
};

/**
 * Inspect session model metadata without a runtime store or prompt. The agent
 * may create native session history; only its owned transport is closed.
 */
export async function inspectAgentModels(
  options: InspectAgentModelsOptions,
): Promise<AcpRuntimeSessionModels | undefined> {
  return await withInspectionClient(options, async (client) => {
    const { models } = await client.createSession();
    return models
      ? {
          currentModelId: models.currentModelId,
          availableModelIds: models.availableModels.map((model) => model.modelId),
          availableModels: models.availableModels,
        }
      : undefined;
  });
}

/**
 * List one page of the agent's own native sessions for `cwd` with `session/list`,
 * without a runtime store. Rejects with `ACP_BACKEND_UNSUPPORTED_CONTROL` before
 * any request when the agent does not advertise `sessionCapabilities.list`.
 */
export async function listAgentSessions(
  options: ListAgentSessionsOptions,
): Promise<AcpAgentSessionPage> {
  return await withInspectionClient(options, async (client) => {
    assertSessionControl(client.supportsListSessions(), "session/list");
    const { agentCommand } = normalizeAgentCommandInput(options.agentCommand);
    const response = await client.listSessions({
      cwd: await resolveAgentSessionCwd(options.cwd, agentCommand),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    });
    return {
      sessions: response.sessions.map((session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        ...(session.title ? { title: session.title } : {}),
        ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
        ...(session.additionalDirectories?.length
          ? { additionalDirectories: session.additionalDirectories }
          : {}),
      })),
      ...(response.nextCursor ? { nextCursor: response.nextCursor } : {}),
    };
  });
}

/**
 * Fork a native session with `session/fork` and return the new session id. Attach
 * the fork with `ensureSession({ resumeSessionId })`. Rejects with
 * `ACP_BACKEND_UNSUPPORTED_CONTROL` before any request when the agent does not
 * advertise `sessionCapabilities.fork`.
 */
export async function forkAgentSession(
  options: ForkAgentSessionOptions,
): Promise<{ sessionId: string }> {
  return await withInspectionClient(options, async (client) => {
    assertSessionControl(client.supportsForkSession(), "session/fork");
    const { sessionId } = await client.forkSession(options.sessionId);
    return { sessionId };
  });
}

function assertSessionControl(supported: boolean, method: string): void {
  if (!supported) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_UNSUPPORTED_CONTROL",
      `Agent does not advertise ${method}.`,
    );
  }
}

async function withInspectionClient<T>(
  options: InspectAgentModelsOptions,
  run: (client: AcpClient) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Agent inspection timeoutMs must be positive and at most 2147483647");
  }
  const deadline = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  const assertActive = () => signal.throwIfAborted();
  const client = new AcpClient({
    ...normalizeAgentCommandInput(options.agentCommand),
    launchProcess: options.launchProcess,
    cwd: options.cwd,
    agentProcessEnv: options.agentProcessEnv,
    agentProcessEnvAllow: options.agentProcessEnvAllow,
    agentProcessEnvBlock: options.agentProcessEnvBlock,
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    fs: false,
    terminal: false,
    processLifecycle: {
      onBeforeSpawn: assertActive,
      onSpawned: assertActive,
    },
  });
  const timer = setTimeout(() => deadline.abort(new TimeoutError(timeoutMs)), timeoutMs);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const inspection = (async () => {
    assertActive();
    await client.start();
    assertActive();
    const result = await run(client);
    assertActive();
    return result;
  })();
  try {
    return await Promise.race([inspection, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    // Interrupt outstanding ACP requests, then settle startup as well: close()
    // alone can run before an asynchronous launch has acquired its child.
    try {
      if (signal.aborted) {
        await client.close();
      }
    } finally {
      await inspection.catch(() => {});
      await client.close();
    }
  }
}

function isPrimitiveDetail(value: unknown): boolean {
  return (
    value == null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol"
  );
}

function formatFunctionDetail(value: Function): string {
  return value.name ? `[Function ${value.name}]` : "[Function]";
}

function serializeRuntimeDetail(value: unknown): string {
  const seen = new WeakSet<object>();
  const serialized = JSON.stringify(value, (_key: string, nested: unknown): unknown => {
    if (nested instanceof Error) {
      return nested.message || nested.name;
    }
    if (nested && typeof nested === "object") {
      if (seen.has(nested)) {
        return "[Circular]";
      }
      seen.add(nested);
    }
    return nested;
  });
  return serialized ?? "undefined";
}

export function formatRuntimeDetail(value: unknown): string {
  if (value instanceof Error) {
    return value.message || value.name;
  }
  if (typeof value === "string") {
    return value;
  }
  if (isPrimitiveDetail(value)) {
    return String(value);
  }
  if (typeof value === "function") {
    return formatFunctionDetail(value);
  }

  try {
    return serializeRuntimeDetail(value);
  } catch {
    return "unserializable object";
  }
}

export function normalizeRuntimeDetails(
  details: readonly unknown[] | undefined,
): string[] | undefined {
  return details?.map((detail) => formatRuntimeDetail(detail));
}

export async function probeRuntime(
  options: AcpRuntimeOptions,
  deps: ProbeRuntimeDeps = {},
): Promise<RuntimeHealthReport> {
  const agentName = options.probeAgent?.trim() || DEFAULT_AGENT_NAME;
  const agentCommand = normalizeAgentCommandInput(options.agentRegistry.resolve(agentName));
  const client = createProbeClient(options, agentName, agentCommand, deps);

  try {
    // Session setup applies the same deadline; a peer that never answers `initialize`
    // must not leave the probe pending. The `finally` below stops the agent.
    await withTimeout(client.start(), options.timeoutMs);
    return {
      ok: true,
      message: "embedded ACP runtime ready",
      ...handshakeSnapshot(client),
      details: [
        `agent=${agentName}`,
        `command=${agentCommand.agentCommand}`,
        `cwd=${options.cwd}`,
        ...(client.initializeResult?.protocolVersion
          ? [`protocolVersion=${client.initializeResult.protocolVersion}`]
          : []),
      ],
    };
  } catch (error) {
    return {
      ok: false,
      message: "embedded ACP runtime probe failed",
      details: [
        `agent=${agentName}`,
        `command=${agentCommand.agentCommand}`,
        `cwd=${options.cwd}`,
        formatRuntimeDetail(error),
      ],
    };
  } finally {
    await client.close().catch(() => {});
  }
}

function handshakeSnapshot(
  client: AcpClient,
): Pick<AcpRuntimeDoctorReport, "agentInfo" | "agentCapabilities"> {
  const result = client.initializeResult;
  const info = result?.agentInfo;
  return {
    ...(info
      ? {
          agentInfo: {
            name: info.name,
            version: info.version,
            ...(info.title == null ? {} : { title: info.title }),
          },
        }
      : {}),
    ...(result?.agentCapabilities
      ? { agentCapabilities: structuredClone(result.agentCapabilities) }
      : {}),
  };
}

function createProbeClient(
  options: AcpRuntimeOptions,
  agentName: string,
  agentCommand: ReturnType<typeof normalizeAgentCommandInput>,
  deps: ProbeRuntimeDeps,
): AcpClient {
  const clientOptions = {
    ...agentCommand,
    launchProcess: options.launchProcess,
    cwd: options.cwd,
    agentProcessEnv: options.agentProcessEnv,
    agentProcessEnvAllow: options.agentProcessEnvAllow,
    agentProcessEnvBlock: options.agentProcessEnvBlock,
    mcpServers: typeof options.mcpServers === "function" ? [] : [...(options.mcpServers ?? [])],
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    permissionPolicy: options.permissionPolicy,
    fs: false,
    terminal: false,
    processLifecycle: options.processLifecycle,
    processLaunchScope: { kind: "runtime-probe" as const, agent: agentName },
    verbose: options.verbose,
  };
  return deps.clientFactory?.(clientOptions) ?? new AcpClient(clientOptions);
}
