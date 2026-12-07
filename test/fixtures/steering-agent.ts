import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  AgentSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type ContentBlock,
  type PromptResponse,
} from "@agentclientprotocol/sdk";

// Steering fixture. Modes: "extension" advertises and handles `_session/steering`
// like claude-agent-acp and codex-acp; "plain" advertises nothing. A turn runs
// until <directory>/release exists or it is cancelled. Every request is logged to
// <directory>/wire.jsonl. <directory>/steer-outcome forces an extension outcome after
// the running turn has finished, as when steering races turn completion.
// <directory>/closed records that the client closed the connection.
const [directory, mode] = process.argv.slice(2);
if (!directory || !mode) {
  throw new Error("Expected directory and mode");
}

type Turn = {
  sessionId: string;
  text: string;
  steer?: string;
  finish: (response: PromptResponse) => void;
  cancelled: boolean;
  released: boolean;
  done?: Promise<void>;
};
let current: Turn | undefined;

function log(entry: Record<string, unknown>): void {
  appendFileSync(path.join(directory, "wire.jsonl"), `${JSON.stringify(entry)}\n`);
}

function textOf(prompt: ContentBlock[]): string {
  return prompt.map((part) => (part.type === "text" ? part.text : "")).join(" ");
}

async function say(sessionId: string, text: string): Promise<void> {
  await connection.sessionUpdate({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });
}

async function runTurn(turn: Turn): Promise<void> {
  await connection.sessionUpdate({
    sessionId: turn.sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "slow-1",
      title: "slow",
      status: "in_progress",
    },
  });
  appendFileSync(path.join(directory, "turns-started"), "x");
  while (!turn.released && !turn.cancelled && !existsSync(path.join(directory, "release"))) {
    await setTimeout(5);
  }
  if (current === turn) {
    current = undefined;
  }
  if (turn.cancelled) {
    log({ event: "turn-cancelled", text: turn.text });
    turn.finish({ stopReason: "cancelled" });
    return;
  }
  await connection.sessionUpdate({
    sessionId: turn.sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "slow-1",
      status: "completed",
      rawOutput: "slow result",
    },
  });
  await say(turn.sessionId, turn.steer ? `steered ${turn.steer}` : `done ${turn.text}`);
  turn.finish({ stopReason: "end_turn" });
}

function startTurn(sessionId: string, text: string, finish: Turn["finish"]): Turn {
  const turn: Turn = { sessionId, text, finish, cancelled: false, released: false };
  current = turn;
  turn.done = runTurn(turn);
  return turn;
}

async function steerWithExtension(params: Record<string, unknown>) {
  const text = textOf(params.prompt as ContentBlock[]);
  const meta = params._meta as { steering?: { idleBehavior?: string } } | undefined;
  log({ method: "_session/steering", text, idleBehavior: meta?.steering?.idleBehavior });
  const forcedPath = path.join(directory, "steer-outcome");
  if (existsSync(forcedPath) && current) {
    const finished = current;
    finished.released = true;
    await finished.done;
  }
  const forced = existsSync(forcedPath) ? readFileSync(forcedPath, "utf8").trim() : undefined;
  if (forced === "startedNewTurn") {
    startTurn(String(params.sessionId), text, () => log({ event: "detached-turn-ended" }));
  }
  if (forced) {
    return { outcome: forced };
  }
  if (!current) {
    return { outcome: "promptRequired", reason: "noRunningTurn" };
  }
  current.steer = text;
  return { outcome: "injected" };
}

const agent: Agent = {
  async initialize() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {},
      ...(mode === "extension" ? { _meta: { steering: { supported: true } } } : {}),
    };
  },
  async authenticate() {
    return {};
  },
  async newSession() {
    return { sessionId: "steering-session" };
  },
  async prompt({ sessionId, prompt }) {
    const text = textOf(prompt);
    log({ method: "session/prompt", text });
    if (current) {
      throw RequestError.invalidRequest(undefined, "turn already running");
    }
    return await new Promise<PromptResponse>((resolve) => {
      startTurn(sessionId, text, resolve);
    });
  },
  async cancel() {
    log({ method: "session/cancel" });
    const turn = current;
    // Cancellation takes effect a little later, as with a real agent.
    await setTimeout(150);
    if (turn) {
      turn.cancelled = true;
    }
  },
  async extMethod(method, params) {
    if (mode !== "extension" || method.replace(/^_/u, "") !== "session/steering") {
      throw RequestError.methodNotFound(method);
    }
    return await steerWithExtension(params);
  },
};

const input = new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on("data", (chunk: Buffer) => controller.enqueue(chunk));
    process.stdin.once("end", () => {
      appendFileSync(path.join(directory, "closed"), "x");
      controller.close();
    });
  },
});
const output = new WritableStream<Uint8Array>({
  write(chunk) {
    return new Promise<void>((resolve, reject) => {
      process.stdout.write(chunk, (error) => (error ? reject(error) : resolve()));
    });
  },
});
const connection = new AgentSideConnection(() => agent, ndJsonStream(output, input));
await connection.closed;
