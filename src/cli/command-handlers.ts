import path from "node:path";
import { Command, InvalidArgumentError } from "commander";
import { isLegacyZedCodexAcpInvocation } from "../acp/codex-compat.js";
import { isRequestedModelUnsupportedError } from "../acp/model-support.js";
import { AcpxOperationalError, AgentSpawnError } from "../errors.js";
import type { SessionListResult } from "../session/execution/contracts.js";
import { exportSession } from "../session/export.js";
import { importSession } from "../session/import.js";
import { advertisedModelState } from "../session/model-state.js";
import {
  findGitRepositoryRoot,
  findSession,
  findSessionByDirectoryWalk,
} from "../session/persistence.js";
import { EXIT_CODES } from "../types.js";
import type {
  OutputFormat,
  OutputFormatter,
  OutputPolicy,
  SessionAgentContent,
  SessionRecord,
  SessionUserContent,
  PermissionPolicy,
} from "../types.js";
import type { ResolvedAcpxConfig } from "./config.js";
import {
  parseHistoryLimit,
  resolveAgentInvocation,
  resolveGlobalFlags,
  resolveOutputPolicy,
  resolvePermissionMode,
  resolvePromptFlags,
  resolveSessionAgentInvocation,
  resolveSessionNameFromFlags,
  resolveSessionsListFlags,
  type ExecFlags,
  type GlobalFlags,
  type SessionsExportFlags,
  type PromptFlags,
  type SessionsImportFlags,
  type SessionsHistoryFlags,
  type SessionsListFlags,
  type SessionsNewFlags,
  type SessionsPruneFlags,
  type StatusFlags,
} from "./flags.js";
import {
  sessionOptionsFromGlobalFlags,
  sessionConnectionOptions,
  resolvePermissionPolicyFromFlags,
} from "./invocation-options.js";
import { emitJsonResult } from "./output/json-output.js";
import { readPromptInput } from "./prompt-input.js";
import { withPromptInterrupts, type ForegroundSubmission } from "./prompt-interruption.js";

class NoSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoSessionError";
  }
}

type SessionModule = typeof import("../session/session.js");
type OutputModule = typeof import("./output/output.js");
type OutputRenderModule = typeof import("./output/render.js");

let sessionModulePromise: Promise<SessionModule> | undefined;
let outputModulePromise: Promise<OutputModule> | undefined;
let outputRenderModulePromise: Promise<OutputRenderModule> | undefined;

function loadSessionModule(): Promise<SessionModule> {
  sessionModulePromise ??= import("../session/session.js");
  return sessionModulePromise;
}

function loadOutputModule(): Promise<OutputModule> {
  outputModulePromise ??= import("./output/output.js");
  return outputModulePromise;
}

function loadOutputRenderModule(): Promise<OutputRenderModule> {
  outputRenderModulePromise ??= import("./output/render.js");
  return outputRenderModulePromise;
}

function applyPermissionExitCode(
  result: {
    permissionStats: {
      requested: number;
      approved: number;
      denied: number;
      cancelled: number;
    };
  },
  quietOutput?: OutputFormatter,
): void {
  const stats = result.permissionStats;
  const deniedOrCancelled = stats.denied + stats.cancelled;

  if (stats.requested > 0 && stats.approved === 0 && deniedOrCancelled > 0) {
    process.exitCode = EXIT_CODES.PERMISSION_DENIED;
    quietOutput?.onError({
      code: "PERMISSION_DENIED",
      origin: "runtime",
      message: "Permission request denied or cancelled",
    });
    quietOutput?.flush();
  }
}

function resolveCompatibleConfigId(agent: { agentCommand: string }, configId: string): string {
  if (isLegacyZedCodexAcpInvocation(agent.agentCommand) && configId === "thought_level") {
    return "reasoning_effort";
  }
  return configId;
}

function resolveRequestedOutputPolicy(globalFlags: {
  format: OutputFormat;
  jsonStrict?: boolean;
  suppressReads?: boolean;
}): OutputPolicy {
  return {
    ...resolveOutputPolicy(globalFlags.format, globalFlags.jsonStrict === true),
    suppressReads: globalFlags.suppressReads === true,
  };
}

