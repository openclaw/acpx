import { AcpClient } from "../../acp/client.js";
import { formatErrorMessage } from "../../acp/error-normalization.js";
import { withTimeout } from "../../async-control.js";
import { QueueConnectionError } from "../../errors.js";
import { checkpointPerfMetricsCapture } from "../../perf-metrics-capture.js";
import { setPerfGauge } from "../../perf-metrics.js";
import { promptToDisplayText } from "../../prompt-content.js";
import { applyLifecycleSnapshotToRecord } from "../../runtime/engine/lifecycle.js";
import {
  mergeSessionOptions,
  sessionOptionsFromRecord,
} from "../../runtime/engine/session-options.js";
import type { SessionSendOutcome } from "../../types.js";
import { absolutePath, resolveSessionRecord, writeSessionRecord } from "../persistence.js";
import {
  QueueOwnerControlAdmission,
  type PromptControlTicket,
} from "../queue/control-admission.js";
import {
  QUEUE_CONNECT_RETRY_MS,
  SessionQueueOwner,
  releaseQueueOwnerLease,
  tryAcquireQueueOwnerLease,
  trySubmitToRunningOwner,
  type QueueOwnerLease,
  waitMs,
} from "../queue/ipc.js";
import { QueueLeaseGuardSettlementError } from "../queue/lease-mutation.js";
import { refreshQueueOwnerLease } from "../queue/lease-store.js";
import { REQUEST_OUTCOME_UNKNOWN_MESSAGE } from "../queue/messages.js";
import { QueueOwnerTurnController } from "../queue/owner-turn-controller.js";
import {
  DEFAULT_QUEUE_OWNER_TTL_MS,
  normalizeQueueOwnerTtlMs,
  type SessionSendOptions,
} from "./contracts.js";
import { runIdleOwnerControl } from "./owned-controls.js";
import type { ActiveSessionController } from "./prompt-runner.js";
import type {
  QueueOwnerProcessExitState,
  QueueOwnerRuntimeOptions,
} from "./queue-owner-process.js";
import {
  formatQueueOwnerStartupFailure,
  queueOwnerRuntimeOptionsFromSend,
  spawnQueueOwnerProcess,
} from "./queue-owner-process.js";
import { runQueuedTask } from "./runtime.js";

// Startup waits on wall time, not attempts: a loaded host can take many seconds
// just to boot Node and bind the owner socket. A crashed owner still fails fast.
const QUEUE_OWNER_STARTUP_TIMEOUT_MS = 60_000;
const QUEUE_OWNER_HEARTBEAT_INTERVAL_MS = 5_000;
const QUEUE_OWNER_ACTIVE_TURN_CANCEL_GRACE_MS = 750;

async function submitToRunningOwner(
  options: SessionSendOptions,
  waitForCompletion: boolean,
  extras?: { onQueueAccepted?: () => void },
): Promise<SessionSendOutcome | undefined> {
  const outcome = await trySubmitToRunningOwner({
    sessionId: options.sessionId,
    requestId: options.requestId,
    requireSharedRuntime: options.requireSharedRuntime,
    rejoinOnDuplicate: options.rejoinOnDuplicate,
    recoverRequest: options.recoverRequest,
    signal: options.signal,
    message: promptToDisplayText(options.prompt),
    prompt: options.prompt,
    mcpConfigPath: options.mcpConfigPath,
    mcpConfigFingerprint: options.mcpConfigFingerprint,
    permissionMode: options.permissionMode,
    resumePolicy: options.resumePolicy,
    nonInteractivePermissions: options.nonInteractivePermissions,
    permissionPolicy: options.permissionPolicy,
    outputFormatter: options.outputFormatter,
    errorEmissionPolicy: options.errorEmissionPolicy,
    timeoutMs: options.timeoutMs,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    promptRetries: options.promptRetries,
    waitForCompletion,
    verbose: options.verbose,
    sessionOptions: options.sessionOptions,
    onQueueAccepted: (acceptance) => {
      extras?.onQueueAccepted?.();
      options.onQueueAccepted?.(acceptance);
    },
    onPromptStarted: options.onPromptStarted,
  });
  if (!outcome && options.recoverRequest) {
    // A new owner has no record of earlier submissions, so starting one cannot recover anything.
    throw new QueueConnectionError(REQUEST_OUTCOME_UNKNOWN_MESSAGE, {
      detailCode: "QUEUE_REQUEST_OUTCOME_UNKNOWN",
      origin: "queue",
      retryable: false,
    });
  }
  return outcome;
}

