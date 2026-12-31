import { createHash, randomUUID } from "node:crypto";
import net from "node:net";
import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk/unstable";
import { normalizeOutputError } from "../../acp/error-normalization.js";
import { recordPerfDuration } from "../../perf-metrics.js";
import { textPrompt } from "../../prompt-content.js";
import type {
  AcpClientOptions,
  NonInteractivePermissionPolicy,
  PermissionMode,
  PromptInput,
  SessionResumePolicy,
} from "../../types.js";
import {
  parseQueueRequest,
  REQUEST_OUTCOME_UNKNOWN_MESSAGE,
  type QueueAcceptance,
  type QueueCancelRequest,
  type QueueOwnerErrorMessage,
  type QueueOwnerMessage,
  type QueueRequest,
  type QueueSubmitRequest,
} from "./messages.js";
import { QueueRequestReader, queueRequestByteLimit } from "./request-limit.js";
import { QueueOutputBudget, QueueSocketOutput } from "./socket-output.js";

const QUEUE_SOCKET_DRAIN_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_RETAINED_SUBMISSIONS = 256;

type QueueOwnerSocketLease = {
  socketPath: string;
  ownerGeneration?: number;
};

function makeQueueOwnerError(
  requestId: string,
  message: string,
  detailCode: string,
  options: {
    retryable?: boolean;
  } = {},
): QueueOwnerErrorMessage {
  return {
    type: "error",
    requestId,
    ownerGeneration: undefined,
    code: "RUNTIME",
    detailCode,
    origin: "queue",
    retryable: options.retryable,
    message,
  };
}

function makeQueueOwnerErrorFromUnknown(
  requestId: string,
  error: unknown,
  detailCode: string,
  options: {
    retryable?: boolean;
  } = {},
): QueueOwnerErrorMessage {
  const normalized = normalizeOutputError(error, {
    defaultCode: "RUNTIME",
    origin: "queue",
    detailCode,
    retryable: options.retryable,
  });

  return {
    type: "error",
    requestId,
    code: normalized.code,
    detailCode: normalized.detailCode,
    origin: normalized.origin,
    message: normalized.message,
    retryable: normalized.retryable,
    acp: normalized.acp,
  };
}

export type QueueTask = {
  requestId: string;
  message: string;
  prompt: PromptInput;
  permissionMode: PermissionMode;
  resumePolicy?: SessionResumePolicy;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: AcpClientOptions["permissionPolicy"];
  timeoutMs?: number;
  suppressSdkConsoleErrors?: boolean;
  promptRetries?: number;
  sessionOptions?: NonNullable<AcpClientOptions["sessionOptions"]>;
  waitForCompletion: boolean;
  reportPromptStarted?: boolean;
  enqueuedAt: number;
  send: (message: QueueOwnerMessage) => void;
  close: () => void;
};

type SubmissionObserver = {
  socket: net.Socket;
  reportPromptStarted?: boolean;
};

type TerminalMessage = Extract<QueueOwnerMessage, { type: "result" | "error" }>;

/** One submitted prompt, its observers and, once settled, its outcome. */
type Submission = {
  /** Identifies this turn even after another one reuses its request ID. */
  admissionId: string;
  promptDigest: string;
  retainOutcome: boolean;
  /** The original submitter first, then retries; emptied once settled. */
  observers: SubmissionObserver[];
  promptStarted: boolean;
  settled: boolean;
  outcome?: TerminalMessage;
};

function submissionAcceptance(submission: Submission): QueueAcceptance {
  return submission.settled ? { settled: true } : { admissionId: submission.admissionId };
}

function promptDigest(request: QueueSubmitRequest): string {
  const prompt = request.prompt ?? textPrompt(request.message);
  return createHash("sha256")
    .update(JSON.stringify([request.message, prompt]))
    .digest("hex");
}

// Every result carries the whole conversation; retaining it per request would
// grow a long-lived owner quadratically.
function withoutHistory(message: TerminalMessage): TerminalMessage {
  if (message.type === "error") {
    return message;
  }
  const record = { ...message.result.record, messages: [], request_token_usage: {} };
  return { ...message, result: { ...message.result, record } };
}