type ResolvedAgentInvocation = ReturnType<typeof resolveAgentInvocation>;

function buildSessionStartOptions(params: {
  agent: ResolvedAgentInvocation;
  flags: SessionsNewFlags;
  globalFlags: GlobalFlags;
  config: ResolvedAcpxConfig;
  permissionMode: ReturnType<typeof resolvePermissionMode>;
  permissionPolicy?: PermissionPolicy;
}): Parameters<SessionModule["createSession"]>[0] {
  return {
    ...sessionConnectionOptions(params.globalFlags, params.config, params.agent),
    agentCommand: params.agent.agentCommand,
    agentArgv: params.agent.agentArgv,
    cwd: params.agent.cwd,
    name: params.flags.name,
    resumeSessionId: params.flags.resumeSession,
    permissionMode: params.permissionMode,
    permissionPolicy: params.permissionPolicy,
    sessionOptions: sessionOptionsFromGlobalFlags(params.globalFlags),
    onModelWarning: params.globalFlags.jsonStrict
      ? undefined
      : (message) => process.stderr.write(`[acpx] warning: ${message}\n`),
  };
}

function resolveSessionListFilterCwd(
  flags: Pick<SessionsListFlags, "filterCwd">,
  agentCwd: string,
): string | undefined {
  return flags.filterCwd ? path.resolve(agentCwd, flags.filterCwd) : undefined;
}

async function printLocalSessionsList(
  agentCommand: string,
  filterCwd: string | undefined,
  format: OutputFormat,
): Promise<void> {
  const [{ listSessionsForAgent }, { printSessionsByFormat }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);
  const sessions = await listSessionsForAgent(agentCommand);
  const filtered = filterCwd ? sessions.filter((session) => session.cwd === filterCwd) : sessions;
  printSessionsByFormat(filtered, format);
}

// Under --agent, agentName is only the default agent the resolver fell back to.
// The raw override command can carry credentials, so it is not echoed to stderr.
function agentLabel(agent: ResolvedAgentInvocation, globalFlags: GlobalFlags): string {
  return globalFlags.agent ? "custom command (--agent)" : agent.agentName;
}

function missingScopedSessionMessage(
  agent: ResolvedAgentInvocation,
  sessionName: string | undefined,
): string {
  return sessionName
    ? `No named session "${sessionName}" for cwd ${agent.cwd} and agent ${agent.agentName}`
    : `No cwd session for ${agent.cwd} and agent ${agent.agentName}`;
}

async function findScopedSessionOrThrow(
  agent: ResolvedAgentInvocation,
  sessionName: string | undefined,
): Promise<SessionRecord> {
  const record = await findSession({
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: sessionName,
    includeClosed: true,
    readOnly: true,
  });

  if (!record) {
    throw new Error(missingScopedSessionMessage(agent, sessionName));
  }

  return record;
}

