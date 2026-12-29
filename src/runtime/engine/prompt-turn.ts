import {
  assertControlAuthority,
  TimeoutError,
  withTimeout,
  type AcpControlAuthority,
} from "../../async-control.js";
import { recordPromptResponseUsage } from "../../session/conversation-model.js";
import type {
  AcpElicitationHandler,
  AcpPermissionHandler,
  PromptInput,
  RunPromptResult,
  SessionConversation,
} from "../../types.js";

const SESSION_REPLY_IDLE_MS = 1_000;
const SESSION_REPLY_DRAIN_TIMEOUT_MS = 5_000;

function responseMetaField(meta: Record<string, unknown> | null | undefined): {
  _meta?: Record<string, unknown> | null;
} {
  return meta === undefined ? {} : { _meta: meta };
}

type PromptTurnClient = {
  prompt: (
    sessionId: string,
    prompt: PromptInput | string,
    onRequestWritten?: () => Promise<void> | void,
    onElicitation?: AcpElicitationHandler,
    onPermissionRequest?: AcpPermissionHandler,
    authority?: AcpControlAuthority,
    options?: { steer?: boolean },
  ) => Promise<{
    stopReason: RunPromptResult["stopReason"];
    usage?: unknown;
    _meta?: Record<string, unknown> | null;
  }>;
  flushSessionUpdates?: () => Promise<void>;
  waitForSessionUpdatesIdle?: (options?: { idleMs?: number; timeoutMs?: number }) => Promise<void>;
};

type PromptResponse = Awaited<ReturnType<PromptTurnClient["prompt"]>>;

function recoveredSessionResult(
  response: PromptResponse,
  conversation: SessionConversation,
  promptMessageId: string,
): {
  stopReason: PromptResponse["stopReason"];
  source: "session";
  _meta?: Record<string, unknown> | null;
} {
  recordPromptResponseUsage(conversation, response.usage, promptMessageId);
  return {
    stopReason: response.stopReason,
    source: "session",
    ...responseMetaField(response._meta),
  };
}

function abortTimedOutRequests(error: unknown, lifetime: AbortController): void {
  if (error instanceof TimeoutError) {
    lifetime.abort(error);
  }
}

function promptRequestAuthority(
  lifetime: AbortController,
  authority?: AcpControlAuthority,
): AcpControlAuthority {
  return {
    signal: authority?.signal
      ? AbortSignal.any([authority.signal, lifetime.signal])
      : lifetime.signal,
    assertActive: () => assertControlAuthority(authority),
  };
}

function releasePromptRequests(
  lifetime: AbortController,
  releaseAfter: (() => Promise<unknown> | undefined) | undefined,
): void {
  const release = () => lifetime.abort();
  const pending = releaseAfter?.();
  if (pending) {
    void pending.then(release, release);
  } else {
    release();
  }
}

async function drainLateUpdates(client: PromptTurnClient): Promise<void> {
  await client
    .waitForSessionUpdatesIdle?.({
      idleMs: SESSION_REPLY_IDLE_MS,
      timeoutMs: SESSION_REPLY_DRAIN_TIMEOUT_MS,
    })
    .catch(() => {
      // A late-update timeout must not replace the original reply or prompt error.
    });
}

async function flushPromptUpdates(
  client: PromptTurnClient,
  stopReason: PromptResponse["stopReason"],
  ordered: boolean | undefined,
): Promise<void> {
  if (ordered && stopReason === "end_turn" && client.flushSessionUpdates) {
    await client.flushSessionUpdates();
    return;
  }
  await drainLateUpdates(client);
}

export async function runPromptTurn(params: {
  client: PromptTurnClient;
  orderedUpdates?: boolean;
  sessionId: string;
  prompt: PromptInput | string;
  timeoutMs?: number;
  conversation: SessionConversation;
  promptMessageId?: string;
  onPromptRequestWritten?: () => Promise<void> | void;
  onPromptStarted?: () => Promise<void> | void;
  onElicitation?: AcpElicitationHandler;
  onPermissionRequest?: AcpPermissionHandler;
  authority?: AcpControlAuthority;
  steer?: boolean;
  /** Keeps this prompt's open requests alive until the returned work settles. */
  releaseRequestsAfter?: () => Promise<unknown> | undefined;
}): Promise<{
  stopReason: RunPromptResult["stopReason"];
  source: "rpc" | "session";
  _meta?: Record<string, unknown> | null;
}> {
  let settledResponse: PromptResponse | undefined;
  const lifetime = new AbortController();
  try {
    const promptPromise = params.client.prompt(
      params.sessionId,
      params.prompt,
      params.onPromptRequestWritten,
      params.onElicitation,
      params.onPermissionRequest,
      promptRequestAuthority(lifetime, params.authority),
      { steer: params.steer === true },
    );
    void promptPromise.then(
      (response) => {
        settledResponse = response;
      },
      () => {},
    );
    await params.onPromptStarted?.();
    const response = await withTimeout(promptPromise, params.timeoutMs);
    await flushPromptUpdates(params.client, response.stopReason, params.orderedUpdates);
    recordPromptResponseUsage(params.conversation, response.usage, params.promptMessageId);
    return {
      stopReason: response.stopReason,
      source: "rpc",
      ...responseMetaField(response._meta),
    };
  } catch (error) {
    abortTimedOutRequests(error, lifetime);
    if (!(error instanceof TimeoutError) || !params.promptMessageId) {
      throw error;
    }

    await drainLateUpdates(params.client);

    if (settledResponse) {
      return recoveredSessionResult(settledResponse, params.conversation, params.promptMessageId);
    }

    throw error;
  } finally {
    releasePromptRequests(lifetime, params.releaseRequestsAfter);
  }
}