export type QueueOwnerControlHandlers = {
  cancelPrompt: () => Promise<boolean>;
  steerPrompt: (prompt: PromptInput, requestId: string) => Promise<void>;
  closeSession: (timeoutMs?: number) => Promise<boolean>;
  setSessionMode: (modeId: string, timeoutMs?: number) => Promise<void>;
  setSessionModel: (
    modelId: string,
    timeoutMs?: number,
  ) => Promise<SetSessionConfigOptionResponse | undefined>;
  setSessionConfigOption: (
    configId: string,
    value: string,
    timeoutMs?: number,
    normalizeModelSelector?: boolean,
  ) => Promise<SetSessionConfigOptionResponse>;
};

type SessionQueueOwnerOptions = {
  maxQueueDepth: number;
  maxRequestBytes?: number;
  maxRetainedSubmissions?: number;
  onQueueDepthChanged?: (queueDepth: number) => void;
};

export class SessionQueueOwner {
  private readonly server: net.Server;
  private readonly controlHandlers: QueueOwnerControlHandlers;
  private readonly ownerGeneration?: number;
  private readonly maxQueueDepth: number;
  private readonly maxRequestBytes?: number;
  private readonly maxRetainedSubmissions: number;
  private readonly onQueueDepthChanged?: (queueDepth: number) => void;
  private readonly pending: QueueTask[] = [];
  private activeTask?: QueueTask;
  /** Admitted submissions that have not settled. */
  private readonly submissions = new Map<string, Submission>();
  /** Settled retry-capable submissions, oldest first. Ordinary submissions ignore these. */
  private readonly retainedSubmissions = new Map<string, Submission>();
  private readonly retryObserverSubmissions = new Map<net.Socket, Submission>();
  private readonly waiters: Array<(task: QueueTask | undefined) => void> = [];
  private readonly sockets = new Set<net.Socket>();
  private readonly taskSockets = new Set<net.Socket>();
  private readonly drainingSockets = new Set<net.Socket>();
  private readonly outputBudget = new QueueOutputBudget();
  private readonly outputs = new Map<net.Socket, QueueSocketOutput>();
  private closed = false;

  private constructor(
    controlHandlers: QueueOwnerControlHandlers,
    lease: QueueOwnerSocketLease,
    options: SessionQueueOwnerOptions,
  ) {
    this.server = net.createServer((socket) => this.handleConnection(socket));
    this.controlHandlers = controlHandlers;
    this.ownerGeneration = lease.ownerGeneration;
    this.maxQueueDepth = Math.max(1, Math.round(options.maxQueueDepth));
    this.maxRequestBytes = queueRequestByteLimit(options.maxRequestBytes?.toString());
    this.maxRetainedSubmissions = Math.max(
      0,
      Math.round(options.maxRetainedSubmissions ?? DEFAULT_MAX_RETAINED_SUBMISSIONS),
    );
    this.onQueueDepthChanged = options.onQueueDepthChanged;
  }

  static async start(
    lease: QueueOwnerSocketLease,
    controlHandlers: QueueOwnerControlHandlers,
    options: SessionQueueOwnerOptions = {
      maxQueueDepth: 16,
    },
  ): Promise<SessionQueueOwner> {
    const owner = new SessionQueueOwner(controlHandlers, lease, options);
    const { server } = owner;

    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };

      server.once("listening", onListening);
      server.once("error", onError);
      server.listen(lease.socketPath);
    });

    return owner;
  }

  beginShutdown(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter(undefined);
    }

    for (const task of this.pending.splice(0)) {
      task.send(
        makeQueueOwnerError(
          task.requestId,
          "Queue owner shutting down before prompt execution",
          "QUEUE_OWNER_SHUTTING_DOWN",
          {
            retryable: true,
          },
        ),
      );
      task.close();
    }
    for (const socket of this.sockets) {
      if (!this.taskSockets.has(socket) && !this.drainingSockets.has(socket)) {
        socket.destroy();
      }
    }
    this.emitQueueDepth();
  }

  async close(): Promise<void> {
    this.beginShutdown();

    await new Promise<void>((resolve) => {
      const forceCloseTimer = setTimeout(() => {
        for (const socket of this.sockets) {
          socket.destroy();
        }
      }, QUEUE_SOCKET_DRAIN_TIMEOUT_MS);
      forceCloseTimer.unref();
      this.server.close(() => {
        clearTimeout(forceCloseTimer);
        resolve();
      });
    });
  }

  async nextTask(timeoutMs?: number): Promise<QueueTask | undefined> {
    if (this.pending.length > 0) {
      const task = this.pending.shift();
      this.emitQueueDepth();
      if (task) {
        this.activeTask = task;
        recordPerfDuration("queue.owner.wait_ms", Date.now() - task.enqueuedAt);
      }
      return task;
    }
    if (this.closed) {
      return undefined;
    }

    return await new Promise<QueueTask | undefined>((resolve) => {
      const shouldTimeout = timeoutMs != null;
      const timer =
        shouldTimeout &&
        setTimeout(
          () => {
            const index = this.waiters.indexOf(waiter);
            if (index >= 0) {
              this.waiters.splice(index, 1);
            }
            resolve(undefined);
          },
          Math.max(0, timeoutMs),
        );

      const waiter = (task: QueueTask | undefined) => {
        if (timer) {
          clearTimeout(timer);
        }
        resolve(task);
      };

      this.waiters.push(waiter);
    });
  }

  queueDepth(): number {
    return this.pending.length;
  }

  completeTask(task: QueueTask): void {
    if (this.activeTask === task) {
      this.activeTask = undefined;
    }
  }

  private async cancelPrompt({
    targetRequestId,
    targetAdmissionId,
  }: QueueCancelRequest): Promise<boolean> {
    if (targetRequestId === undefined) {
      return await this.controlHandlers.cancelPrompt();
    }
    if (
      targetAdmissionId !== undefined &&
      this.submissions.get(targetRequestId)?.admissionId !== targetAdmissionId
    ) {
      // The target has settled; any turn holding its request ID now is different work.
      return false;
    }
    const index = this.pending.findIndex((task) => task.requestId === targetRequestId);
    if (index >= 0) {
      const [task] = this.pending.splice(index, 1);
      task.send(
        makeQueueOwnerError(
          task.requestId,
          "Prompt cancelled before execution",
          "QUEUE_REQUEST_CANCELLED",
          {
            retryable: false,
          },
        ),
      );
      task.close();
      this.emitQueueDepth();
      return true;
    }
    return this.activeTask?.requestId === targetRequestId
      ? await this.controlHandlers.cancelPrompt()
      : false;
  }

  private emitQueueDepth(): void {
    this.onQueueDepthChanged?.(this.pending.length);
  }

  private enqueue(task: QueueTask): boolean {
    const waiter = this.waiters.shift();
    if (waiter) {
      this.activeTask = task;
      waiter(task);
      return true;
    }

    if (this.pending.length >= this.maxQueueDepth) {
      task.send({
        ...makeQueueOwnerError(
          task.requestId,
          `Queue owner is overloaded (${this.pending.length}/${this.maxQueueDepth} queued)`,
          "QUEUE_OWNER_OVERLOADED",
          {
            retryable: true,
          },
        ),
        ownerGeneration: this.ownerGeneration,
      });
      task.close();
      return false;
    }

    this.pending.push(task);
    this.emitQueueDepth();
    return true;
  }

  private handleControlRequest<TMessage extends QueueOwnerMessage>(options: {
    socket: net.Socket;
    requestId: string;
    run: () => Promise<TMessage>;
  }): void {
    this.taskSockets.add(options.socket);
    this.writeAccepted(options.socket, options.requestId);

    void options
      .run()
      .then((message) => {
        this.writeQueueMessage(options.socket, {
          ...message,
          ownerGeneration: this.ownerGeneration,
        });
      })
      .catch((error) => {
        this.writeQueueMessage(options.socket, {
          ...makeQueueOwnerErrorFromUnknown(
            options.requestId,
            error,
            "QUEUE_CONTROL_REQUEST_FAILED",
          ),
          ownerGeneration: this.ownerGeneration,
        });
      })
      .finally(() => {
        this.endSocket(options.socket);
      });
  }

  private writeQueueMessage(socket: net.Socket, message: QueueOwnerMessage): void {
    this.outputs.get(socket)?.send(message);
  }

  private endSocket(socket: net.Socket): void {
    if (socket.destroyed || this.drainingSockets.has(socket)) {
      return;
    }
    this.taskSockets.delete(socket);
    this.drainingSockets.add(socket);
    this.outputs.get(socket)?.end();
  }

  private failRequest(
    socket: net.Socket,
    requestId: string,
    message: string,
    detailCode: string,
  ): void {
    this.writeQueueMessage(socket, {
      ...makeQueueOwnerError(requestId, message, detailCode, {
        retryable: false,
      }),
      ownerGeneration: this.ownerGeneration,
    });
    this.endSocket(socket);
  }

  private parseRequestLine(socket: net.Socket, line: string): QueueRequest | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failRequest(
        socket,
        "unknown",
        "Invalid queue request payload",
        "QUEUE_REQUEST_PAYLOAD_INVALID_JSON",
      );
      return undefined;
    }
    const request = parseQueueRequest(parsed);
    if (!request) {
      this.failRequest(socket, "unknown", "Invalid queue request", "QUEUE_REQUEST_INVALID");
    }
    return request ?? undefined;
  }

  private rejectStaleOwnerGeneration(socket: net.Socket, request: QueueRequest): boolean {
    if (
      request.ownerGeneration === undefined ||
      this.ownerGeneration === undefined ||
      request.ownerGeneration === this.ownerGeneration
    ) {
      return false;
    }
    this.failRequest(
      socket,
      request.requestId,
      "Queue request targeted a stale queue owner generation",
      "QUEUE_OWNER_GENERATION_MISMATCH",
    );
    return true;
  }

  private rejectClosedOwner(socket: net.Socket, request: QueueRequest): boolean {
    if (
      !this.closed ||
      (request.type === "submit_prompt" && this.isAnswerableWhenClosed(request))
    ) {
      return false;
    }
    this.writeQueueMessage(socket, {
      ...makeQueueOwnerError(
        request.requestId,
        "Queue owner is shutting down",
        "QUEUE_OWNER_CLOSED",
        {
          retryable: true,
        },
      ),
      ownerGeneration: this.ownerGeneration,
    });
    this.endSocket(socket);
    return true;
  }

  /** Retries of known turns and explicit recoveries never enqueue work. */
  private isAnswerableWhenClosed(request: QueueSubmitRequest): boolean {
    return request.recoverRequest === true || this.findRetriedSubmission(request) !== undefined;
  }

  private findRetriedSubmission(request: QueueSubmitRequest): Submission | undefined {
    if (request.rejoinOnDuplicate !== true && request.recoverRequest !== true) {
      return undefined;
    }
    // An ordinary submission may be reusing a retained ID; retries still mean the retained turn.
    const retained = this.retainedSubmissions.get(request.requestId);
    if (retained) {
      return retained;
    }
    const live = this.submissions.get(request.requestId);
    return live && (live.retainOutcome || this.recoversOrdinaryTurn(request, live))
      ? live
      : undefined;
  }

  /**
   * An ordinary turn may reuse a settled ID, so one with a different prompt is
   * not the turn being recovered, and that turn's outcome is unknown.
   */
  private recoversOrdinaryTurn(request: QueueSubmitRequest, live: Submission): boolean {
    return request.recoverRequest === true && live.promptDigest === promptDigest(request);
  }

  private handleControlQueueRequest(socket: net.Socket, request: QueueRequest): boolean {
    if (request.type === "cancel_prompt") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => ({
          type: "cancel_result",
          requestId: request.requestId,
          cancelled: await this.cancelPrompt(request),
        }),
      });
      return true;
    }
    if (request.type === "steer_prompt") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => {
          await this.controlHandlers.steerPrompt(request.prompt, request.requestId);
          return { type: "steer_result", requestId: request.requestId, steered: true };
        },
      });
      return true;
    }
    if (request.type === "close_session") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => ({
          type: "close_session_result",
          requestId: request.requestId,
          closed: await this.controlHandlers.closeSession(request.timeoutMs),
        }),
      });
      return true;
    }
    return this.handleSessionControlQueueRequest(socket, request);
  }

  private handleSessionControlQueueRequest(socket: net.Socket, request: QueueRequest): boolean {
    if (request.type === "set_mode") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => {
          await this.controlHandlers.setSessionMode(request.modeId, request.timeoutMs);
          return {
            type: "set_mode_result",
            requestId: request.requestId,
            modeId: request.modeId,
          };
        },
      });
      return true;
    }
    if (request.type === "set_model") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => {
          const response = await this.controlHandlers.setSessionModel(
            request.modelId,
            request.timeoutMs,
          );
          return {
            type: "set_model_result",
            requestId: request.requestId,
            modelId: request.modelId,
            response,
          };
        },
      });
      return true;
    }
    if (request.type === "set_config_option") {
      this.handleControlRequest({
        socket,
        requestId: request.requestId,
        run: async () => ({
          type: "set_config_option_result",
          requestId: request.requestId,
          response: await this.controlHandlers.setSessionConfigOption(
            request.configId,
            request.value,
            request.timeoutMs,
            request.normalizeModelSelector,
          ),
        }),
      });
      return true;
    }
    return false;
  }

  private writeAccepted(
    socket: net.Socket,
    requestId: string,
    acceptance: QueueAcceptance = {},
  ): void {
    this.writeQueueMessage(socket, {
      type: "accepted",
      requestId,
      ownerGeneration: this.ownerGeneration,
      ...acceptance,
    });
  }

  private attachRetry(
    socket: net.Socket,
    request: QueueSubmitRequest,
    submission: Submission,
  ): void {
    if (submission.promptDigest !== promptDigest(request)) {
      this.failRequest(
        socket,
        request.requestId,
        "Request ID was already used for a different prompt; use a new requestId for a different prompt, or resubmit the original prompt to rejoin the existing turn.",
        "QUEUE_REQUEST_DUPLICATE",
      );
      return;
    }
    this.taskSockets.add(socket);
    this.writeAccepted(socket, request.requestId, submissionAcceptance(submission));
    if (request.waitForCompletion && !submission.settled) {
      this.observeSubmission(socket, request, submission);
      return;
    }
    if (request.waitForCompletion && submission.outcome) {
      if (submission.promptStarted && request.reportPromptStarted) {
        this.writeQueueMessage(socket, {
          type: "prompt_started",
          requestId: request.requestId,
          ownerGeneration: this.ownerGeneration,
        });
      }
      this.writeQueueMessage(socket, submission.outcome);
    }
    this.endSocket(socket);
  }

  private observeSubmission(
    socket: net.Socket,
    request: QueueSubmitRequest,
    submission: Submission,
  ): void {
    const { requestId, reportPromptStarted } = request;
    submission.observers.push({ socket, reportPromptStarted });
    this.retryObserverSubmissions.set(socket, submission);
    if (submission.promptStarted && reportPromptStarted) {
      this.writeQueueMessage(socket, {
        type: "prompt_started",
        requestId,
        ownerGeneration: this.ownerGeneration,
      });
    }
  }

  private publishTaskMessage(submission: Submission, taskMessage: QueueOwnerMessage): void {
    const message = { ...taskMessage, ownerGeneration: this.ownerGeneration };
    let observers = submission.observers;
    if (message.type === "prompt_started") {
      submission.promptStarted = true;
      observers = observers.filter((observer) => observer.reportPromptStarted);
    } else if (message.type === "result" || message.type === "error") {
      submission.outcome = withoutHistory(message);
    } else {
      // Streamed output is not replayed, so retries would only see a partial stream.
      observers = observers.slice(0, 1);
    }
    for (const { socket } of observers) {
      this.writeQueueMessage(socket, message);
    }
  }

  private settleSubmission(requestId: string, submission: Submission): void {
    submission.settled = true;
    for (const { socket } of submission.observers.splice(0)) {
      this.retryObserverSubmissions.delete(socket);
      this.endSocket(socket);
    }
    if (this.submissions.get(requestId) !== submission) {
      // Rejected before admission: it never ran, so it must not displace a real outcome.
      return;
    }
    this.submissions.delete(requestId);
    if (submission.retainOutcome) {
      this.retainSubmission(requestId, submission);
    }
  }

  private retainSubmission(requestId: string, submission: Submission): void {
    this.retainedSubmissions.set(requestId, submission);
    for (const oldest of this.retainedSubmissions.keys()) {
      if (this.retainedSubmissions.size <= this.maxRetainedSubmissions) {
        return;
      }
      this.retainedSubmissions.delete(oldest);
    }
  }

  private enqueuePromptRequest(socket: net.Socket, request: QueueSubmitRequest): void {
    const retried = this.findRetriedSubmission(request);
    if (retried) {
      this.attachRetry(socket, request, retried);
      return;
    }
    if (request.recoverRequest === true) {
      this.failRequest(
        socket,
        request.requestId,
        REQUEST_OUTCOME_UNKNOWN_MESSAGE,
        "QUEUE_REQUEST_OUTCOME_UNKNOWN",
      );
      return;
    }
    if (this.submissions.has(request.requestId)) {
      this.failRequest(
        socket,
        request.requestId,
        "Request ID is already queued or active; use a new requestId for a new prompt.",
        "QUEUE_REQUEST_DUPLICATE",
      );
      return;
    }
    this.taskSockets.add(socket);
    const submission: Submission = {
      admissionId: randomUUID(),
      promptDigest: promptDigest(request),
      retainOutcome: request.rejoinOnDuplicate === true,
      observers: [{ socket, reportPromptStarted: request.reportPromptStarted }],
      promptStarted: false,
      settled: false,
    };
    const task: QueueTask = {
      requestId: request.requestId,
      message: request.message,
      prompt: request.prompt ?? textPrompt(request.message),
      permissionMode: request.permissionMode,
      resumePolicy: request.resumePolicy,
      nonInteractivePermissions: request.nonInteractivePermissions,
      permissionPolicy: request.permissionPolicy,
      timeoutMs: request.timeoutMs,
      suppressSdkConsoleErrors: request.suppressSdkConsoleErrors,
      promptRetries: request.promptRetries,
      sessionOptions: request.sessionOptions,
      waitForCompletion: request.waitForCompletion,
      reportPromptStarted: request.reportPromptStarted,
      enqueuedAt: Date.now(),
      send: (message) => this.publishTaskMessage(submission, message),
      close: () => this.settleSubmission(request.requestId, submission),
    };

    const enqueued = this.enqueue(task);
    if (!enqueued) {
      return;
    }

    this.submissions.set(request.requestId, submission);
    this.writeAccepted(socket, request.requestId, submissionAcceptance(submission));
    if (!request.waitForCompletion) {
      // Later task output is dropped for an ended socket but still recorded for retries.
      this.endSocket(socket);
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    this.outputs.set(socket, new QueueSocketOutput(socket, this.outputBudget));
    socket.setEncoding("utf8");
    socket.on("timeout", () => socket.destroy());
    socket.once("close", () => {
      const observed = this.retryObserverSubmissions.get(socket);
      if (observed) {
        this.retryObserverSubmissions.delete(socket);
        const index = observed.observers.findIndex(
          (entry, idx) => idx > 0 && entry.socket === socket,
        );
        if (index > 0) {
          observed.observers.splice(index, 1);
        }
      }
      this.outputs.delete(socket);
      this.sockets.delete(socket);
      this.taskSockets.delete(socket);
      this.drainingSockets.delete(socket);
    });

    let handled = false;

    const processLine = (line: string): void => {
      if (handled) {
        return;
      }
      handled = true;

      const request = this.parseRequestLine(socket, line);
      if (
        !request ||
        this.rejectClosedOwner(socket, request) ||
        this.rejectStaleOwnerGeneration(socket, request)
      ) {
        return;
      }
      if (this.handleControlQueueRequest(socket, request)) {
        return;
      }
      if (request.type !== "submit_prompt") {
        this.failRequest(
          socket,
          request.requestId,
          "Invalid queue request",
          "QUEUE_REQUEST_INVALID",
        );
        return;
      }
      this.enqueuePromptRequest(socket, request);
    };

    const reader = new QueueRequestReader(this.maxRequestBytes, processLine);
    socket.on("data", (chunk: string) => {
      if (!reader.push(chunk)) {
        socket.destroy();
      }
    });

    socket.on("error", () => {
      // no-op: queue processing continues even if client disconnects
    });
  }
}