// Single quotes preserve shell metacharacters; Windows hints explicitly target PowerShell.
function quoteShellArg(value: string): string {
  if (process.platform === "win32") {
    return `'${value.replace(/['\u2018\u2019\u201a\u201b]/gu, "$&$&")}'`;
  }
  return /^[\w./:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

// A session created by `acpx <name>` belongs to that agent's command, so with an
// `--agent` override the hint must repeat the override to create a matching session.
function createSessionCommand(
  agentName: string | undefined,
  agentOverride: string | undefined,
  cwd: string,
  sessionName: string | undefined,
): string {
  const agentArgs =
    agentOverride === undefined
      ? agentName
        ? quoteShellArg(agentName)
        : undefined
      : `--agent ${quoteShellArg(agentOverride)}`;
  return [
    "acpx",
    `--cwd ${quoteShellArg(cwd)}`,
    agentArgs,
    "sessions new",
    sessionName ? `--name ${quoteShellArg(sessionName)}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

async function findRoutedSessionOrThrow(
  agentCommand: string,
  agentName: string | undefined,
  agentOverride: string | undefined,
  cwd: string,
  sessionName: string | undefined,
): Promise<SessionRecord> {
  const gitRoot = findGitRepositoryRoot(cwd);
  const walkBoundary = gitRoot ?? cwd;

  const record = await findSessionByDirectoryWalk({
    agentCommand,
    cwd,
    name: sessionName,
    boundary: walkBoundary,
    readOnly: true,
  });

  if (record) {
    return record;
  }

  const createCmd = createSessionCommand(agentName, agentOverride, cwd, sessionName);
  throw new NoSessionError(
    `⚠ No acpx session found (searched up to ${walkBoundary}).\nCreate one${process.platform === "win32" ? " (PowerShell 7.3+)" : ""}: ${createCmd}`,
  );
}

export async function handlePrompt(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: PromptFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const promptFlags = resolvePromptFlags(flags, command);
  const globalFlags = resolveGlobalFlags(command, config);
  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const prompt = await readPromptInput(promptFlags.file, promptParts.join(" "), globalFlags.cwd);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const [
    { createOutputFormatter },
    { printPromptSessionBanner, printQueuedPromptByFormat },
    { sendSession },
  ] = await Promise.all([loadOutputModule(), loadOutputRenderModule(), loadSessionModule()]);
  const record = await findRoutedSessionOrThrow(
    agent.agentCommand,
    explicitAgentName,
    globalFlags.agent,
    agent.cwd,
    resolveSessionNameFromFlags(flags, command),
  );
  if (promptFlags.expectRecord !== undefined && record.acpxRecordId !== promptFlags.expectRecord) {
    throw new AcpxOperationalError(
      "The selected session has a different acpxRecordId. Select the session again before prompting.",
      {
        outputCode: "NO_SESSION",
        detailCode: "SESSION_RECORD_MISMATCH",
        origin: "cli",
        retryable: false,
      },
    );
  }
  const outputFormatter = createOutputFormatter(outputPolicy.format, {
    jsonContext: {
      sessionId: record.acpxRecordId,
    },
    suppressReads: outputPolicy.suppressReads,
  });

  await printPromptSessionBanner(record, agent.cwd, outputPolicy.format, outputPolicy.jsonStrict);
  const send = (submission: ForegroundSubmission | undefined) =>
    sendSession({
      ...sessionConnectionOptions(globalFlags, config, agent),
      sessionId: record.acpxRecordId,
      prompt,
      mcpConfigPath: config.mcpConfigPath,
      mcpConfigFingerprint: config.mcpConfigFingerprint,
      permissionMode,
      permissionPolicy,
      outputFormatter,
      errorEmissionPolicy: {
        queueErrorAlreadyEmitted: outputPolicy.queueErrorAlreadyEmitted,
      },
      suppressSdkConsoleErrors: outputPolicy.suppressSdkConsoleErrors,
      ttlMs: globalFlags.ttl,
      maxQueueDepth: config.queueMaxDepth,
      promptRetries: globalFlags.promptRetries,
      waitForCompletion: promptFlags.wait,
      sessionOptions: sessionOptionsFromGlobalFlags(globalFlags),
      ...submission,
    });
  const result = promptFlags.wait
    ? await withPromptInterrupts(send, async (targetRequestId) => {
        const { tryCancelOnRunningOwner } = await import("../session/queue/ipc.js");
        return await tryCancelOnRunningOwner({
          sessionId: record.acpxRecordId,
          targetRequestId,
          verbose: globalFlags.verbose,
        });
      })
    : await send(undefined);

  if ("queued" in result) {
    printQueuedPromptByFormat(result, outputPolicy.format);
    return;
  }

  applyPermissionExitCode(result, outputPolicy.format === "quiet" ? outputFormatter : undefined);

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }
}

export async function handleExec(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: ExecFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  if (config.disableExec) {
    throw new AcpxOperationalError(
      "exec subcommand is disabled by configuration (disableExec: true)",
      { outputCode: "EXEC_DISABLED", origin: "cli" },
    );
  }

  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const prompt = await readPromptInput(
    resolvePromptFlags(flags, command).file,
    promptParts.join(" "),
    globalFlags.cwd,
  );
  const [{ createOutputFormatter }, { runOnce }] = await Promise.all([
    loadOutputModule(),
    loadSessionModule(),
  ]);
  const outputFormatter = createOutputFormatter(outputPolicy.format, {
    suppressReads: outputPolicy.suppressReads,
  });
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);

  const result = await runOnce({
    ...sessionConnectionOptions(globalFlags, config, agent),
    agentCommand: agent.agentCommand,
    agentArgv: agent.agentArgv,
    cwd: agent.cwd,
    prompt,
    permissionMode,
    permissionPolicy,
    outputFormatter,
    errorEmissionPolicy: {
      queueErrorAlreadyEmitted: outputPolicy.queueErrorAlreadyEmitted,
    },
    suppressSdkConsoleErrors: outputPolicy.suppressSdkConsoleErrors,
    promptRetries: globalFlags.promptRetries,
    sessionOptions: sessionOptionsFromGlobalFlags(globalFlags),
    configOptions: flags.configOption,
  });

  applyPermissionExitCode(result, outputPolicy.format === "quiet" ? outputFormatter : undefined);
}

function printCancelResultByFormat(
  result: { sessionId: string; cancelled: boolean },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "cancel_result",
      acpxRecordId: result.sessionId || "unknown",
      cancelled: result.cancelled,
    })
  ) {
    return;
  }

  process.stdout.write(result.cancelled ? "cancel requested\n" : "nothing to cancel\n");
}

function printSetModeResultByFormat(
  modeId: string,
  result: { record: SessionRecord; resumed: boolean; loadError?: string },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "mode_set",
      modeId,
      resumed: result.resumed,
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${modeId}\n` : `mode set: ${modeId}\n`);
}

function printSetModelResultByFormat(
  modelId: string,
  result: { record: SessionRecord; resumed: boolean },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "model_set",
      modelId,
      resumed: result.resumed,
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${modelId}\n` : `model set: ${modelId}\n`);
}

function printSetConfigOptionResultByFormat(
  configId: string,
  value: string,
  result: {
    record: SessionRecord;
    resumed: boolean;
    response: { configOptions: unknown[] };
  },
  format: OutputFormat,
): void {
  const options = result.response?.configOptions;
  const configOptions = Array.isArray(options)
    ? options
    : (result.record.acpx?.config_options ?? []);
  if (
    emitJsonResult(format, {
      action: "config_set",
      configId,
      value,
      resumed: result.resumed,
      configOptions,
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(
    format === "quiet"
      ? `${value}\n`
      : `config set: ${configId}=${value} (${configOptions.length} options)\n`,
  );
}

export async function handleCancel(
  explicitAgentName: string | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { cancelSessionPrompt } = await loadSessionModule();
  const gitRoot = findGitRepositoryRoot(agent.cwd);
  const walkBoundary = gitRoot ?? agent.cwd;
  const record = await findSessionByDirectoryWalk({
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: resolveSessionNameFromFlags(flags, command),
    boundary: walkBoundary,
    readOnly: true,
  });

  if (!record) {
    printCancelResultByFormat({ sessionId: "", cancelled: false }, globalFlags.format);
    return;
  }

  const result = await cancelSessionPrompt({
    sessionId: record.acpxRecordId,
    verbose: globalFlags.verbose,
  });
  printCancelResultByFormat(result, globalFlags.format);
}

export async function handleSteer(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const record = await findRoutedSessionOrThrow(
    agent.agentCommand,
    explicitAgentName,
    globalFlags.agent,
    agent.cwd,
    resolveSessionNameFromFlags(flags, command),
  );
  const prompt = await readPromptInput(undefined, promptParts.join(" "), globalFlags.cwd);
  const { trySteerOnRunningOwner } = await import("../session/queue/ipc.js");
  const steered = await trySteerOnRunningOwner({
    sessionId: record.acpxRecordId,
    prompt,
    verbose: globalFlags.verbose,
  });
  if (steered !== true) {
    throw new AcpxOperationalError(
      "No running turn to steer; nothing was sent. Send a prompt instead.",
      { outputCode: "RUNTIME", detailCode: "ACP_TURN_NOT_ACTIVE", origin: "cli", retryable: false },
    );
  }
  if (
    !emitJsonResult(globalFlags.format, {
      action: "steer_result",
      acpxRecordId: record.acpxRecordId,
      steered: true,
    })
  ) {
    process.stdout.write("steered\n");
  }
}

export async function handleSetMode(
  explicitAgentName: string | undefined,
  modeId: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const { setSessionMode } = await loadSessionModule();
  const record = await findRoutedSessionOrThrow(
    agent.agentCommand,
    explicitAgentName,
    globalFlags.agent,
    agent.cwd,
    resolveSessionNameFromFlags(flags, command),
  );
  const result = await setSessionMode({
    ...sessionConnectionOptions(globalFlags, config, agent),
    sessionId: record.acpxRecordId,
    modeId,
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetModeResultByFormat(modeId, result, globalFlags.format);
}

export async function handleSetModel(
  explicitAgentName: string | undefined,
  modelId: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const { setSessionModel } = await loadSessionModule();
  const record = await findRoutedSessionOrThrow(
    agent.agentCommand,
    explicitAgentName,
    globalFlags.agent,
    agent.cwd,
    resolveSessionNameFromFlags(flags, command),
  );
  const result = await setSessionModel({
    ...sessionConnectionOptions(globalFlags, config, agent),
    sessionId: record.acpxRecordId,
    modelId,
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetModelResultByFormat(modelId, result, globalFlags.format);
}

/**
 * Send a config value, retrying once without surrounding padding when a model
 * control rejects it as unadvertised.
 *
 * `set` used to trim every value, so a padded model selector was always
 * accepted. Only the model control can reject one as unadvertised, and that
 * rejection lands before the adapter sees a request, so one retry restores the
 * old tolerance for every adapter, including one whose stored catalog does not
 * name the control yet. A non-model value never produces this error, so it is
 * never trimmed.
 */
async function dispatchControlValue<T>(
  storedValue: string,
  typedValue: string,
  dispatch: (candidate: string) => Promise<T>,
): Promise<{ sentValue: string; result: T }> {
  try {
    return { sentValue: storedValue, result: await dispatch(storedValue) };
  } catch (error) {
    const trimmed = typedValue.trim();
    if (
      trimmed === storedValue ||
      !isRequestedModelUnsupportedError(error) ||
      error.reason !== "unadvertised-model"
    ) {
      throw error;
    }
    return { sentValue: trimmed, result: await dispatch(trimmed) };
  }
}

export async function handleSetConfigOption(
  explicitAgentName: string | undefined,
  configId: string,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  if (configId === "model") {
    // The shorthand is a model selector, not an opaque config value, so it keeps
    // the trimming model selection has always tolerated.
    await handleSetModel(explicitAgentName, value.trim(), flags, command, config);
    return;
  }
  const resolvedConfigId = resolveCompatibleConfigId(agent, configId);
  const { setSessionConfigOption } = await loadSessionModule();
  const record = await findRoutedSessionOrThrow(
    agent.agentCommand,
    explicitAgentName,
    globalFlags.agent,
    agent.cwd,
    resolveSessionNameFromFlags(flags, command),
  );
  // A model-category control under another id ("llm") is the one non-"model"
  // case the CLI still normalizes, because that is a model selector too. The
  // catalog the last connection stored names it, and trimming before dispatch
  // also covers an owner left running from an older build, which validates ids
  // exactly. An id the catalog does not name travels exactly as typed.
  const dispatch = (candidate: string) =>
    setSessionConfigOption({
      ...sessionConnectionOptions(globalFlags, config, agent),
      sessionId: record.acpxRecordId,
      configId: resolvedConfigId,
      value: candidate,
    });
  const storedValue =
    advertisedModelState(record.acpx)?.configId === resolvedConfigId ? value.trim() : value;
  const { sentValue, result } = await dispatchControlValue(storedValue, value, dispatch);

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetConfigOptionResultByFormat(configId, sentValue, result, globalFlags.format);
}

async function tryListAgentSessions(
  agent: ResolvedAgentInvocation,
  flags: SessionsListFlags,
  globalFlags: ReturnType<typeof resolveGlobalFlags>,
  config: ResolvedAcpxConfig,
): Promise<SessionListResult | "spawn-failed"> {
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const { listAgentSessions } = await loadSessionModule();
  try {
    return await listAgentSessions({
      ...sessionConnectionOptions(globalFlags, config, agent),
      agentCommand: agent.agentCommand,
      agentArgv: agent.agentArgv,
      cwd: agent.cwd,
      cursor: flags.cursor,
      filterCwd: resolveSessionListFilterCwd(flags, agent.cwd),
      permissionMode,
      permissionPolicy,
    });
  } catch (error) {
    if (error instanceof AgentSpawnError) {
      return "spawn-failed";
    }
    throw error;
  }
}

export async function handleSessionsList(
  explicitAgentName: string | undefined,
  flags: SessionsListFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const listFlags = resolveSessionsListFlags(flags, command);
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const filterCwd = resolveSessionListFilterCwd(listFlags, agent.cwd);

  if (listFlags.local) {
    if (listFlags.cursor) {
      throw new InvalidArgumentError("--cursor cannot be combined with --local");
    }
    await printLocalSessionsList(agent.agentCommand, filterCwd, globalFlags.format);
    return;
  }

  const [result, { printAgentSessionsByFormat }] = await Promise.all([
    tryListAgentSessions(agent, listFlags, globalFlags, config),
    loadOutputRenderModule(),
  ]);

  if (!result || result === "spawn-failed") {
    if (result !== "spawn-failed" && (listFlags.cursor || listFlags.filterCwd)) {
      throw new Error(
        `Agent command "${agent.agentCommand}" does not advertise sessionCapabilities.list; cannot use agent-side session/list filters`,
      );
    }
    await printLocalSessionsList(agent.agentCommand, undefined, globalFlags.format);
    return;
  }

  printAgentSessionsByFormat(result, globalFlags.format);
}

export async function handleSessionsClose(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const [{ closeSession }, { printClosedSessionByFormat }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);

  const record = await findSession({
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: sessionName,
  });

  if (!record) {
    throw new Error(missingScopedSessionMessage(agent, sessionName));
  }

  const closed = await closeSession(record.acpxRecordId);
  printClosedSessionByFormat(closed, globalFlags.format);
}

export async function handleSessionsNew(
  explicitAgentName: string | undefined,
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const [{ createSession, closeSession }, { printCreatedSessionBanner, printNewSessionByFormat }] =
    await Promise.all([loadSessionModule(), loadOutputRenderModule()]);

  const replaced = await findSession({
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: flags.name,
  });

  const resumesSameRecord = replaced != null && replaced.acpxRecordId === flags.resumeSession;

  const created = await createSession(
    buildSessionStartOptions({
      agent,
      flags,
      globalFlags,
      config,
      permissionMode,
      permissionPolicy,
    }),
  );

  if (replaced) {
    if (!resumesSameRecord) {
      await closeSession(replaced.acpxRecordId);
    }
    if (globalFlags.verbose) {
      process.stderr.write(`[acpx] soft-closed prior session: ${replaced.acpxRecordId}\n`);
    }
  }

  printCreatedSessionBanner(
    created,
    agentLabel(agent, globalFlags),
    globalFlags.format,
    globalFlags.jsonStrict,
  );

  if (globalFlags.verbose) {
    const scope = flags.name ? `named session "${flags.name}"` : "cwd session";
    process.stderr.write(`[acpx] created ${scope}: ${created.acpxRecordId}\n`);
  }

  printNewSessionByFormat(created, replaced, globalFlags.format);
}

export async function handleSessionsEnsure(
  explicitAgentName: string | undefined,
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const agent = resolveSessionAgentInvocation(explicitAgentName, globalFlags, config);
  const [{ ensureSession }, { printCreatedSessionBanner, printEnsuredSessionByFormat }] =
    await Promise.all([loadSessionModule(), loadOutputRenderModule()]);
  const result = await ensureSession(
    buildSessionStartOptions({
      agent,
      flags,
      globalFlags,
      config,
      permissionMode,
      permissionPolicy,
    }),
  );

  if (result.created) {
    printCreatedSessionBanner(
      result.record,
      agentLabel(agent, globalFlags),
      globalFlags.format,
      globalFlags.jsonStrict,
    );
  }

  printEnsuredSessionByFormat(result.record, result.created, globalFlags.format);
}

function userContentToText(content: SessionUserContent): string {
  if ("Text" in content) {
    return content.Text;
  }
  if ("Mention" in content) {
    return content.Mention.content;
  }
  if ("Image" in content) {
    return `[image] ${content.Image.mime_type || "image"}`;
  }
  if ("Audio" in content) {
    return `[audio] ${content.Audio.mime_type || "audio"}`;
  }
  return "";
}

function agentContentToText(content: SessionAgentContent): string {
  if ("Text" in content) {
    return content.Text;
  }
  if ("Thinking" in content) {
    return content.Thinking.text;
  }
  if ("RedactedThinking" in content) {
    return "[redacted_thinking]";
  }
  if ("ToolUse" in content) {
    return `[tool:${content.ToolUse.name}]`;
  }
  return "";
}

function conversationHistoryEntries(record: SessionRecord): Array<{
  role: "user" | "assistant";
  timestamp: string;
  textPreview: string;
}> {
  const entries: Array<{ role: "user" | "assistant"; timestamp: string; textPreview: string }> = [];

  for (const message of record.messages) {
    if (message === "Resume") {
      continue;
    }

    if ("User" in message) {
      const text = message.User.content
        .map((entry) => userContentToText(entry))
        .join(" ")
        .trim();
      if (!text) {
        continue;
      }
      entries.push({ role: "user", timestamp: record.updated_at, textPreview: text });
      continue;
    }

    if ("Agent" in message) {
      const text = message.Agent.content
        .map((entry) => agentContentToText(entry))
        .join(" ")
        .trim();
      if (!text) {
        continue;
      }
      entries.push({ role: "assistant", timestamp: record.updated_at, textPreview: text });
    }
  }

  return entries;
}

function printSessionDetailsByFormat(record: SessionRecord, format: OutputFormat): void {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${record.acpxRecordId}\n`);
    return;
  }
  for (const line of sessionDetailsLines(record)) {
    process.stdout.write(`${line}\n`);
  }
}

