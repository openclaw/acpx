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
  SessionTokenUsage,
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

export type OrderedTurn = {
  promptsSent: number;
  events: Array<
    | { promptNumber: number; promptMessageId: string | undefined; response: PromptResponse }
    | { promptNumber: number; notificationUsage: SessionTokenUsage }
  >;
};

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
  ordered: boolean,
): Promise<void> {
  if (ordered && stopReason === "end_turn" && client.flushSessionUpdates) {
    await client.flushSessionUpdates();
    return;
  }
  await drainLateUpdates(client);
}

export async function runPromptTurn(params: {
  client: PromptTurnClient;
  /** Shared by the prompts in one turn when the host guarantees ordered updates. */
  orderedTurn?: OrderedTurn;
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
  let acceptingResponse = true;
  const { orderedTurn } = params;
  let promptNumber = 0;
  // User-provided request IDs may be empty or repeated. Count only writes
  // accepted by the transport, never a steer rejected before submission.
  const onWritten = orderedTurn
    ? () => {
        promptNumber = ++orderedTurn.promptsSent;
        return params.onPromptRequestWritten?.();
      }
    : params.onPromptRequestWritten;
  const recordUsage = (response: PromptResponse) => {
    if (!orderedTurn) {
      recordPromptResponseUsage(params.conversation, response.usage, params.promptMessageId);
    }
  };
  const lifetime = new AbortController();
  try {
    const promptPromise = params.client.prompt(
      params.sessionId,
      params.prompt,
      onWritten,
      params.onElicitation,
      params.onPermissionRequest,
      promptRequestAuthority(lifetime, params.authority),
      { steer: params.steer === true },
    );
    void promptPromise.then(
      (response) => {
        settledResponse = response;
        // A cancelled prompt can still be draining when a later steer completes.
        if (acceptingResponse) {
          orderedTurn?.events.push({
            promptNumber,
            promptMessageId: params.promptMessageId,
            response,
          });
        }
      },
      () => {},
    );
    await params.onPromptStarted?.();
    const response = await withTimeout(promptPromise, params.timeoutMs);
    await flushPromptUpdates(params.client, response.stopReason, Boolean(orderedTurn));
    recordUsage(response);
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
      recordUsage(settledResponse);
      return {
        stopReason: settledResponse.stopReason,
        source: "session",
        ...responseMetaField(settledResponse._meta),
      };
    }

    throw error;
  } finally {
    acceptingResponse = false;
    releasePromptRequests(lifetime, params.releaseRequestsAfter);
  }
}
