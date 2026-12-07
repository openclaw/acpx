import {
  assertControlAuthority,
  TimeoutError,
  withTimeout,
  type AcpControlAuthority,
} from "../../async-control.js";
import type { PromptInput } from "../../prompt-content.js";
import { recordPromptSubmission } from "../../session/conversation-model.js";
import type { SessionConversation } from "../../types.js";
import type { AcpRuntimeSteerInput, AcpRuntimeSteerResult } from "../public/contract.js";
import { AcpRuntimeError } from "../public/errors.js";
import { toPromptInput } from "./turn.js";

type SteerRejection = Extract<AcpRuntimeSteerResult, { status: "rejected" }>["reason"];

type SteeringClient = {
  hasActivePrompt(sessionId?: string): boolean;
  isSessionCancelling(sessionId: string): boolean;
  supportsSessionSteering(): boolean;
  steerSession(
    sessionId: string,
    prompt: PromptInput | string,
    authority?: AcpControlAuthority,
  ): Promise<string | undefined>;
  cancel(sessionId: string): Promise<void>;
};

/** The running prompt a steer joins, with the turn's own authority. */
export type RuntimeSteerTarget = {
  client: SteeringClient;
  sessionId: string;
  conversation: SessionConversation;
  authority: AcpControlAuthority;
};

/** How long an agent may take to acknowledge `_session/steering`. */
export const STEER_ANSWER_TIMEOUT_MS = 30_000;

function rejected(reason: SteerRejection): AcpRuntimeSteerResult {
  return { status: "rejected", reason };
}

function unconfirmed(problem: string, cause?: unknown): AcpRuntimeError {
  return new AcpRuntimeError(
    "ACP_TURN_FAILED",
    `${problem}, so delivery is unconfirmed. Await or cancel this turn before sending ` +
      "another prompt; sending the input again may duplicate it.",
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Steering for one runtime turn. It accepts input only while the turn's prompt
 * runs at the agent, and the turn ends only after every steer request it sent
 * has been answered or has timed out.
 */
export class RuntimeTurnSteering {
  private target?: RuntimeSteerTarget;
  private running = false;
  private retire = false;
  private readonly pending: Promise<unknown>[] = [];

  constructor(private readonly answerTimeoutMs = STEER_ANSWER_TIMEOUT_MS) {}

  /** Called when the turn's prompt request was written to the agent. */
  start(target: RuntimeSteerTarget): void {
    this.target = target;
    this.running = true;
  }

  /**
   * True when a steer may have left agent work that no prompt owns (an adapter
   * started a new turn, or the outcome is unknown). The turn then closes its
   * connection instead of returning it to the pool, which stops that work.
   */
  get retiresConnection(): boolean {
    return this.retire;
  }

  async steer(input: AcpRuntimeSteerInput): Promise<AcpRuntimeSteerResult> {
    const prompt = toPromptInput(input.text, input.attachments);
    const target = this.target;
    if (!target) {
      return rejected("not_running");
    }
    const rejection = this.rejection(target);
    if (rejection) {
      return rejected(rejection);
    }
    // A revoked turn steers nothing; the client checks again when it dispatches.
    assertControlAuthority(target.authority);
    // No await until the request is queued: the checks above still hold when it is dispatched.
    const answer = this.steerWithExtension(target, prompt);
    this.pending.push(answer.catch(() => {}));
    return await answer;
  }

  /** Waits for the turn's prompt, then for every steer answer; returns the prompt's result. */
  async finish<T>(main: Promise<T>): Promise<T> {
    try {
      return await main;
    } finally {
      // Set before the wait: no steer is admitted once the prompt has ended.
      this.running = false;
      await Promise.all(this.pending);
    }
  }

  private rejection(target: RuntimeSteerTarget): SteerRejection | undefined {
    if (!target.client.supportsSessionSteering()) {
      return "unsupported";
    }
    if (!this.running || !target.client.hasActivePrompt(target.sessionId)) {
      return "not_running";
    }
    return target.client.isSessionCancelling(target.sessionId) ? "cancelling" : undefined;
  }

  private async steerWithExtension(
    target: RuntimeSteerTarget,
    prompt: PromptInput | string,
  ): Promise<AcpRuntimeSteerResult> {
    const outcome = await this.askAgent(target, prompt);
    if (outcome === "injected") {
      recordPromptSubmission(target.conversation, prompt);
      return { status: "injected" };
    }
    if (outcome === "promptRequired") {
      return rejected("not_running");
    }
    // Any other answer may have started agent work this turn does not own: close
    // the connection at turn end so none of it reaches a later turn.
    this.retire = true;
    if (outcome === "startedNewTurn") {
      // An adapter that ignores idleBehavior started a turn: stop it now.
      await target.client.cancel(target.sessionId);
      return rejected("not_running");
    }
    throw unconfirmed(`Agent answered the steering request with ${outcome ?? "no outcome"}`);
  }

  private async askAgent(
    target: RuntimeSteerTarget,
    prompt: PromptInput | string,
  ): Promise<string | undefined> {
    try {
      return await withTimeout(
        target.client.steerSession(target.sessionId, prompt, target.authority),
        this.answerTimeoutMs,
      );
    } catch (error) {
      if (!(error instanceof TimeoutError)) {
        throw error;
      }
      this.retire = true;
      throw unconfirmed(
        `Agent did not answer the steering request within ${this.answerTimeoutMs}ms`,
        error,
      );
    }
  }
}
