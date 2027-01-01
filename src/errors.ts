import fs from "node:fs";
import path from "node:path";
import { readWindowsEnvValue, resolveInstalledExecutable } from "./spawn-command-options.js";
import type { OutputErrorAcpPayload, OutputErrorCode, OutputErrorOrigin } from "./types.js";

type AcpxErrorOptions = ErrorOptions & {
  outputCode?: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
  outputAlreadyEmitted?: boolean;
};

export class AcpxOperationalError extends Error {
  readonly outputCode?: OutputErrorCode;
  readonly detailCode?: string;
  readonly origin?: OutputErrorOrigin;
  readonly retryable?: boolean;
  readonly acp?: OutputErrorAcpPayload;
  readonly outputAlreadyEmitted?: boolean;

  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.outputCode = options?.outputCode;
    this.detailCode = options?.detailCode;
    this.origin = options?.origin;
    this.retryable = options?.retryable;
    this.acp = options?.acp;
    this.outputAlreadyEmitted = options?.outputAlreadyEmitted;
  }
}

export class SessionNotFoundError extends AcpxOperationalError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.sessionId = sessionId;
  }
}

export class SessionResolutionError extends AcpxOperationalError {}

export type SpawnPathContext = {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/** Best-effort description of which launch path was missing when spawn failed with ENOENT. */
export function spawnEnoentHint(context: SpawnPathContext): string {
  try {
    if (!fs.statSync(context.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return `Working directory is unavailable: ${context.cwd}. `;
    }
    if (resolveInstalledExecutable(context.command, context)) {
      return "";
    }
    if (path.parse(context.command).dir.length > 0) {
      return `Executable path could not be resolved: ${path.resolve(context.cwd, context.command)}. `;
    }
    const childPath =
      process.platform === "win32" ? readWindowsEnvValue(context.env, "PATH") : context.env.PATH;
    return childPath === undefined
      ? ""
      : `No runnable executable named ${JSON.stringify(context.command)} was found on the child PATH. `;
  } catch {
    // Filesystem observations are best effort and must not replace the spawn error.
    return "";
  }
}

/**
 * Prefixes a spawn ENOENT or ENOTDIR with the launch path that was missing.
 * Other errors pass through unchanged.
 */
export function describeSpawnEnoent(
  error: unknown,
  prefix: string,
  context: SpawnPathContext,
): unknown {
  const spawnError = error as NodeJS.ErrnoException;
  if (
    !(error instanceof Error) ||
    (spawnError.code !== "ENOENT" && spawnError.code !== "ENOTDIR") ||
    !spawnError.syscall?.startsWith("spawn")
  ) {
    return error;
  }
  // Node records the executable it actually launched, including an explicit or default shell.
  const hint = spawnEnoentHint({ ...context, command: spawnError.path ?? context.command });
  const described = new Error(`${prefix}${hint}${error.message}`, { cause: error });
  // Keep the errno fields so callers that branch on `code` see the same failure.
  return Object.assign(described, {
    code: spawnError.code,
    errno: spawnError.errno,
    syscall: spawnError.syscall,
    path: spawnError.path,
  });
}

// Node's EISDIR read error omits the path. Map the failed read so inputs such as pipes still work.
export function fileReadError(error: unknown, label: string, filePath: string): unknown {
  if (error instanceof Error && "code" in error && error.code === "EISDIR") {
    error.message = `${label} is not a file: ${filePath}`;
  }
  return error;
}

export class AgentSpawnError extends AcpxOperationalError {
  readonly agentCommand: string;

  constructor(agentCommand: string, cause?: unknown, context?: SpawnPathContext) {
    const spawnCode = cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined;
    const spawnEnoent = spawnCode === "ENOENT";
    // A regular file passed as the working directory makes spawn fail with ENOTDIR instead.
    const missingLaunchPath = spawnEnoent || spawnCode === "ENOTDIR";
    const hint = missingLaunchPath && context ? spawnEnoentHint(context) : "";
    const message = missingLaunchPath
      ? `Failed to spawn agent command: ${agentCommand}. ${hint}The agent process could not start because a required executable, interpreter, working directory, or other launch path was not found. Check the command, effective PATH, and working directory, or verify the custom agent's configured argv.`
      : `Failed to spawn agent command: ${agentCommand}`;
    super(message, {
      cause: cause instanceof Error ? cause : undefined,
      ...(spawnEnoent
        ? {
            detailCode: "AGENT_SPAWN_ENOENT",
          }
        : {}),
    });
    this.agentCommand = agentCommand;
  }
}

export class AgentStartupError extends AcpxOperationalError {
  readonly agentCommand: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrSummary?: string;

  constructor(params: {
    agentCommand: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderrSummary?: string;
    cause?: unknown;
  }) {
    const exitSummary = `exit=${params.exitCode ?? "null"}, signal=${params.signal ?? "null"}`;
    const stderrSuffix =
      typeof params.stderrSummary === "string" && params.stderrSummary.trim().length > 0
        ? `: ${params.stderrSummary.trim()}`
        : "";
    super(`ACP agent exited before initialize completed (${exitSummary})${stderrSuffix}`, {
      cause: params.cause instanceof Error ? params.cause : undefined,
      outputCode: "RUNTIME",
      detailCode: "AGENT_STARTUP_FAILED",
      origin: "acp",
    });
    this.agentCommand = params.agentCommand;
    this.exitCode = params.exitCode;
    this.signal = params.signal;
    this.stderrSummary = params.stderrSummary?.trim() || undefined;
  }
}

export class AgentDisconnectedError extends AcpxOperationalError {
  readonly reason: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;

  constructor(
    reason: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    options?: AcpxErrorOptions,
  ) {
    super(
      `ACP agent disconnected during request (${reason}, exit=${exitCode ?? "null"}, signal=${signal ?? "null"})`,
      {
        outputCode: "RUNTIME",
        detailCode: "AGENT_DISCONNECTED",
        origin: "acp",
        ...options,
      },
    );
    this.reason = reason;
    this.exitCode = exitCode;
    this.signal = signal;
  }
}

export class UnsupportedPromptContentError extends AcpxOperationalError {
  constructor(message: string) {
    super(message, {
      outputCode: "USAGE",
      detailCode: "UNSUPPORTED_PROMPT_CONTENT",
      origin: "acp",
    });
  }
}

export class SessionResumeRequiredError extends AcpxOperationalError {
  readonly missingCreatedSession: boolean;

  constructor(message: string, options?: AcpxErrorOptions & { missingCreatedSession?: boolean }) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_RESUME_REQUIRED",
      origin: "acp",
      retryable: true,
      ...options,
    });
    this.missingCreatedSession = options?.missingCreatedSession === true;
  }
}

