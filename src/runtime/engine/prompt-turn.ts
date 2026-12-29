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

export type PromptOutcome = Pick<PromptResponse, "stopReason" | "_meta">;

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
  /** Observe the response in arrival order, before concurrent prompts finish draining. */
  onResponse?: (response: PromptOutcome) => void;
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
  const recordResponse = (response: PromptResponse) => {
    recordPromptResponseUsage(params.conversation, response.usage, params.promptMessageId);
    params.onResponse?.(response);
  };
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
    const observed = promptPromise.then((response) => {
      if (acceptingResponse) {
        // A cancelled prompt can still be draining when a later steer completes.
        if (params.orderedUpdates) {
          recordResponse(response);
        }
        settledResponse = response;
      }
      return response;
    });
    // The request can fail before the caller finishes its startup hook.
    void observed.catch(() => {});
    await params.onPromptStarted?.();
    const response = await withTimeout(observed, params.timeoutMs);
    await flushPromptUpdates(params.client, response.stopReason, params.orderedUpdates);
    if (!params.orderedUpdates) {
      recordResponse(response);
    }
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
      if (!params.orderedUpdates) {
        recordResponse(settledResponse);
      }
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