function createQueueOwnerSharedClient(
  options: QueueOwnerRuntimeOptions,
  sessionRecord: Awaited<ReturnType<typeof resolveSessionRecord>>,
): AcpClient {
  return new AcpClient({
    agentCommand: sessionRecord.agentCommand,
    agentArgv: sessionRecord.agentArgv,
    cwd: absolutePath(sessionRecord.cwd),
    mcpServers: options.mcpServers,
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    ...options.agentProcessEnvironment,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    fs: options.fs,
    terminal: options.terminal,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    verbose: options.verbose,
    sessionOptions: mergeSessionOptions(
      options.sessionOptions,
      sessionOptionsFromRecord(sessionRecord),
    ),
  });
}

function logDeferredCancelFailure(error: unknown, verbose?: boolean): void {
  if (!verbose) {
    return;
  }
  process.stderr.write(`[acpx] failed to apply deferred cancel: ${formatErrorMessage(error)}\n`);
}

function queueOwnerExitIsFatal(exit: QueueOwnerProcessExitState): boolean {
  return (
    exit.exited &&
    (exit.spawnError !== undefined ||
      exit.inputError !== undefined ||
      exit.code !== 0 ||
      exit.signal !== null)
  );
}

function logQueueOwnerReady(params: {
  sessionId: string;
  ttlMs: number;
  maxQueueDepth: number;
  verbose?: boolean;
}): void {
  if (!params.verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] queue owner ready for session ${params.sessionId} (ttlMs=${params.ttlMs}, maxQueueDepth=${params.maxQueueDepth})\n`,
  );
}

async function closeQueueOwnerRuntime(params: {
  owner: SessionQueueOwner | undefined;
  turnController: QueueOwnerTurnController;
  sharedClient: AcpClient;
  sessionId: string;
  verbose?: boolean;
}): Promise<void> {
  params.turnController.beginClosing();
  // Kill the bridge before draining IPC so it cannot outlive the owner.
  await params.sharedClient.close().catch(() => {
    // best effort while queue owner is shutting down
  });
  await params.owner?.close();
  await writeQueueOwnerLifecycleSnapshot(params.sessionId, params.sharedClient);
  if (params.verbose) {
    process.stderr.write(`[acpx] queue owner stopped for session ${params.sessionId}\n`);
  }
}

async function writeQueueOwnerLifecycleSnapshot(
  sessionId: string,
  sharedClient: AcpClient,
): Promise<void> {
  try {
    const record = await resolveSessionRecord(sessionId);
    applyLifecycleSnapshotToRecord(record, sharedClient.getAgentLifecycleSnapshot());
    await writeSessionRecord(record);
  } catch {
    // best effort - session may already be cleaned up
  }
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

type QueueOwnerShutdownController = {
  readonly requested: boolean;
  request: () => void;
  setActiveTurn: (turn: Promise<void>) => void;
  clearActiveTurn: (turn: Promise<void>) => void;
  drain: () => Promise<void>;
  shutdown: () => Promise<void>;
};

function createQueueOwnerShutdownController(params: {
  getOwner: () => SessionQueueOwner | undefined;
  stopHeartbeat: () => void;
  turnController: QueueOwnerTurnController;
  controls: QueueOwnerControlAdmission;
  getBackendClose: () => Promise<boolean> | undefined;
  sharedClient: AcpClient;
  sessionId: string;
  verbose?: boolean;
}): QueueOwnerShutdownController {
  let requested = false;
  let activeTurn: Promise<void> | undefined;
  let activeTurnShutdown: Promise<void> | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const drainActiveTurn = async (): Promise<void> => {
    const turn = activeTurn;
    const pending = Promise.allSettled([turn, params.controls.drainAdmitted()]);
    if (turn) {
      void params.turnController.requestCancel().catch((error) => {
        logDeferredCancelFailure(error, params.verbose);
      });
    }

    if (!(await settlesWithin(pending, QUEUE_OWNER_ACTIVE_TURN_CANCEL_GRACE_MS))) {
      // A bridge that ignores session/cancel must still be terminated before
      // the external queue-owner SIGKILL deadline. Closing it forces the active
      // turn to unwind; the lease remains held until that unwind completes.
      await params.sharedClient.close().catch(() => {
        // best effort while forcing active-turn cancellation
      });
    }
    await pending;
  };

  const request = (): void => {
    requested = true;
    params.stopHeartbeat();
    params.controls.stopAdmission();
    params.getOwner()?.beginShutdown();
    activeTurnShutdown ??= drainActiveTurn();
  };

  return {
    get requested() {
      return requested;
    },
    request,
    setActiveTurn: (turn) => {
      activeTurn = turn;
      if (requested) {
        activeTurnShutdown = Promise.all([activeTurnShutdown, drainActiveTurn()]).then(() => {});
      }
    },
    clearActiveTurn: (turn) => {
      if (activeTurn === turn) {
        activeTurn = undefined;
      }
    },
    drain: () => {
      request();
      return activeTurnShutdown!;
    },
    shutdown: () => {
      request();
      shutdownPromise ??= (async () => {
        await activeTurnShutdown;
        await params.getBackendClose()?.catch(() => {});
        await closeQueueOwnerRuntime({
          owner: params.getOwner(),
          turnController: params.turnController,
          sharedClient: params.sharedClient,
          sessionId: params.sessionId,
          verbose: params.verbose,
        });
      })();
      return shutdownPromise;
    },
  };
}

function applyRequestedShutdown(
  owner: SessionQueueOwner,
  shutdown: QueueOwnerShutdownController,
): void {
  if (shutdown.requested) {
    owner.beginShutdown();
  }
}

function startQueueOwnerHeartbeat(params: {
  enabled: boolean;
  refresh: (queueDepth: number) => Promise<void>;
  owner: SessionQueueOwner;
}): NodeJS.Timeout | undefined {
  if (!params.enabled) {
    return undefined;
  }
  return setInterval(() => {
    void params.refresh(params.owner.queueDepth());
  }, QUEUE_OWNER_HEARTBEAT_INTERVAL_MS);
}

function createLeaseHeartbeat(lease: QueueOwnerLease, shutdown: QueueOwnerShutdownController) {
  let guardFailure: QueueLeaseGuardSettlementError | undefined;
  return {
    refresh: async (queueDepth: number): Promise<void> => {
      if (shutdown.requested) {
        return;
      }
      await refreshQueueOwnerLease(lease, { queueDepth }).catch((error: unknown) => {
        if (error instanceof QueueLeaseGuardSettlementError) {
          guardFailure ??= error;
          // The update chain must finish before shutdown can release the lease.
          shutdown.request();
        }
      });
    },
    throwIfFailed: () => {
      if (guardFailure) {
        throw guardFailure;
      }
    },
  };
}

export async function runSessionQueueOwner(options: QueueOwnerRuntimeOptions): Promise<void> {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stopRequested = false;
  let requestRuntimeStop: (() => void) | undefined;
  const onSignal = (): void => {
    stopRequested = true;
    requestRuntimeStop?.();
  };
  try {
    // A published lease can receive stop requests until its release has settled.
    for (const signal of signals) {
      process.on(signal, onSignal);
    }
    const lease = await tryAcquireQueueOwnerLease(options.sessionId, {
      path: options.mcpConfigPath,
      fingerprint: options.mcpConfigFingerprint,
    });
    if (!lease) {
      return;
    }
    let runtimeFailure: { error: unknown } | undefined;
    try {
      await runQueueOwnerRuntime(options, lease, (requestStop) => {
        requestRuntimeStop = requestStop;
        if (stopRequested) {
          requestStop();
        }
      });
    } catch (error) {
      runtimeFailure = { error };
    }
    try {
      await releaseQueueOwnerLease(lease);
    } catch (error) {
      if (runtimeFailure) {
        throw new AggregateError([runtimeFailure.error, error], "Queue owner shutdown failed", {
          cause: error,
        });
      }
      throw error;
    }
    if (runtimeFailure) {
      throw runtimeFailure.error;
    }
  } finally {
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
  }
}

async function keepOwnerForPendingControls(
  controls: QueueOwnerControlAdmission,
  shutdown: QueueOwnerShutdownController,
): Promise<boolean> {
  if (shutdown.requested || !controls.hasPending) {
    return false;
  }
  await controls.drainAdmitted();
  return !shutdown.requested;
}

async function runQueueOwnerRuntime(
  options: QueueOwnerRuntimeOptions,
  lease: QueueOwnerLease,
  bindStopRequest: (requestStop: () => void) => void,
): Promise<void> {
  const sessionRecord = await resolveSessionRecord(options.sessionId);
  let owner: SessionQueueOwner | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const sharedClient = createQueueOwnerSharedClient(options, sessionRecord);
  const ttlMs = normalizeQueueOwnerTtlMs(options.ttlMs);
  const maxQueueDepth = Math.max(1, Math.round(options.maxQueueDepth ?? 16));
  const taskPollTimeoutMs = ttlMs === 0 ? undefined : ttlMs;
  const initialTaskPollTimeoutMs =
    taskPollTimeoutMs == null ? undefined : Math.max(taskPollTimeoutMs, 1_000);
  const turnController = new QueueOwnerTurnController();
  let activeControls: ActiveSessionController | undefined;
  let backendCloseRequest: Promise<boolean> | undefined;
  const controls = new QueueOwnerControlAdmission({
    runIdle: async (invoke, controlOptions) =>
      await runIdleOwnerControl(
        {
          ...controlOptions,
          client: sharedClient,
          sessionId: options.sessionId,
          verbose: options.verbose,
          onRetirementFailure: () => shutdown.request(),
        },
        invoke,
      ),
  });

  const applyPendingCancel = async (): Promise<boolean> => {
    return await turnController.applyPendingCancel();
  };

  const scheduleApplyPendingCancel = (): void => {
    void applyPendingCancel().catch((error) => {
      logDeferredCancelFailure(error, options.verbose);
    });
  };

  const setActiveController = (controller: ActiveSessionController) => {
    activeControls = controller;
    turnController.setActiveController(controller);
    scheduleApplyPendingCancel();
  };

  const clearActiveController = () => {
    activeControls = undefined;
    turnController.clearActiveController();
  };

  const closeActiveBackendSession = (timeoutMs?: number): Promise<boolean> => {
    backendCloseRequest ??= Promise.resolve().then(async () => {
      await shutdown.drain();
      const latestRecord = await resolveSessionRecord(options.sessionId);
      if (!sharedClient.supportsCloseSession()) {
        return false;
      }
      await withTimeout(sharedClient.closeSession(latestRecord.acpSessionId), timeoutMs);
      return true;
    });
    return backendCloseRequest;
  };

  const runPromptTurn = async <T>(
    run: (waitSignal: AbortSignal, ticket: PromptControlTicket) => Promise<T>,
  ): Promise<T> => {
    const waitSignal = turnController.beginTurn();
    const { ticket, priorIdle } = controls.beginPrompt();
    if (shutdown.requested) {
      void turnController.requestCancel().catch(() => {});
    }
    try {
      await priorIdle;
      return await run(waitSignal, ticket);
    } finally {
      await controls.seal(ticket);
      controls.release(ticket);
      turnController.endTurn();
    }
  };

  const shutdown = createQueueOwnerShutdownController({
    getOwner: () => owner,
    stopHeartbeat: () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    },
    turnController,
    controls,
    getBackendClose: () => backendCloseRequest,
    sharedClient,
    sessionId: options.sessionId,
    verbose: options.verbose,
  });

  bindStopRequest(shutdown.request);
  const heartbeat = createLeaseHeartbeat(lease, shutdown);

  try {
    owner = await SessionQueueOwner.start(
      lease,
      {
        cancelPrompt: async () => {
          const accepted = await turnController.requestCancel();
          if (!accepted) {
            return false;
          }
          await applyPendingCancel();
          return true;
        },
        steerPrompt: async (prompt, requestId) =>
          await turnController.requestSteer(prompt, requestId),
        closeSession: async (timeoutMs?: number) => await closeActiveBackendSession(timeoutMs),
        setSessionMode: async (modeId: string, timeoutMs?: number) => {
          await controls.run(
            (context, deadline) => context.setSessionMode(modeId, deadline),
            timeoutMs,
            { replacingMode: true },
          );
        },
        setSessionModel: async (modelId: string, timeoutMs?: number) =>
          await controls.run(
            (context, deadline) => context.setSessionModel(modelId, deadline),
            timeoutMs,
            { replacingConfigOption: { key: "model", value: modelId } },
          ),
        setSessionConfigOption: async (
          configId: string,
          value: string,
          timeoutMs?: number,
          normalizeModelSelector?: boolean,
        ) => {
          return await controls.run(
            (context, deadline) =>
              context.setSessionConfigOption(configId, value, deadline, normalizeModelSelector),
            timeoutMs,
            { replacingConfigOption: { key: configId, value } },
          );
        },
      },
      {
        maxQueueDepth,
        onQueueDepthChanged: (queueDepth) => {
          setPerfGauge("queue.owner.depth", queueDepth);
          void heartbeat.refresh(queueDepth);
        },
      },
    );

    applyRequestedShutdown(owner, shutdown);

    logQueueOwnerReady({
      sessionId: options.sessionId,
      ttlMs,
      maxQueueDepth,
      verbose: options.verbose,
    });
    await heartbeat.refresh(owner.queueDepth());
    heartbeatTimer = startQueueOwnerHeartbeat({
      enabled: !shutdown.requested,
      refresh: heartbeat.refresh,
      owner,
    });
    let isFirstTask = true;
    while (true) {
      const pollTimeoutMs = isFirstTask ? initialTaskPollTimeoutMs : taskPollTimeoutMs;
      const task = await owner.nextTask(pollTimeoutMs);
      if (!task) {
        if (await keepOwnerForPendingControls(controls, shutdown)) {
          continue;
        }
        break;
      }
      isFirstTask = false;

      const turnPromise = runPromptTurn(async (waitSignal, ticket) => {
        try {
          await runQueuedTask(options.sessionId, task, {
            sharedClient,
            verbose: options.verbose,
            mcpServers: options.mcpServers,
            nonInteractivePermissions: options.nonInteractivePermissions,
            agentProcessEnvironment: options.agentProcessEnvironment,
            authCredentials: options.authCredentials,
            authPolicy: options.authPolicy,
            suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
            promptRetries: task.promptRetries ?? 0,
            sessionOptions: options.sessionOptions,
            onClientAvailable: setActiveController,
            onClientClosed: clearActiveController,
            onClientCloseFailure: shutdown.request,
            onPromptFinalizing: () => controls.seal(ticket),
            onPromptActive: async () => {
              if (activeControls) {
                controls.publish(ticket, activeControls);
              }
              await applyPendingCancel();
            },
            handleProcessInterrupts: false,
            waitSignal,
          });
        } finally {
          checkpointPerfMetricsCapture();
        }
      });
      shutdown.setActiveTurn(turnPromise);
      try {
        await turnPromise;
      } finally {
        shutdown.clearActiveTurn(turnPromise);
        owner.completeTask(task);
      }
    }
  } finally {
    await shutdown.shutdown();
    await lease.updates;
  }
  heartbeat.throwIfFailed();
}

export async function sendSession(options: SessionSendOptions): Promise<SessionSendOutcome> {
  options.signal?.throwIfAborted();
  const waitForCompletion = options.waitForCompletion !== false;

  const queuedToOwner = await submitToRunningOwner(options, waitForCompletion);
  if (queuedToOwner) {
    return queuedToOwner;
  }
  options.signal?.throwIfAborted();
  const owner = spawnQueueOwnerProcess(
    queueOwnerRuntimeOptionsFromSend(options),
    options.queueOwnerArgs,
  );
  // Stop retaining diagnostics at first IPC accept (not after full turn completion).
  const onQueueAccepted = () => {
    owner.stopStartupCapture();
  };

  try {
    const startupDeadline = Date.now() + QUEUE_OWNER_STARTUP_TIMEOUT_MS;
    while (Date.now() < startupDeadline) {
      options.signal?.throwIfAborted();
      const queued = await submitToRunningOwner(options, waitForCompletion, { onQueueAccepted });
      if (queued) {
        return queued;
      }
      const exit = owner.getExitState();
      if (queueOwnerExitIsFatal(exit)) {
        const message = formatQueueOwnerStartupFailure({
          sessionId: options.sessionId,
          exit,
          logTail: owner.readLogTail(),
        });
        throw new Error(message);
      }
      await waitMs(QUEUE_CONNECT_RETRY_MS);
    }

    const message = formatQueueOwnerStartupFailure({
      sessionId: options.sessionId,
      exit: owner.getExitState(),
      logTail: owner.readLogTail(),
    });
    throw new Error(message);
  } finally {
    owner.stopStartupCapture();
  }
}

export type { QueueOwnerRuntimeOptions };
export { DEFAULT_QUEUE_OWNER_TTL_MS };
export const queueOwnerRuntimeTestInternals = { queueOwnerExitIsFatal };