export class GeminiAcpStartupTimeoutError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "TIMEOUT",
      detailCode: "GEMINI_ACP_STARTUP_TIMEOUT",
      origin: "acp",
      ...options,
    });
  }
}

const PREFERENCE_REPLAY_DETAIL_CODES = [
  "SESSION_MODE_REPLAY_FAILED",
  "SESSION_MODEL_REPLAY_FAILED",
  "SESSION_CONFIG_OPTION_REPLAY_FAILED",
] as const;

export type PreferenceReplayDetailCode = (typeof PREFERENCE_REPLAY_DETAIL_CODES)[number];

export function isPreferenceReplayDetailCode(
  detailCode: unknown,
): detailCode is PreferenceReplayDetailCode {
  return PREFERENCE_REPLAY_DETAIL_CODES.some((code) => code === detailCode);
}

export class SessionModeReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_MODE_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class SessionModelReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_MODEL_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class SessionConfigOptionReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_CONFIG_OPTION_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class ClaudeAcpSessionCreateTimeoutError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "TIMEOUT",
      detailCode: "CLAUDE_ACP_SESSION_CREATE_TIMEOUT",
      origin: "acp",
      ...options,
    });
  }
}

export class CopilotAcpUnsupportedError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "COPILOT_ACP_UNSUPPORTED",
      origin: "acp",
      ...options,
    });
  }
}

export class AuthPolicyError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "AUTH_REQUIRED",
      origin: "acp",
      ...options,
    });
  }
}

export class QueueConnectionError extends AcpxOperationalError {}

export class QueueProtocolError extends AcpxOperationalError {}

export class PermissionDeniedError extends AcpxOperationalError {}

export class PermissionPromptUnavailableError extends AcpxOperationalError {
  constructor(message = "Permission prompt unavailable in non-interactive mode") {
    super(message);
  }
}