function sessionDetailsLines(record: SessionRecord): string[] {
  return [
    `id: ${record.acpxRecordId}`,
    `sessionId: ${record.acpSessionId}`,
    `agentSessionId: ${displayValue(record.agentSessionId)}`,
    `agent: ${record.agentCommand}`,
    `cwd: ${record.cwd}`,
    `name: ${displayValue(record.name)}`,
    `created: ${record.createdAt}`,
    `lastActivity: ${record.lastUsedAt}`,
    `lastPrompt: ${displayValue(record.lastPromptAt)}`,
    `closed: ${record.closed ? "yes" : "no"}`,
    `closedAt: ${displayValue(record.closedAt)}`,
    `pid: ${displayValue(record.pid)}`,
    `agentStartedAt: ${displayValue(record.agentStartedAt)}`,
    `lastExitCode: ${displayValue(record.lastAgentExitCode)}`,
    `lastExitSignal: ${displayValue(record.lastAgentExitSignal)}`,
    `lastExitAt: ${displayValue(record.lastAgentExitAt)}`,
    `disconnectReason: ${displayValue(record.lastAgentDisconnectReason)}`,
    `historyEntries: ${conversationHistoryEntries(record).length}`,
  ];
}

function displayValue(value: string | number | boolean | null | undefined): string {
  return value == null ? "-" : String(value);
}

function printSessionHistoryByFormat(
  record: SessionRecord,
  limit: number,
  format: OutputFormat,
): void {
  const history = conversationHistoryEntries(record);
  const visible = limit === 0 ? history : history.slice(Math.max(0, history.length - limit));

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify({
        id: record.acpxRecordId,
        sessionId: record.acpSessionId,
        limit,
        count: visible.length,
        entries: visible,
      })}\n`,
    );
    return;
  }

  if (format === "quiet") {
    for (const entry of visible) {
      process.stdout.write(`${entry.textPreview}\n`);
    }
    return;
  }

  process.stdout.write(
    `session: ${record.acpxRecordId} (${visible.length}/${history.length} shown)\n`,
  );
  if (visible.length === 0) {
    process.stdout.write("No history\n");
    return;
  }

  for (const entry of visible) {
    process.stdout.write(`${entry.timestamp}\t${entry.role}\t${entry.textPreview}\n`);
  }
}

export async function handleSessionsShow(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const record = await findScopedSessionOrThrow(agent, sessionName);

  printSessionDetailsByFormat(record, globalFlags.format);
}

export async function handleSessionsHistory(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: SessionsHistoryFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const record = await findScopedSessionOrThrow(agent, sessionName);

  printSessionHistoryByFormat(record, flags.limit, globalFlags.format);
}

export async function handleSessionsWatch(
  explicitAgentName: string | undefined,
  flags: { name?: string; cursor?: string },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const sessionName = resolveSessionNameFromFlags({ session: flags.name }, command);
  const scope = {
    agentCommand: agent.agentCommand,
    cwd: agent.cwd,
    name: sessionName,
    readOnly: true,
  };
  const record =
    (await findSession(scope)) ?? (await findSession({ ...scope, includeClosed: true }));
  if (!record) {
    throw new Error(missingScopedSessionMessage(agent, sessionName));
  }
  const { runSessionWatch } = await import("./session-watch.js");
  await runSessionWatch(record, {
    cursor: flags.cursor,
    policy: resolveRequestedOutputPolicy(globalFlags),
  });
}

export async function handleSessionsExport(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: SessionsExportFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const cwd = flags.sourceCwd ? path.resolve(agent.cwd, flags.sourceCwd) : agent.cwd;

  await exportSession(
    {
      agentName: globalFlags.agent ? undefined : agent.agentName,
      agentCommand: agent.agentCommand,
      cwd,
      name: sessionName,
    },
    flags.output,
  );

  if (
    emitJsonResult(globalFlags.format, {
      action: "session_exported",
      output: flags.output,
    })
  ) {
    return;
  }

  if (globalFlags.format === "quiet") {
    process.stdout.write(`${flags.output}\n`);
    return;
  }

  process.stdout.write(`exported session to ${flags.output}\n`);
}

export async function handleSessionsImport(
  explicitAgentName: string | undefined,
  archivePath: string,
  flags: SessionsImportFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const result = await importSession(archivePath, {
    name: flags.name,
    newCwd: flags.destinationCwd ? path.resolve(globalFlags.cwd, flags.destinationCwd) : undefined,
    expectedAgentName: globalFlags.agent ? undefined : agent.agentName,
    expectedAgentCommand: agent.agentCommand,
    expectedAgentArgv: agent.agentArgv,
  });

  if (
    emitJsonResult(globalFlags.format, {
      action: "session_imported",
      record_id: result.record_id,
      cwd: result.cwd,
    })
  ) {
    return;
  }

  if (globalFlags.format === "quiet") {
    process.stdout.write(`${result.record_id}\n`);
    return;
  }

  process.stdout.write(`imported session ${result.record_id} at ${result.cwd}\n`);
}

export async function handleSessionsPrune(
  explicitAgentName: string | undefined,
  flags: SessionsPruneFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const [{ pruneSessions }, { printPruneResultByFormat }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);

  const olderThanMs = flags.olderThan != null ? flags.olderThan * 24 * 60 * 60 * 1000 : undefined;

  const result = await pruneSessions({
    agentCommand: agent.agentCommand,
    before: flags.before,
    olderThanMs,
    includeHistory: flags.includeHistory,
    dryRun: flags.dryRun,
  });

  printPruneResultByFormat(result, globalFlags.format);
}

export { parseHistoryLimit, NoSessionError, loadSessionModule };
