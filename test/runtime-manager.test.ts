import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk/unstable";
import type { SessionModelState } from "../src/acp/model-support.js";
import { TimeoutError } from "../src/async-control.js";
import { AcpxOperationalError } from "../src/errors.js";
import { createAgentRegistry, createFileSessionStore } from "../src/runtime.js";
import { AcpRuntimeManager } from "../src/runtime/engine/manager.js";
import {
  type SystemPromptOption,
  mergeSessionOptions,
  persistSessionOptions,
  sessionOptionsFromRecord,
} from "../src/runtime/engine/session-options.js";
import { createDeferred } from "../src/runtime/engine/turn.js";
import type {
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeOptions,
  AcpSessionRecord,
  AcpRuntimeTurn,
  AcpRuntimeTurnResult,
} from "../src/runtime/public/contract.js";
import {
  createRuntimeOptions,
  InMemorySessionStore,
  makeSessionRecord,
  withTempDir,
} from "./runtime-test-helpers.js";

type FakeClientHandlers = {
  onSessionUpdate?: (notification: Record<string, unknown>) => void;
  onClientOperation?: (operation: Record<string, unknown>) => void;
};

type FakeClient = {
  initializeResult?: {
    protocolVersion?: number;
    agentCapabilities?: Record<string, unknown>;
  };
  start: () => Promise<void>;
  close: () => Promise<void>;
  createSession: (cwd: string) => Promise<{
    sessionId: string;
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
  }>;
  loadSession: (
    sessionId: string,
    cwd: string,
  ) => Promise<{
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
  }>;
  hasReusableSession: (sessionId: string) => boolean;
  supportsLoadSession: () => boolean;
  supportsResumeSession?: () => boolean;
  resumeSession?: (
    sessionId: string,
    cwd: string,
  ) => Promise<{
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
  }>;
  supportsCloseSession?: () => boolean;
  loadSessionWithOptions: (
    sessionId: string,
    cwd: string,
    options: { suppressReplayUpdates: boolean },
  ) => Promise<{ agentSessionId?: string }>;
  getAgentLifecycleSnapshot: () => {
    pid?: number;
    startedAt?: string;
    running: boolean;
    lastExit?: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      exitedAt: string;
      reason: string;
    };
  };
  prompt: (
    sessionId: string,
    input: unknown,
    onRequestWritten?: () => Promise<void> | void,
  ) => Promise<{
    stopReason: string;
    usage?: Record<string, unknown>;
    _meta?: Record<string, unknown> | null;
  }>;
  closeSession?: (sessionId: string) => Promise<void>;
  waitForSessionUpdatesIdle?: (options?: { idleMs?: number; timeoutMs?: number }) => Promise<void>;
  requestCancelActivePrompt: () => Promise<boolean>;
  hasActivePrompt: () => boolean;
  setSessionMode: (sessionId: string, modeId: string) => Promise<void>;
  setSessionModel?: (sessionId: string, modelId: string) => Promise<void>;
  setSessionConfigOption: (
    sessionId: string,
    configId: string,
    value: string,
  ) => Promise<SetSessionConfigOptionResponse | void>;
  clearEventHandlers: () => void;
  setEventHandlers: (handlers: FakeClientHandlers) => void;
};

function createHandle(sessionKey: string, acpxRecordId = sessionKey): AcpRuntimeHandle {
  return {
    sessionKey,
    backend: "acpx",
    runtimeSessionName: sessionKey,
    acpxRecordId,
  };
}

async function collectEvents(iterable: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const events: AcpRuntimeEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

async function collectTurn(turn: AcpRuntimeTurn): Promise<{
  events: AcpRuntimeEvent[];
  result: AcpRuntimeTurnResult;
}> {
  const [events, result] = await Promise.all([collectEvents(turn.events), turn.result]);
  return { events, result };
}

test("AcpRuntimeManager reuses compatible records without spawning a new client", async () => {
  const existing = makeSessionRecord({
    acpxRecordId: "session-key",
    acpSessionId: "sid-1",
    agentCommand: "codex --acp",
    cwd: "/workspace",
    closed: true,
    closedAt: "2026-01-01T00:05:00.000Z",
  });
  const store = new InMemorySessionStore([existing]);
  let constructed = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        constructed += 1;
        throw new Error("clientFactory should not be called");
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "session-key",
    agent: "codex",
    mode: "persistent",
    cwd: "/workspace",
  });

  assert.equal(constructed, 0);
  assert.equal(record.acpSessionId, "sid-1");
  assert.equal(record.closed, false);
  assert.equal(store.savedRecordIds.length, 1);
});

test("AcpRuntimeManager closes an incompatible persistent owner before replacing its record", async () => {
  const store = new InMemorySessionStore();
  let factoryCalls = 0;
  let firstClientClosed = false;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        factoryCalls += 1;
        const sessionId = `persistent-${factoryCalls}`;
        return {
          start: async () => {},
          close: async () => {
            if (sessionId === "persistent-1") {
              firstClientClosed = true;
            }
          },
          createSession: async () => {
            if (sessionId === "persistent-2") {
              assert.equal(firstClientClosed, true);
            }
            return { sessionId };
          },
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  await manager.ensureSession({
    sessionKey: "replace-persistent",
    agent: "codex",
    mode: "persistent",
    cwd: "/workspace",
  });
  const replacement = await manager.ensureSession({
    sessionKey: "replace-persistent",
    agent: "codex",
    mode: "persistent",
    cwd: "/other-workspace",
  });

  assert.equal(replacement.acpSessionId, "persistent-2");
  assert.equal(factoryCalls, 2);
  await manager.close(createHandle("replace-persistent"));
});

test("AcpRuntimeManager creates and resumes sessions through the client", async () => {
  const store = new InMemorySessionStore();
  const agentProcessEnv = { ACPX_TEST_RUNTIME_OVERLAY: "runtime-only" };
  const agentProcessEnvAllow = ["ACPX_TEST_ALLOWED"];
  const agentProcessEnvBlock = ["ACPX_TEST_HOST_TOKEN"];
  const permissionPolicy = {
    autoApprove: ["read"],
    escalate: ["execute"],
    defaultAction: "deny" as const,
  };
  const lifecycle = {
    pid: 456,
    startedAt: "2026-01-01T00:00:00.000Z",
    running: true,
  };
  const createClient = (): FakeClient => ({
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
    },
    start: async () => {},
    close: async () => {},
    createSession: async (cwd) => {
      assert.equal(cwd, path.resolve("/workspace"));
      return {
        sessionId: "new-session",
        agentSessionId: "agent-session",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "ask",
            options: [{ value: "ask", name: "Ask" }],
          },
        ],
      };
    },
    loadSession: async () => {
      throw new Error("loadSession should not be called");
    },
    resumeSession: async (sessionId, cwd) => {
      assert.equal(sessionId, "resume-session");
      assert.equal(cwd, path.resolve("/workspace"));
      return {
        agentSessionId: "resumed-agent",
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "fast",
            options: [{ value: "fast", name: "Fast" }],
          },
        ],
      };
    },
    hasReusableSession: () => false,
    supportsLoadSession: () => true,
    supportsResumeSession: () => true,
    loadSessionWithOptions: async () => ({ agentSessionId: "runtime-session" }),
    getAgentLifecycleSnapshot: () => lifecycle,
    prompt: async () => ({ stopReason: "end_turn" }),
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {},
    setEventHandlers: () => {},
  });
  const constructedOptions: Array<Record<string, unknown>> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({
      cwd: "/workspace",
      sessionStore: store,
      permissionPolicy,
      agentProcessEnv,
      agentProcessEnvAllow,
      agentProcessEnvBlock,
    }),
    {
      clientFactory: (options) => {
        constructedOptions.push(options);
        return createClient() as never;
      },
    },
  );

  const created = await manager.ensureSession({
    sessionKey: "created-session",
    agent: "codex",
    mode: "persistent",
  });
  assert.equal(created.acpSessionId, "new-session");
  assert.equal(created.acpx?.session_origin, "new");
  assert.equal(created.agentSessionId, "agent-session");
  assert.equal(created.protocolVersion, 1);
  assert.deepEqual(
    created.acpx?.config_options?.map((option) => option.id),
    ["mode"],
  );
  assert.equal(created.eventLog.segment_count > 0, true);
  assert.match(created.eventLog.active_path, /created-session/);

  const resumed = await manager.ensureSession({
    sessionKey: "resumed-session",
    agent: "codex",
    mode: "persistent",
    resumeSessionId: "resume-session",
  });
  assert.equal(resumed.acpSessionId, "resume-session");
  assert.equal(resumed.acpx?.session_origin, "resume");
  assert.equal(resumed.agentSessionId, "resumed-agent");
  assert.deepEqual(
    resumed.acpx?.config_options?.map((option) => option.id),
    ["model"],
  );
  assert.equal(constructedOptions.length, 2);
  assert.deepEqual(
    constructedOptions.map((options) => options.agentProcessEnv),
    [agentProcessEnv, agentProcessEnv],
  );
  assert.deepEqual(
    constructedOptions.map((options) => [
      options.agentProcessEnvAllow,
      options.agentProcessEnvBlock,
    ]),
    [
      [agentProcessEnvAllow, agentProcessEnvBlock],
      [agentProcessEnvAllow, agentProcessEnvBlock],
    ],
  );
  assert.equal(JSON.stringify(created).includes("runtime-only"), false);
  assert.equal(JSON.stringify(resumed).includes("runtime-only"), false);
  assert.deepEqual(
    constructedOptions.map((options) => options.permissionPolicy),
    [permissionPolicy, permissionPolicy],
  );
  assert.deepEqual(
    constructedOptions.map((options) => options.processLaunchScope),
    [
      { kind: "runtime-session", sessionKey: "created-session" },
      { kind: "runtime-session", sessionKey: "resumed-session" },
    ],
  );
});

type PendingOneShotOptions = Parameters<AcpRuntimeManager["ensureSession"]>[0]["sessionOptions"];

const pendingOneShotOptionCases: Array<{
  label: string;
  first?: PendingOneShotOptions;
  second?: PendingOneShotOptions;
  reuse: boolean;
}> = [
  { label: "omitted options", reuse: true },
  { label: "omitted versus whitespace replacement", second: { systemPrompt: " " }, reuse: false },
  {
    label: "omitted versus whitespace append",
    second: { systemPrompt: { append: " " } },
    reuse: false,
  },
  {
    label: "omitted versus own proto env key",
    second: { env: Object.fromEntries([["__proto__", "SYNTHETIC_PROTO"]]) },
    reuse: false,
  },
  { label: "empty options", first: {}, second: {}, reuse: true },
  { label: "empty environment", first: { env: {} }, second: { env: {} }, reuse: true },
  {
    label: "explicit undefined beside an empty tool list",
    first: { allowedTools: [], maxTurns: undefined },
    second: { allowedTools: [], maxTurns: undefined },
    reuse: true,
  },
  {
    label: "explicit empty tool list",
    first: { allowedTools: [] },
    second: { allowedTools: [] },
    reuse: true,
  },
  { label: "omitted followed by empty options", second: {}, reuse: true },
  {
    label: "matching deny lists",
    first: { disallowedTools: ["Bash"] },
    second: { disallowedTools: ["Bash"] },
    reuse: true,
  },
  {
    label: "omitted deny list versus explicit empty deny list",
    second: { disallowedTools: [] },
    reuse: false,
  },
  {
    label: "deny list versus omitted deny list",
    first: { disallowedTools: ["Bash"] },
    reuse: false,
  },
  {
    label: "omitted tools versus explicit empty tools",
    second: { allowedTools: [] },
    reuse: false,
  },
  { label: "explicit zero turns versus omitted turns", first: { maxTurns: 0 }, reuse: false },
  {
    label: "replacement versus appended system prompt",
    first: { systemPrompt: "Synthetic guidance" },
    second: { systemPrompt: { append: "Synthetic guidance" } },
    reuse: false,
  },
  {
    label: "literal environment whitespace",
    first: { env: { SYNTHETIC_OPTION: "first" } },
    second: { env: { SYNTHETIC_OPTION: " first " } },
    reuse: false,
  },
  {
    label: "literal system-prompt whitespace",
    first: { systemPrompt: "Synthetic guidance" },
    second: { systemPrompt: " Synthetic guidance " },
    reuse: false,
  },
  {
    label: "literal model spelling",
    first: { model: "literal-model" },
    second: { model: " literal-model " },
    reuse: false,
  },
];

for (const scenario of pendingOneShotOptionCases) {
  test(`pending oneshot ownership preserves ${scenario.label}`, async (t) => {
    const store = new InMemorySessionStore();
    let createdSessions = 0;
    let loadSessionCalls = 0;
    let closeCalls = 0;
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () =>
          ({
            initializeResult: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
            start: async () => {},
            close: async () => {
              closeCalls += 1;
            },
            createSession: async () => ({
              sessionId: `new-session-${++createdSessions}`,
              agentSessionId: `agent-session-${createdSessions}`,
              models: {
                currentModelId: "literal-model",
                availableModels: [{ modelId: "literal-model", name: "Synthetic model" }],
              },
            }),
            loadSession: async () => ({ agentSessionId: "unused" }),
            hasReusableSession: () => true,
            supportsLoadSession: () => true,
            supportsResumeSession: () => false,
            loadSessionWithOptions: async () => {
              loadSessionCalls += 1;
              return { agentSessionId: "runtime-session" };
            },
            getAgentLifecycleSnapshot: () => ({ running: true }),
            prompt: async () => ({ stopReason: "end_turn" }),
            requestCancelActivePrompt: async () => false,
            hasActivePrompt: () => false,
            setSessionMode: async () => {},
            setSessionModel: async () => {},
            setSessionConfigOption: async () => {},
            clearEventHandlers: () => {},
            setEventHandlers: () => {},
          }) as never,
      },
    );
    t.after(() => manager.shutdown());

    const [first, second] = await Promise.all([
      manager.ensureSession({
        sessionKey: "oneshot-session",
        agent: "codex",
        mode: "oneshot",
        sessionOptions: scenario.first,
      }),
      manager.ensureSession({
        sessionKey: "oneshot-session",
        agent: "codex",
        mode: "oneshot",
        sessionOptions: scenario.second,
      }),
    ]);
    const initializedCount = scenario.reuse ? 1 : 2;
    assert.equal(first.acpxRecordId === second.acpxRecordId, scenario.reuse);
    assert.equal(first.acpSessionId === second.acpSessionId, scenario.reuse);
    assert.equal(first.name, "oneshot-session");
    assert.equal(second.name, "oneshot-session");
    assert.equal(createdSessions, initializedCount);
    assert.equal(store.records.size, initializedCount);
    assert.equal(closeCalls, 0);

    const turn = manager.startTurn({
      handle: createHandle("oneshot-session", second.acpxRecordId),
      text: "hello",
      mode: "prompt",
      sessionMode: "oneshot",
      requestId: "req-oneshot",
    });
    assert.deepEqual((await collectTurn(turn)).result, {
      status: "completed",
      stopReason: "end_turn",
    });
    assert.equal(loadSessionCalls, 0);
    assert.equal(closeCalls, 1);

    const next = await manager.ensureSession({
      sessionKey: "oneshot-session",
      agent: "codex",
      mode: "oneshot",
      sessionOptions: scenario.second,
    });
    assert.notEqual(
      next.acpxRecordId,
      second.acpxRecordId,
      "a consumed one-shot owner must not be reused",
    );
    assert.equal(createdSessions, initializedCount + 1);
    assert.equal(store.records.size, initializedCount + 1);

    await manager.close(createHandle("oneshot-session", next.acpxRecordId));
    assert.equal(closeCalls, 2);
    if (!scenario.reuse) {
      await manager.close(createHandle("oneshot-session", first.acpxRecordId));
      assert.equal(closeCalls, 3, "a distinct earlier one-shot record keeps its own owner");
    }
  });
}

test("AcpRuntimeManager closes retained oneshot owners on pre-turn exits", async () => {
  const store = new InMemorySessionStore();
  let createdSessions = 0;
  let closeCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: `pre-turn-${++createdSessions}` }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const cancelledRecord = await manager.ensureSession({
    sessionKey: "cancelled-before-turn",
    agent: "codex",
    mode: "oneshot",
  });
  const controller = new AbortController();
  controller.abort();
  const cancelled = manager.startTurn({
    handle: createHandle("cancelled-before-turn", cancelledRecord.acpxRecordId),
    text: "never prompt",
    mode: "prompt",
    sessionMode: "oneshot",
    requestId: "req-cancelled-before-turn",
    signal: controller.signal,
  });
  assert.deepEqual((await collectTurn(cancelled)).result, {
    status: "cancelled",
    stopReason: "cancelled",
  });
  assert.equal(closeCalls, 1);

  const invalidRecord = await manager.ensureSession({
    sessionKey: "invalid-before-turn",
    agent: "codex",
    mode: "oneshot",
  });
  assert.throws(
    () =>
      manager.startTurn({
        handle: createHandle("invalid-before-turn", invalidRecord.acpxRecordId),
        text: "",
        attachments: [{ mediaType: "application/pdf", data: "Zm9v" }],
        mode: "prompt",
        sessionMode: "oneshot",
        requestId: "req-invalid-before-turn",
      }),
    /Unsupported ACP runtime attachment media type/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closeCalls, 2);
});

test("AcpRuntimeManager streams runtime events and saves updated status", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "turn-session",
    acpSessionId: "turn-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { prompt: true },
    },
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "turn-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({
      pid: 999,
      startedAt: "2026-01-01T00:00:00.000Z",
      running: true,
    }),
    prompt: async (sessionId, input) => {
      assert.equal(sessionId, "turn-sid");
      assert.equal(input, "hello");
      handlers.onSessionUpdate?.({
        sessionId: "turn-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        },
      });
      handlers.onClientOperation?.({
        method: "write_file",
        status: "ok",
        summary: "saved notes.md",
      });
      return {
        stopReason: "end_turn",
        _meta: { transport: { model: "gpt-5.6-sol", effort: "xhigh" } },
      };
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("turn-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-1",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, [
    { type: "text_delta", text: "hello", stream: "output", tag: "agent_message_chunk" },
    { type: "status", text: "write_file ok saved notes.md" },
  ]);
  assert.deepEqual(result, {
    status: "completed",
    stopReason: "end_turn",
    _meta: { transport: { model: "gpt-5.6-sol", effort: "xhigh" } },
  });

  const saved = await store.load("turn-session");
  assert.equal(saved?.lastRequestId, "req-1");
  assert.equal(saved?.lastPromptAt != null, true);
  assert.equal(saved?.pid, 999);
  assert.equal(saved?.protocolVersion, 1);
});

test("AcpRuntimeManager surfaces structured plan snapshots through turn events", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "plan-session",
    acpSessionId: "plan-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "plan-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      handlers.onSessionUpdate?.({
        sessionId: "plan-sid",
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "first step", status: "in_progress", priority: "high" },
            { content: "second step", status: "pending", priority: "low" },
          ],
        },
      });
      handlers.onSessionUpdate?.({
        sessionId: "plan-sid",
        update: { sessionUpdate: "plan", entries: [] },
      });
      return { stopReason: "end_turn" };
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("plan-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-plan",
  });
  const { events } = await collectTurn(turn);

  assert.deepEqual(events, [
    {
      type: "status",
      text: "plan: first step",
      tag: "plan",
      entries: [
        { content: "first step", status: "in_progress", priority: "high" },
        { content: "second step", status: "pending", priority: "low" },
      ],
    },
    { type: "status", text: "plan updated", tag: "plan", entries: [] },
  ]);
});

test("AcpRuntimeManager resolves promptStarted while the submitted prompt is pending", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "prompt-started-session",
    acpSessionId: "prompt-started-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const promptResponse = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async (
            _sessionId: string,
            _input: unknown,
            onRequestWritten?: () => Promise<void> | void,
          ) => {
            await onRequestWritten?.();
            return await promptResponse;
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("prompt-started-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-prompt-started",
  });

  await turn.promptStarted;
  resolvePrompt({ stopReason: "end_turn" });
  assert.deepEqual(await turn.result, { status: "completed", stopReason: "end_turn" });
});

test("AcpRuntimeManager rejects promptStarted when the turn fails before submission", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "prompt-not-started-session",
    acpSessionId: "prompt-not-started-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {
            throw new Error("connect failed");
          },
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: false }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("prompt-not-started-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-prompt-not-started",
  });

  await assert.rejects(turn.promptStarted, /connect failed/);
  assert.equal((await turn.result).status, "failed");
});

test("AcpRuntimeManager rejects promptStarted when the prompt transport write fails", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "prompt-write-failed-session",
    acpSessionId: "prompt-write-failed-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => {
            throw new Error("transport write failed");
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("prompt-write-failed-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-prompt-write-failed",
  });

  await assert.rejects(turn.promptStarted, /transport write failed/);
  assert.equal((await turn.result).status, "failed");
});

test("AcpRuntimeManager preserves retained ownership when turn preparation persistence fails", async () => {
  class FailNextSaveStore extends InMemorySessionStore {
    failNextSave = false;

    override async save(record: AcpSessionRecord): Promise<void> {
      if (this.failNextSave) {
        this.failNextSave = false;
        throw new Error("prepare save failed");
      }
      await super.save(record);
    }
  }

  const store = new FailNextSaveStore();
  let closeCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: "prepare-failure-sid" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );
  const record = await manager.ensureSession({
    sessionKey: "prepare-failure",
    agent: "codex",
    mode: "oneshot",
  });
  const handle = createHandle("prepare-failure", record.acpxRecordId);
  store.failNextSave = true;

  const result = await collectTurn(
    manager.startTurn({
      handle,
      text: "hello",
      mode: "prompt",
      sessionMode: "oneshot",
      requestId: "req-prepare-failure",
    }),
  );
  assert.equal(result.result.status, "failed");
  assert.equal(closeCalls, 0);

  await manager.close(handle);
  assert.equal(closeCalls, 1);
});

test("AcpRuntimeManager rejects promptStarted when cancelled before submission", async () => {
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: new InMemorySessionStore() }),
  );
  const controller = new AbortController();
  controller.abort();

  const turn = manager.startTurn({
    handle: createHandle("prompt-cancelled-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-prompt-cancelled",
    signal: controller.signal,
  });

  await assert.rejects(turn.promptStarted, /cancelled before prompt submission/);
  assert.deepEqual(await turn.result, { status: "cancelled", stopReason: "cancelled" });
});

test("AcpRuntimeManager keeps promptStarted resolved when submission later fails", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "prompt-failed-session",
    acpSessionId: "prompt-failed-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async (
            _sessionId: string,
            _input: unknown,
            onRequestWritten?: () => Promise<void> | void,
          ) => {
            await onRequestWritten?.();
            throw new Error("prompt failed after submission");
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("prompt-failed-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-prompt-failed",
  });

  await turn.promptStarted;
  const result = await turn.result;
  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.match(result.error.message, /prompt failed after submission/);
  }
});

test("AcpRuntimeManager persists prompt response usage and surfaces it in status", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "response-usage-session",
    acpSessionId: "response-usage-sid",
    agentCommand: "claude --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { prompt: true },
    },
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "response-usage-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async (sessionId) => {
      assert.equal(sessionId, "response-usage-sid");
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 8,
          outputTokens: 1317,
          cachedReadTokens: 68370,
          cachedWriteTokens: 15156,
          thoughtTokens: 42,
          totalTokens: 84893,
        },
      };
    },
    waitForSessionUpdatesIdle: async () => {
      handlers.onSessionUpdate?.({
        sessionId: "response-usage-sid",
        update: {
          sessionUpdate: "usage_update",
          used: 84,
          size: 1000,
        },
      });
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("response-usage-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-response-usage",
  });
  const { result } = await collectTurn(turn);

  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  const saved = await store.load("response-usage-session");
  assert.ok(saved);
  const userMessage = saved.messages.find(
    (message) => typeof message === "object" && "User" in message,
  );
  assert.ok(typeof userMessage === "object" && userMessage !== null && "User" in userMessage);
  assert.equal(userMessage.User.id, "req-response-usage");

  assert.deepEqual(saved.cumulative_token_usage, {
    input_tokens: 8,
    output_tokens: 1317,
    cache_read_input_tokens: 68370,
    cache_creation_input_tokens: 15156,
    thought_tokens: 42,
    total_tokens: 84893,
  });
  assert.deepEqual(saved.request_token_usage["req-response-usage"], saved.cumulative_token_usage);

  const status = await manager.getStatus(createHandle("response-usage-session"));
  assert.deepEqual(status.usage, {
    cumulative: {
      inputTokens: 8,
      outputTokens: 1317,
      cachedReadTokens: 68370,
      cachedWriteTokens: 15156,
      thoughtTokens: 42,
      totalTokens: 84893,
    },
    perRequest: {
      "req-response-usage": {
        inputTokens: 8,
        outputTokens: 1317,
        cachedReadTokens: 68370,
        cachedWriteTokens: 15156,
        thoughtTokens: 42,
        totalTokens: 84893,
      },
    },
  });
});

test("AcpRuntimeManager restores persisted session env when reconnecting startTurn", async () => {
  const permissionPolicy = {
    autoDeny: ["execute"],
    defaultAction: "approve" as const,
  };
  const record = makeSessionRecord({
    acpxRecordId: "turn-env-session",
    acpSessionId: "turn-env-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
    acpx: {
      session_options: {
        env: {
          GIT_AUTHOR_EMAIL: "turn-env@example.local",
        },
      },
    },
  });
  const store = new InMemorySessionStore([record]);
  const factoryCalls: unknown[] = [];
  const client: FakeClient = {
    initializeResult: { protocolVersion: 1, agentCapabilities: { prompt: true } },
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: () => false,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "turn-env-agent" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async (sessionId) => {
      assert.equal(sessionId, "turn-env-sid");
      return { stopReason: "end_turn" };
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {},
    setEventHandlers: () => {},
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store, permissionPolicy }),
    {
      clientFactory: (options) => {
        factoryCalls.push(options);
        return client as never;
      },
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("turn-env-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-env",
  });
  const { result } = await collectTurn(turn);

  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.deepEqual((factoryCalls[0] as { sessionOptions?: unknown }).sessionOptions, {
    env: {
      GIT_AUTHOR_EMAIL: "turn-env@example.local",
    },
  });
  assert.deepEqual(
    (factoryCalls[0] as { permissionPolicy?: unknown }).permissionPolicy,
    permissionPolicy,
  );
});

test("AcpRuntimeManager keeps reusable persistent clients pooled across turns and closes them on runtime close", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "pooled-persistent-session",
    acpSessionId: "pooled-sid",
    agentCommand: "gemini --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let factoryCalls = 0;
  let closeCalls = 0;
  let promptCalls = 0;
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { prompt: true },
    },
    start: async () => {},
    close: async () => {
      closeCalls += 1;
    },
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "pooled-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "pooled-agent" }),
    getAgentLifecycleSnapshot: () => ({
      pid: 104_981,
      startedAt: "2026-01-01T00:00:00.000Z",
      running: true,
    }),
    prompt: async (sessionId) => {
      promptCalls += 1;
      assert.equal(sessionId, "pooled-sid");
      handlers.onSessionUpdate?.({
        sessionId: "pooled-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `turn ${promptCalls}` },
        },
      });
      return { stopReason: "end_turn" };
    },
    waitForSessionUpdatesIdle: async () => {},
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        factoryCalls += 1;
        return client as never;
      },
    },
  );

  const firstEvents = await collectEvents(
    manager.runTurn({
      handle: createHandle("pooled-persistent-session"),
      text: "first",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-pooled-1",
    }),
  );
  const secondEvents = await collectEvents(
    manager.runTurn({
      handle: createHandle("pooled-persistent-session"),
      text: "second",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-pooled-2",
    }),
  );

  assert.equal(factoryCalls, 1);
  assert.equal(promptCalls, 2);
  assert.equal(closeCalls, 0);
  assert.deepEqual(firstEvents, [
    { type: "text_delta", text: "turn 1", stream: "output", tag: "agent_message_chunk" },
    { type: "done", stopReason: "end_turn" },
  ]);
  assert.deepEqual(secondEvents, [
    { type: "text_delta", text: "turn 2", stream: "output", tag: "agent_message_chunk" },
    { type: "done", stopReason: "end_turn" },
  ]);

  await manager.close(createHandle("pooled-persistent-session"));

  assert.equal(closeCalls, 1);
  const closed = await store.load("pooled-persistent-session");
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");
});

test("AcpRuntimeManager runTurn remains a compatibility adapter over startTurn", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "legacy-turn-session",
    acpSessionId: "legacy-turn-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "legacy-turn-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      handlers.onSessionUpdate?.({
        sessionId: "legacy-turn-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "legacy" },
        },
      });
      return { stopReason: "end_turn" };
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const events = await collectEvents(
    manager.runTurn({
      handle: createHandle("legacy-turn-session"),
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-legacy",
    }),
  );

  assert.deepEqual(events, [
    { type: "text_delta", text: "legacy", stream: "output", tag: "agent_message_chunk" },
    { type: "done", stopReason: "end_turn" },
  ]);
});

test("AcpRuntimeManager retains a reusable persistent client across turns", async () => {
  const store = new InMemorySessionStore();
  let constructed = 0;
  let createSessionCalls = 0;
  let loadSessionCalls = 0;
  let promptCalls = 0;
  let closeCalls = 0;
  const promptSessionIds: string[] = [];

  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        constructed += 1;
        return {
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          },
          start: async () => {},
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => {
            createSessionCalls += 1;
            return { sessionId: "pooled-persistent-sid", agentSessionId: "pooled-agent-id" };
          },
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: (sessionId: string) => sessionId === "pooled-persistent-sid",
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => {
            loadSessionCalls += 1;
            return { agentSessionId: "unexpected-load-agent-id" };
          },
          getAgentLifecycleSnapshot: () => ({
            pid: 1234,
            startedAt: "2026-01-01T00:00:00.000Z",
            running: true,
          }),
          prompt: async (sessionId: string) => {
            promptCalls += 1;
            promptSessionIds.push(sessionId);
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "pooled-persistent-session",
    agent: "codex",
    mode: "persistent",
  });
  const handle = createHandle("pooled-persistent-session", record.acpxRecordId);

  for (const requestId of ["req-pooled-1", "req-pooled-2"]) {
    const turn = manager.startTurn({
      handle,
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId,
    });
    const { events, result } = await collectTurn(turn);
    assert.deepEqual(events, []);
    assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  }

  assert.equal(constructed, 1);
  assert.equal(createSessionCalls, 1);
  assert.equal(loadSessionCalls, 0);
  assert.equal(promptCalls, 2);
  assert.deepEqual(promptSessionIds, ["pooled-persistent-sid", "pooled-persistent-sid"]);
  assert.equal(closeCalls, 0);

  await manager.close(handle);

  assert.equal(closeCalls, 1);
});

test("AcpRuntimeManager retries failed reconnect preferences with a new client", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "replay-failure-session",
    acpSessionId: "replay-failure-backend",
    agentCommand: "codex --acp",
    cwd: "/workspace",
    acpx: { desired_config_options: { reasoning_effort: "high" } },
  });
  const store = new InMemorySessionStore([record]);
  let clients = 0;
  let closes = 0;
  let replayCalls = 0;
  const promptEfforts: string[] = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        clients += 1;
        let loaded = false;
        let effort = "low";
        return {
          start: async () => {},
          close: async () => {
            closes += 1;
            loaded = false;
          },
          hasReusableSession: () => loaded,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => {
            loaded = true;
            return {};
          },
          getAgentLifecycleSnapshot: () => ({ running: loaded }),
          prompt: async () => {
            promptEfforts.push(effort);
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionConfigOption: async (_sessionId: string, _key: string, value: string) => {
            replayCalls += 1;
            if (replayCalls === 1) {
              throw new Error("temporary preference rejection");
            }
            effort = value;
            return {
              configOptions: [
                {
                  id: "reasoning_effort",
                  name: "Effort",
                  type: "select",
                  currentValue: effort,
                  options: [{ value: "high", name: "High" }],
                },
              ],
            };
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );
  const handle = createHandle(record.acpxRecordId);
  for (const [requestId, expectedStatus] of [
    ["first", "failed"],
    ["retry", "completed"],
  ] as const) {
    const { result } = await collectTurn(
      manager.startTurn({
        handle,
        text: "hello",
        mode: "prompt",
        sessionMode: "persistent",
        requestId,
      }),
    );
    assert.equal(result.status, expectedStatus);
  }
  assert.deepEqual(promptEfforts, ["high"]);
  assert.equal(replayCalls, 2);
  assert.equal(clients, 2);
  assert.equal(closes, 1);
  await manager.close(handle);
});

for (const phase of [
  "reconnect",
  "idle",
  "initialize",
  "initialize-save",
  "initialize-failure",
] as const) {
  test(`AcpRuntimeManager keeps config acknowledgements after earlier ${phase} notifications`, async () => {
    const record = makeSessionRecord({
      acpxRecordId: "ordered-config-session",
      acpSessionId: "ordered-config-backend",
      agentCommand: "codex --acp",
      cwd: "/workspace",
      acpx: {
        session_options: { model: "target-model" },
        desired_config_options: { reasoning_effort: "high" },
      },
    });
    let afterSave: (() => void) | undefined;
    class NotificationDuringSaveStore extends InMemorySessionStore {
      override async save(nextRecord: AcpSessionRecord): Promise<void> {
        await super.save(nextRecord);
        const notify = afterSave;
        afterSave = undefined;
        notify?.();
      }
    }
    const store = new NotificationDuringSaveStore(phase === "reconnect" ? [record] : []);
    const initializing = phase.startsWith("initialize");
    let handlers: FakeClientHandlers = {};
    let loaded = false;
    const configOptions = (
      model: string,
      effort: string,
    ): SetSessionConfigOptionResponse["configOptions"] => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "default-model", name: "Default" },
          { value: "target-model", name: "Target" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Effort",
        type: "select",
        currentValue: effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const emitEarlierUpdates = () => {
      handlers.onSessionUpdate?.({
        sessionId: record.acpSessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: configOptions("target-model", "low"),
        },
      });
      handlers.onSessionUpdate?.({
        sessionId: record.acpSessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "reconnected", description: "Restored command" }],
        },
      });
    };
    if (phase === "initialize-save") {
      afterSave = emitEarlierUpdates;
    }
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () =>
          ({
            start: async () => {},
            close: async () => {
              loaded = false;
            },
            createSession: async () => {
              loaded = true;
              return {
                sessionId: record.acpSessionId,
                configOptions: configOptions("default-model", "low"),
                models: {
                  configId: "model",
                  currentModelId: "default-model",
                  availableModels: [{ modelId: "target-model", name: "Target" }],
                },
              };
            },
            hasReusableSession: () => loaded,
            supportsLoadSession: () => true,
            supportsResumeSession: () => false,
            loadSessionWithOptions: async () => {
              loaded = true;
              return {
                configOptions: configOptions("default-model", "low"),
                models: {
                  configId: "model",
                  currentModelId: "default-model",
                  availableModels: [
                    { modelId: "default-model", name: "Default" },
                    { modelId: "target-model", name: "Target" },
                  ],
                },
              };
            },
            getAgentLifecycleSnapshot: () => ({ running: loaded }),
            prompt: async () => ({ stopReason: "end_turn" }),
            requestCancelActivePrompt: async () => false,
            hasActivePrompt: () => false,
            setSessionModel: async () => {
              emitEarlierUpdates();
              if (phase === "initialize-failure") {
                // Cross the live checkpoint interval while initialization is
                // unresolved: no partial session may become externally visible.
                await new Promise((resolve) => setTimeout(resolve, 650));
                assert.equal(store.records.has(record.acpxRecordId), false);
                throw new Error("initial model selection rejected");
              }
              return {
                configOptions: configOptions("target-model", initializing ? "high" : "low"),
              };
            },
            setSessionConfigOption: async () => {
              if (phase === "idle") {
                emitEarlierUpdates();
              }
              return { configOptions: configOptions("target-model", "high") };
            },
            clearEventHandlers: () => {
              handlers = {};
            },
            setEventHandlers: (next: FakeClientHandlers) => {
              handlers = next;
            },
          }) as never,
      },
    );
    const handle = createHandle(record.acpxRecordId);
    if (phase !== "reconnect") {
      const initialized = manager.ensureSession({
        sessionKey: record.acpxRecordId,
        agent: "codex",
        mode: "persistent",
        sessionOptions: initializing ? { model: "target-model" } : undefined,
      });
      if (phase === "initialize-failure") {
        await assert.rejects(initialized, /initial model selection rejected/);
        assert.equal(store.records.has(record.acpxRecordId), false);
        assert.equal(loaded, false);
        return;
      }
      await initialized;
      if (phase === "idle") {
        await manager.setConfigOption(handle, "reasoning_effort", "high");
      }
    } else {
      const { result } = await collectTurn(
        manager.startTurn({
          handle,
          text: "hello",
          mode: "prompt",
          sessionMode: "persistent",
          requestId: "ordered-reconnect",
        }),
      );
      assert.equal(result.status, "completed");
    }
    const reloadedManager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    );
    const status = await reloadedManager.getStatus(handle);
    assert.deepEqual(
      status.details?.configOptions,
      configOptions("target-model", phase === "initialize-save" ? "low" : "high"),
    );
    assert.deepEqual(status.availableCommands, [
      { name: "reconnected", description: "Restored command", hasInput: false },
    ]);
    assert.deepEqual(
      store.records.get(record.acpxRecordId)?.acpx?.desired_config_options,
      initializing ? undefined : { reasoning_effort: "high" },
    );
    await manager.close(handle);
  });
}

test("AcpRuntimeManager projects session updates before, during, and after turns", async () => {
  const store = new InMemorySessionStore();
  let handlers: FakeClientHandlers = {};
  let closeCalls = 0;
  const emitCommands = (name: string, sessionId = "owned-session-id") => {
    handlers.onSessionUpdate?.({
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name, description: `${name} command` }],
      },
    });
  };
  const client: FakeClient = {
    start: async () => {},
    close: async () => {
      closeCalls += 1;
    },
    createSession: async () => {
      setImmediate(() => emitCommands("after-create"));
      return { sessionId: "owned-session-id" };
    },
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "owned-session-id",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      emitCommands("during-turn");
      emitCommands("foreign", "other-session-id");
      return { stopReason: "end_turn" };
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    { clientFactory: () => client as never },
  );

  const record = await manager.ensureSession({
    sessionKey: "owned-session",
    agent: "codex",
    mode: "persistent",
  });
  const handle = createHandle("owned-session", record.acpxRecordId);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual((await manager.getStatus(handle)).availableCommands, [
    { name: "after-create", description: "after-create command", hasInput: false },
  ]);
  const reloadedManager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
  );
  assert.deepEqual((await reloadedManager.getStatus(handle)).availableCommands, [
    { name: "after-create", description: "after-create command", hasInput: false },
  ]);

  emitCommands("while-idle");
  assert.deepEqual((await manager.getStatus(handle)).availableCommands, [
    { name: "while-idle", description: "while-idle command", hasInput: false },
  ]);

  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-owned-session",
  });
  const result = await collectTurn(turn);
  assert.deepEqual(result.result, { status: "completed", stopReason: "end_turn" });
  assert.equal(
    result.events.filter(
      (event) => event.type === "status" && event.availableCommands?.[0]?.name === "during-turn",
    ).length,
    1,
  );

  assert.equal(
    result.events.some(
      (event) => event.type === "status" && event.availableCommands?.[0]?.name === "foreign",
    ),
    false,
  );

  emitCommands("after-turn");
  emitCommands("foreign", "other-session-id");
  assert.deepEqual((await manager.getStatus(handle)).availableCommands, [
    { name: "after-turn", description: "after-turn command", hasInput: false },
  ]);
  assert.equal(closeCalls, 0);

  await manager.close(handle);
  assert.equal(closeCalls, 1);
});

for (const stopReading of ["closeStream", "break"] as const) {
  test(`AcpRuntimeManager ${stopReading} suppresses future live events while preserving terminal completion`, async () => {
    const record = makeSessionRecord({
      acpxRecordId: "stream-close-session",
      acpSessionId: "stream-close-sid",
      agentCommand: "codex --acp",
      cwd: "/workspace",
    });
    const store = new InMemorySessionStore([record]);
    let handlers: FakeClientHandlers = {};
    let resolvePromptStart!: () => void;
    let resolvePrompt!: (value: { stopReason: string }) => void;
    const promptStarted = new Promise<void>((resolve) => {
      resolvePromptStart = resolve;
    });
    const promptResult = new Promise<{ stopReason: string }>((resolve) => {
      resolvePrompt = resolve;
    });
    const client: FakeClient = {
      start: async () => {},
      close: async () => {},
      createSession: async () => ({ sessionId: "unused" }),
      loadSession: async () => ({ agentSessionId: "unused" }),
      hasReusableSession: () => true,
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
      getAgentLifecycleSnapshot: () => ({ running: true }),
      prompt: async () => {
        resolvePromptStart();
        return await promptResult;
      },
      requestCancelActivePrompt: async () => false,
      hasActivePrompt: () => true,
      setSessionMode: async () => {},
      setSessionConfigOption: async () => {},
      clearEventHandlers: () => {
        handlers = {};
      },
      setEventHandlers: (nextHandlers) => {
        handlers = nextHandlers;
      },
    };
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () => client as never,
      },
    );

    const turn = manager.startTurn({
      handle: createHandle("stream-close-session"),
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-close-stream",
    });
    const iterator = turn.events[Symbol.asyncIterator]();

    const firstEventPromise =
      stopReading === "break"
        ? (async () => {
            let firstEvent: AcpRuntimeEvent | undefined;
            for await (const event of turn.events) {
              firstEvent = event;
              break;
            }
            return { done: false, value: firstEvent };
          })()
        : iterator.next();
    await promptStarted;
    handlers.onSessionUpdate?.({
      sessionId: "stream-close-sid",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "visible" },
      },
    });

    assert.deepEqual(await firstEventPromise, {
      done: false,
      value: { type: "text_delta", text: "visible", stream: "output", tag: "agent_message_chunk" },
    });

    if (stopReading === "closeStream") {
      await turn.closeStream({ reason: "observer closed stream" });
    }

    handlers.onSessionUpdate?.({
      sessionId: "stream-close-sid",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "suppressed" },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });

    assert.deepEqual(await iterator.next(), {
      done: true,
      value: undefined,
    });
    assert.deepEqual(await turn.result, {
      status: "completed",
      stopReason: "end_turn",
    });
    assert.deepEqual(await iterator.next(), {
      done: true,
      value: undefined,
    });
  });
}

test("AcpRuntimeManager does not pool a persistent client after active close", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "active-close-session",
    acpSessionId: "active-close-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let closeCalls = 0;
  let promptCalls = 0;
  let promptActive = false;
  let resolvePromptStart!: () => void;
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const promptStarted = new Promise<void>((resolve) => {
    resolvePromptStart = resolve;
  });
  const promptResult = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const client: FakeClient = {
    start: async () => {},
    close: async () => {
      closeCalls += 1;
      promptActive = false;
    },
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "active-close-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "active-close-agent-id" }),
    getAgentLifecycleSnapshot: () => ({ running: promptActive }),
    prompt: async () => {
      promptCalls += 1;
      promptActive = true;
      resolvePromptStart();
      return await promptResult;
    },
    requestCancelActivePrompt: async () => true,
    hasActivePrompt: () => promptActive,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {},
    setEventHandlers: () => {},
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );
  const handle = createHandle("active-close-session");

  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-active-close",
  });
  const eventsPromise = collectEvents(turn.events);
  await promptStarted;
  const queued = manager.startTurn({
    handle,
    text: "queued",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "queued-close",
  });

  await manager.close(handle);

  let closed = await store.load("active-close-session");
  assert.equal(closed?.closed, true);
  assert.equal(closeCalls, 0);

  resolvePrompt({ stopReason: "cancelled" });

  const events = await eventsPromise;
  const result = await turn.result;
  assert.equal((await queued.result).status, "cancelled");
  closed = await store.load("active-close-session");

  assert.deepEqual(events, []);
  assert.deepEqual(result, { status: "cancelled", stopReason: "cancelled" });
  assert.equal(closeCalls, 1);
  assert.equal(promptCalls, 1);
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");
});

test("AcpRuntimeManager queues one record without blocking other records or active controls", async (t) => {
  const records = ["first", "other"].map((id) =>
    makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: id,
      agentCommand: "codex --acp",
      cwd: "/workspace",
    }),
  );
  const store = new InMemorySessionStore(records);
  const starts: string[] = [];
  const controls: string[] = [];
  let finishFirst!: (value: { stopReason: string }) => void;
  const blocked = new Promise<{ stopReason: string }>((resolve) => {
    finishFirst = resolve;
  });
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        const client = createModelsClientFactory({})();
        let active = false;
        client.hasReusableSession = () => true;
        client.hasActivePrompt = () => active;
        client.prompt = async (sessionId, _input, onRequestWritten) => {
          const first = sessionId === "first" && !starts.includes("first");
          starts.push(sessionId);
          active = true;
          await onRequestWritten?.();
          const result = first ? await blocked : { stopReason: "end_turn" };
          active = false;
          return result;
        };
        client.setSessionMode = async () => {
          controls.push("mode");
        };
        client.requestCancelActivePrompt = async () => {
          controls.push("cancel");
          finishFirst({ stopReason: "cancelled" });
          return true;
        };
        return client as never;
      },
    },
  );
  t.after(async () => {
    finishFirst({ stopReason: "cancelled" });
    await manager.shutdown();
  });
  const start = (id: string, requestId: string) =>
    manager.startTurn({
      handle: createHandle(id),
      text: requestId,
      mode: "prompt",
      sessionMode: "persistent",
      requestId,
    });
  const first = start("first", "first-turn");
  await first.promptStarted;
  const next = start("first", "next-turn");
  const cancelled = start("first", "cancelled-queued-turn");
  await cancelled.cancel();
  const other = start("other", "independent-turn");
  assert.equal((await other.result).status, "completed");
  assert.deepEqual(starts, ["first", "other"]);
  await manager.setMode(createHandle("first"), "plan");
  await manager.cancel(createHandle("first"));
  assert.equal((await first.result).status, "cancelled");
  assert.equal((await next.result).status, "completed");
  assert.equal((await cancelled.result).status, "cancelled");
  assert.deepEqual(starts, ["first", "other", "first"]);
  assert.deepEqual(controls, ["mode", "cancel"]);
});

for (const active of [false, true]) {
  test(`AcpRuntimeManager rejects fresh preparation when ${active ? "active" : "idle"} owner finalization fails`, async (t) => {
    const store = new InMemorySessionStore();
    let failClose = true;
    let handlers: FakeClientHandlers = {};
    let finishPrompt!: (value: { stopReason: string }) => void;
    const prompt = new Promise<{ stopReason: string }>((resolve) => {
      finishPrompt = resolve;
    });
    const client: FakeClient = {
      start: async () => {},
      close: async () => {
        if (failClose) {
          throw new Error("owner finalization failed");
        }
      },
      createSession: async () => ({ sessionId: "retirement-backend" }),
      loadSession: async () => ({}),
      hasReusableSession: () => true,
      supportsLoadSession: () => true,
      loadSessionWithOptions: async () => ({}),
      getAgentLifecycleSnapshot: () => ({ running: true }),
      prompt: async (sessionId, _input, onRequestWritten) => {
        await onRequestWritten?.();
        handlers.onSessionUpdate?.({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "recovered" },
          },
        });
        return await prompt;
      },
      requestCancelActivePrompt: async () => {
        finishPrompt({ stopReason: "cancelled" });
        return true;
      },
      hasActivePrompt: () => active,
      setSessionMode: async () => {},
      setSessionConfigOption: async () => {},
      clearEventHandlers: () => {
        handlers = {};
      },
      setEventHandlers: (next) => {
        handlers = next;
      },
    };
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => client as never },
    );
    t.after(async () => {
      failClose = false;
      finishPrompt({ stopReason: "cancelled" });
      await manager.shutdown();
    });
    const record = await manager.ensureSession({
      sessionKey: "retirement",
      agent: "codex",
      mode: "persistent",
    });
    const handle = createHandle("retirement", record.acpxRecordId);
    if (active) {
      const turn = manager.startTurn({
        handle,
        text: "stay active",
        mode: "prompt",
        sessionMode: "persistent",
        requestId: "retirement",
      });
      await turn.promptStarted;
    }

    await assert.rejects(manager.prepareFreshSession(handle), /owner finalization failed/);
    assert.equal((await store.load(record.acpxRecordId))?.acpx?.reset_on_next_ensure, undefined);
    await assert.rejects(manager.prepareFreshSession(handle), /owner finalization failed/);
    assert.equal((await store.load(record.acpxRecordId))?.acpx?.reset_on_next_ensure, undefined);
    failClose = false;
    finishPrompt({ stopReason: "end_turn" });
    const retry = manager.startTurn({
      handle,
      text: "retry",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "retry",
    });
    const { events } = await collectTurn(retry);
    assert.ok(events.some((event) => event.type === "text_delta" && event.text === "recovered"));
  });
}

test("AcpRuntimeManager live checkpoints preserve active close state", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "active-close-checkpoint-session",
    acpSessionId: "active-close-checkpoint-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  let promptActive = false;
  let resolvePromptStart!: () => void;
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const promptStarted = new Promise<void>((resolve) => {
    resolvePromptStart = resolve;
  });
  const promptResult = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const client: FakeClient = {
    start: async () => {},
    close: async () => {
      promptActive = false;
    },
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "active-close-checkpoint-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    supportsCloseSession: () => true,
    closeSession: async () => {},
    loadSessionWithOptions: async () => ({ agentSessionId: "active-close-checkpoint-agent-id" }),
    getAgentLifecycleSnapshot: () => ({ running: promptActive }),
    prompt: async () => {
      promptActive = true;
      handlers.onSessionUpdate?.({
        sessionId: "active-close-checkpoint-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live checkpoint" },
        },
      });
      resolvePromptStart();
      return await promptResult;
    },
    requestCancelActivePrompt: async () => {
      promptActive = false;
      return true;
    },
    hasActivePrompt: () => promptActive,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );
  const handle = createHandle("active-close-checkpoint-session");

  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-active-close-checkpoint",
  });
  const eventsPromise = collectEvents(turn.events);
  await promptStarted;

  await manager.close(handle, { discardPersistentState: true });
  await new Promise((resolve) => setTimeout(resolve, 650));

  const checkpointed = await store.load("active-close-checkpoint-session");
  assert.equal(checkpointed?.closed, true);
  assert.equal(checkpointed?.acpx?.reset_on_next_ensure, true);

  resolvePrompt({ stopReason: "cancelled" });
  await eventsPromise;
  await turn.result;
});

test("AcpRuntimeManager preserves partial output but fails an unresolved timed-out prompt", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "late-reply-session",
    acpSessionId: "late-reply-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: () => true,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      setTimeout(() => {
        handlers.onSessionUpdate?.({
          sessionId: "late-reply-sid",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "late reply" },
          },
        });
      }, 5);
      return await new Promise<{ stopReason: string }>(() => {});
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => true,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("late-reply-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-late-reply",
    timeoutMs: 20,
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, [
    { type: "text_delta", text: "late reply", stream: "output", tag: "agent_message_chunk" },
  ]);
  assert.deepEqual(result, {
    status: "failed",
    error: { code: "TIMEOUT", message: "Timed out after 20ms", origin: "runtime" },
  });
});

test("AcpRuntimeManager preserves a final response and chunks arriving during timeout draining", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "late-reply-stream-session",
    acpSessionId: "late-reply-stream-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  let lastUpdateAt = Date.now();
  let resolvePrompt!: (response: {
    stopReason: string;
    usage: { inputTokens: number };
    _meta: { turn: string };
  }) => void;
  const pending = new Promise<{
    stopReason: string;
    usage: { inputTokens: number };
    _meta: { turn: string };
  }>((resolve) => {
    resolvePrompt = resolve;
  });
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: () => true,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      setTimeout(() => {
        lastUpdateAt = Date.now();
        handlers.onSessionUpdate?.({
          sessionId: "late-reply-stream-sid",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "late" },
          },
        });
      }, 5);
      setTimeout(() => {
        lastUpdateAt = Date.now();
        handlers.onSessionUpdate?.({
          sessionId: "late-reply-stream-sid",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " reply" },
          },
        });
        resolvePrompt({
          stopReason: "max_tokens",
          usage: { inputTokens: 17 },
          _meta: { turn: "late-response" },
        });
      }, 300);
      return await pending;
    },
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => true,
    waitForSessionUpdatesIdle: async ({ idleMs = 0, timeoutMs = 0 } = {}) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        if (Date.now() - lastUpdateAt >= idleMs) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("timed out waiting for session updates to go idle");
    },
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("late-reply-stream-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-late-reply-stream",
    timeoutMs: 20,
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, [
    { type: "text_delta", text: "late", stream: "output", tag: "agent_message_chunk" },
    { type: "text_delta", text: " reply", stream: "output", tag: "agent_message_chunk" },
  ]);
  assert.deepEqual(result, {
    status: "completed",
    stopReason: "max_tokens",
    _meta: { turn: "late-response" },
  });
  assert.equal((await store.load(record.acpxRecordId))?.cumulative_token_usage.input_tokens, 17);
});

test("AcpRuntimeManager routes controls through the active controller while a turn is running", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "live-session",
    acpSessionId: "live-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  let cancelRequested = 0;
  let setModeCalls = 0;
  let setConfigCalls = 0;
  let resolvePromptStart!: () => void;
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const promptStarted = new Promise<void>((resolve) => {
    resolvePromptStart = resolve;
  });
  const promptResult = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: () => true,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      resolvePromptStart();
      return await promptResult;
    },
    requestCancelActivePrompt: async () => {
      cancelRequested += 1;
      resolvePrompt({ stopReason: "cancelled" });
      return true;
    },
    hasActivePrompt: () => true,
    setSessionMode: async (_sessionId, modeId) => {
      assert.equal(modeId, "plan");
      setModeCalls += 1;
    },
    setSessionConfigOption: async (_sessionId, key, value) => {
      assert.equal(key, "approval");
      assert.equal(value, "manual");
      setConfigCalls += 1;
      return {
        configOptions: [
          {
            id: "approval",
            name: "Approval",
            type: "select",
            currentValue: "manual",
            options: [{ value: "manual", name: "Manual" }],
          },
        ],
      };
    },
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("live-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-live",
  });
  const eventsPromise = collectEvents(turn.events);
  await promptStarted;
  await manager.setMode(createHandle("live-session"), "plan");
  await manager.setConfigOption(createHandle("live-session"), "approval", "manual");
  const liveStatusDuringTurn = await manager.getStatus(createHandle("live-session"));
  await turn.cancel();
  const events = await eventsPromise;
  const result = await turn.result;
  const liveStatusAfterTurn = await manager.getStatus(createHandle("live-session"));

  assert.equal(setModeCalls, 1);
  assert.equal(setConfigCalls, 1);
  const expectedConfigOptions = [
    {
      id: "approval",
      name: "Approval",
      type: "select",
      currentValue: "manual",
      options: [{ value: "manual", name: "Manual" }],
    },
  ];
  assert.deepEqual(liveStatusDuringTurn.details?.configOptions, expectedConfigOptions);
  assert.deepEqual(liveStatusAfterTurn.details?.configOptions, expectedConfigOptions);
  assert.equal(cancelRequested, 1);
  assert.deepEqual(events, []);
  assert.deepEqual(result, { status: "cancelled", stopReason: "cancelled" });
  assert.equal(typeof handlers.onSessionUpdate, "function");
});

test("AcpRuntimeManager rejects unsupported advertised config option keys after refresh", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "config-key-session",
    acpSessionId: "config-key-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
    acpx: {
      config_options: [
        {
          id: "effort",
          name: "Effort",
          type: "select",
          currentValue: "medium",
          options: [{ value: "medium", name: "Medium" }],
        },
      ],
    },
  });
  const store = new InMemorySessionStore([record]);
  let setConfigCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                type: "select",
                currentValue: "medium",
                options: [{ value: "medium", name: "Medium" }],
              },
            ],
          }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                type: "select",
                currentValue: "medium",
                options: [{ value: "medium", name: "Medium" }],
              },
            ],
          }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {
            setConfigCalls += 1;
            throw new Error("unsupported config keys should not reach the adapter");
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  await assert.rejects(
    async () =>
      await manager.setConfigOption(createHandle("config-key-session"), "timeoutSeconds", "180"),
    /does not advertise config option 'timeoutSeconds'.*Supported config options: effort/,
  );
  assert.equal(setConfigCalls, 0);
});

test("AcpRuntimeManager maps generic thinking config to refreshed advertised effort key", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "thinking-alias-session",
    acpSessionId: "thinking-alias-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
    acpx: {
      config_options: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    },
  });
  const store = new InMemorySessionStore([record]);
  const setConfigCalls: Array<{ sessionId: string; key: string; value: string }> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({
            agentSessionId: "unused",
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                type: "select",
                currentValue: "medium",
                options: [{ value: "high", name: "High" }],
              },
            ],
          }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async (sessionId: string, key: string, value: string) => {
            setConfigCalls.push({ sessionId, key, value });
            return {
              configOptions: [
                {
                  id: "effort",
                  name: "Effort",
                  type: "select",
                  currentValue: value,
                  options: [{ value, name: "High" }],
                },
              ],
            };
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  await manager.setConfigOption(createHandle("thinking-alias-session"), "thinking", "high");

  assert.deepEqual(setConfigCalls, [
    {
      sessionId: "thinking-alias-backend-session",
      key: "effort",
      value: "high",
    },
  ]);
  const stored = await store.load("thinking-alias-session");
  assert.deepEqual(stored?.acpx?.desired_config_options, { effort: "high" });
});

for (const scenario of [
  {
    name: "normalizes saved effort",
    desiredEffort: "high",
    acceptedEffort: "medium",
    advertiseModel: true,
  },
  {
    name: "removes unavailable effort",
    desiredEffort: "high",
    acceptedEffort: undefined,
    advertiseModel: true,
  },
  {
    name: "does not pin default effort",
    desiredEffort: undefined,
    acceptedEffort: "medium",
    advertiseModel: true,
  },
  {
    name: "learns the model control from the response",
    desiredEffort: "high",
    acceptedEffort: "medium",
    advertiseModel: false,
  },
]) {
  test(`AcpRuntimeManager persists accepted model preferences: ${scenario.name}`, async () => {
    const record = makeSessionRecord({
      acpxRecordId: "model-config-session",
      acpSessionId: "model-config-backend-session",
      agentCommand: "agent",
      cwd: "/workspace",
      acpx: {
        desired_config_options: {
          ...(scenario.desiredEffort ? { effort: scenario.desiredEffort } : {}),
          llm: "stale-model",
        },
        config_options: scenario.advertiseModel
          ? [
              {
                id: "llm",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "default-model",
                options: [{ value: "smart-model", name: "Smart Model" }],
              },
            ]
          : undefined,
      },
    });
    const store = new InMemorySessionStore([record]);
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () =>
          ({
            start: async () => {},
            close: async () => {},
            hasReusableSession: () => false,
            supportsLoadSession: () => true,
            supportsResumeSession: () => false,
            loadSessionWithOptions: async () => ({
              configOptions: record.acpx?.config_options,
            }),
            getAgentLifecycleSnapshot: () => ({ running: true }),
            requestCancelActivePrompt: async () => false,
            hasActivePrompt: () => false,
            setSessionMode: async () => {},
            setSessionConfigOption: async () => ({
              configOptions: [
                {
                  id: "llm",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "smart-model",
                  options: [{ value: "smart-model", name: "Smart Model" }],
                },
                ...(scenario.acceptedEffort
                  ? [
                      {
                        id: "effort",
                        name: "Effort",
                        type: "select",
                        currentValue: scenario.acceptedEffort,
                        options: [{ value: scenario.acceptedEffort, name: "Medium" }],
                      },
                    ]
                  : []),
              ],
            }),
            clearEventHandlers: () => {},
            setEventHandlers: () => {},
          }) as never,
      },
    );

    const response = await manager.setConfigOption(
      createHandle("model-config-session"),
      "llm",
      "smart-model",
    );
    assert.equal(
      response.configOptions.find((option) => option.id === "llm")?.currentValue,
      "smart-model",
    );
    assert.equal(
      response.configOptions.find((option) => option.id === "effort")?.currentValue,
      scenario.acceptedEffort,
    );

    const stored = await store.load("model-config-session");
    assert.equal(stored?.acpx?.session_options?.model, "smart-model");
    assert.deepEqual(
      stored?.acpx?.desired_config_options,
      scenario.desiredEffort && scenario.acceptedEffort
        ? { effort: scenario.acceptedEffort }
        : undefined,
    );
  });
}

test("AcpRuntimeManager maps active thinking controls and persists the accepted value", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "active-thinking-alias-session",
    acpSessionId: "active-thinking-alias-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
    acpx: {
      config_options: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    },
  });
  const store = new InMemorySessionStore([record]);
  const setConfigCalls: Array<{ sessionId: string; key: string; value: string }> = [];
  let resolvePromptStart!: () => void;
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const promptStarted = new Promise<void>((resolve) => {
    resolvePromptStart = resolve;
  });
  const promptResult = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({
            agentSessionId: "unused",
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                type: "select",
                currentValue: "medium",
                options: [{ value: "high", name: "High" }],
              },
            ],
          }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => {
            resolvePromptStart();
            return await promptResult;
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => true,
          setSessionMode: async () => {},
          setSessionConfigOption: async (sessionId: string, key: string, value: string) => {
            setConfigCalls.push({ sessionId, key, value });
            return {
              configOptions: [
                {
                  id: "effort",
                  name: "Effort",
                  type: "select",
                  currentValue: "medium",
                  options: [{ value: "medium", name: "Medium" }],
                },
              ],
            };
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const handle = createHandle("active-thinking-alias-session");
  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-active-thinking-alias",
  });
  const eventsPromise = collectEvents(turn.events);
  await promptStarted;
  await manager.setConfigOption(handle, "thinking", "high");
  resolvePrompt({ stopReason: "end_turn" });
  const result = await turn.result;
  const events = await eventsPromise;

  assert.deepEqual(setConfigCalls, [
    {
      sessionId: "active-thinking-alias-backend-session",
      key: "effort",
      value: "high",
    },
  ]);
  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.deepEqual(events, []);
  assert.deepEqual((await store.load(record.acpxRecordId))?.acpx?.desired_config_options, {
    effort: "medium",
  });
});

test("AcpRuntimeManager retains a model selection when its control disappears before acknowledgement", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "active-model-removal",
    acpSessionId: "active-model-session",
    agentCommand: "agent",
    cwd: "/workspace",
    acpx: {
      session_options: { model: "old-model" },
      desired_config_options: { effort: "high" },
      config_options: [
        {
          id: "llm",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "old-model",
          options: [{ value: "next-model", name: "Next Model" }],
        },
      ],
    },
  });
  const store = new InMemorySessionStore([record]);
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const prompt = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  let handlers: FakeClientHandlers = {};
  const client = createModelsClientFactory({})();
  client.hasActivePrompt = () => true;
  client.setEventHandlers = (next) => {
    handlers = next;
  };
  client.prompt = async () => {
    resolveStarted();
    return await prompt;
  };
  client.setSessionConfigOption = async (_sessionId, key, value) => {
    if (key !== "llm") {
      return {
        configOptions: [
          ...record.acpx!.config_options!,
          {
            id: key,
            name: key,
            type: "select",
            currentValue: value,
            options: [{ value, name: value }],
          },
        ],
      };
    }
    handlers.onSessionUpdate?.({
      sessionId: record.acpSessionId,
      update: { sessionUpdate: "config_option_update", configOptions: [] },
    });
    return { configOptions: [] };
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    { clientFactory: () => client as never },
  );
  const handle = createHandle(record.acpxRecordId);
  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "active-model-removal-turn",
  });
  const events = collectEvents(turn.events);
  await started;
  try {
    await manager.setConfigOption(handle, "llm", "next-model");
  } finally {
    resolvePrompt({ stopReason: "end_turn" });
  }
  await Promise.all([turn.result, events]);
  const stored = await store.load(record.acpxRecordId);
  assert.equal(stored?.acpx?.session_options?.model, "next-model");
  assert.equal(stored?.acpx?.desired_config_options, undefined);
});

test("AcpRuntimeManager waits for active load refresh before resolving generic config keys", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "loading-thinking-alias-session",
    acpSessionId: "loading-thinking-alias-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
    acpx: {
      config_options: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    },
  });
  const store = new InMemorySessionStore([record]);
  const setConfigCalls: Array<{ sessionId: string; key: string; value: string }> = [];
  let resolveLoadStarted!: () => void;
  let resolveLoad!: () => void;
  let resolvePrompt!: (value: { stopReason: string }) => void;
  const loadStarted = new Promise<void>((resolve) => {
    resolveLoadStarted = resolve;
  });
  const loadGate = new Promise<void>((resolve) => {
    resolveLoad = resolve;
  });
  const promptResult = new Promise<{ stopReason: string }>((resolve) => {
    resolvePrompt = resolve;
  });
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => {
            resolveLoadStarted();
            await loadGate;
            return {
              agentSessionId: "unused",
              configOptions: [
                {
                  id: "effort",
                  name: "Effort",
                  type: "select",
                  currentValue: "medium",
                  options: [{ value: "high", name: "High" }],
                },
              ],
            };
          },
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => await promptResult,
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async (sessionId: string, key: string, value: string) => {
            setConfigCalls.push({ sessionId, key, value });
            return {
              configOptions: [
                {
                  id: "effort",
                  name: "Effort",
                  type: "select",
                  currentValue: value,
                  options: [{ value, name: "High" }],
                },
              ],
            };
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const handle = createHandle("loading-thinking-alias-session");
  const turn = manager.startTurn({
    handle,
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-loading-thinking-alias",
  });
  const eventsPromise = collectEvents(turn.events);
  await loadStarted;
  const setPromise = manager.setConfigOption(handle, "thinking", "high");
  resolveLoad();
  await setPromise;
  resolvePrompt({ stopReason: "end_turn" });
  const result = await turn.result;
  const events = await eventsPromise;

  assert.deepEqual(setConfigCalls, [
    {
      sessionId: "loading-thinking-alias-backend-session",
      key: "effort",
      value: "high",
    },
  ]);
  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.deepEqual(events, []);
});

test(
  "AcpRuntimeManager waits for oneshot load fallback to resolve before sending controls",
  { timeout: 5_000 },
  async (t) => {
    const record = makeSessionRecord({
      acpxRecordId: "fallback-session",
      acpSessionId: "stale-session",
      agentCommand: "codex --acp",
      cwd: "/workspace",
    });
    const store = new InMemorySessionStore([record]);
    const loadEntered = createDeferred<void>();
    const releaseLoad = createDeferred<void>();
    const promptEntered = createDeferred<void>();
    const promptResult = createDeferred<{ stopReason: string }>();
    const calls: {
      method:
        | "factory"
        | "start"
        | "load"
        | "release-load"
        | "create"
        | "mode"
        | "prompt"
        | "cancel"
        | "close";
      client?: number;
      sessionId?: string;
      modeId?: string;
    }[] = [];
    let factoryCalls = 0;
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () => {
          const clientId = ++factoryCalls;
          let createdSessions = 0;
          let promptActive = false;
          calls.push({ method: "factory", client: clientId });
          const client: FakeClient = {
            start: async () => {
              calls.push({ method: "start", client: clientId });
            },
            close: async () => {
              calls.push({ method: "close", client: clientId });
            },
            createSession: async (cwd) => {
              assert.equal(cwd, record.cwd);
              const sessionId = `fresh-client-${clientId}-session-${++createdSessions}`;
              calls.push({ method: "create", client: clientId, sessionId });
              return { sessionId, agentSessionId: `agent-${sessionId}` };
            },
            loadSession: async () => ({ agentSessionId: "unused" }),
            hasReusableSession: () => false,
            supportsLoadSession: () => true,
            supportsResumeSession: () => false,
            loadSessionWithOptions: async (sessionId, cwd, options) => {
              calls.push({ method: "load", client: clientId, sessionId });
              assert.equal(sessionId, record.acpSessionId);
              assert.equal(cwd, record.cwd);
              assert.equal(options.suppressReplayUpdates, true);
              loadEntered.resolve();
              await releaseLoad.promise;
              throw { error: { code: -32002, message: "session not found" } };
            },
            getAgentLifecycleSnapshot: () => ({ running: true }),
            prompt: async (sessionId) => {
              promptActive = true;
              calls.push({ method: "prompt", client: clientId, sessionId });
              promptEntered.resolve();
              return await promptResult.promise;
            },
            requestCancelActivePrompt: async () => {
              calls.push({ method: "cancel", client: clientId });
              promptActive = false;
              promptResult.resolve({ stopReason: "cancelled" });
              return true;
            },
            hasActivePrompt: () => promptActive,
            setSessionMode: async (sessionId, modeId) => {
              calls.push({ method: "mode", client: clientId, sessionId, modeId });
            },
            setSessionConfigOption: async () => {},
            clearEventHandlers: () => {},
            setEventHandlers: () => {},
          };
          return client as never;
        },
      },
    );

    const handle = createHandle("fallback-session");
    const turn = manager.startTurn({
      handle,
      text: "hello",
      mode: "prompt",
      sessionMode: "oneshot",
      requestId: "req-fallback",
    });
    const eventsPromise = collectEvents(turn.events);
    const pending: Promise<unknown>[] = [eventsPromise, turn.result];
    void Promise.allSettled(pending);
    const aborted = createDeferred<never>();
    const releaseGates = () => {
      releaseLoad.resolve();
      promptResult.resolve({ stopReason: "cancelled" });
    };
    const onAbort = () => {
      releaseGates();
      aborted.reject(t.signal.reason);
    };
    t.signal.addEventListener("abort", onAbort, { once: true });
    const waitFor = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([promise, aborted.promise]);
    const failures: unknown[] = [];

    try {
      await waitFor(loadEntered.promise);
      let controlSettled = false;
      const setModePromise = manager.setMode(handle, "plan", "oneshot");
      pending.push(setModePromise);
      void setModePromise.then(
        () => {
          controlSettled = true;
        },
        () => {
          controlSettled = true;
        },
      );
      // Load entry is the prerequisite; drain runnable work with that load still held.
      await waitFor(nextTurn());
      assert.deepEqual(calls, [
        { method: "factory", client: 1 },
        { method: "start", client: 1 },
        { method: "load", client: 1, sessionId: "stale-session" },
      ]);
      assert.equal(controlSettled, false, "the control must wait for the held load");

      calls.push({ method: "release-load" });
      releaseLoad.resolve();
      await waitFor(setModePromise);
      await waitFor(promptEntered.promise);
      const cancelPromise = turn.cancel();
      pending.push(cancelPromise);
      await waitFor(cancelPromise);
      const events = await waitFor(eventsPromise);
      const result = await waitFor(turn.result);
      const sessionId = "fresh-client-1-session-1";
      assert.deepEqual(
        calls.filter((call) => call.method !== "prompt"),
        [
          { method: "factory", client: 1 },
          { method: "start", client: 1 },
          { method: "load", client: 1, sessionId: "stale-session" },
          { method: "release-load" },
          { method: "create", client: 1, sessionId },
          { method: "mode", client: 1, sessionId, modeId: "plan" },
          { method: "cancel", client: 1 },
          { method: "close", client: 1 },
        ],
      );
      assert.deepEqual(
        calls.filter((call) => call.method === "prompt"),
        [{ method: "prompt", client: 1, sessionId }],
      );
      assert.ok(
        calls.findIndex((call) => call.method === "create") <
          calls.findIndex((call) => call.method === "prompt"),
      );
      assert.deepEqual(events, []);
      assert.deepEqual(result, { status: "cancelled", stopReason: "cancelled" });
    } catch (error) {
      failures.push(error);
    } finally {
      releaseGates();
      let cleanupTimer: NodeJS.Timeout | undefined;
      try {
        const outcomes = await Promise.race([
          Promise.allSettled(pending),
          new Promise<never>((_resolve, reject) => {
            cleanupTimer = setTimeout(
              () => reject(new Error("fallback/control test cleanup did not settle")),
              1_000,
            );
          }),
        ]);
        for (const outcome of outcomes) {
          if (outcome.status === "rejected" && !failures.includes(outcome.reason)) {
            failures.push(outcome.reason);
          }
        }
      } catch (error) {
        failures.push(error);
      } finally {
        clearTimeout(cleanupTimer);
        t.signal.removeEventListener("abort", onAbort);
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "fallback/control test and cleanup failed");
    }
  },
);

test("AcpRuntimeManager honors aborts requested before prompt starts after oneshot load fallback", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "aborted-session",
    acpSessionId: "stale-session",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let promptCalled = false;
  let cancelCalls = 0;
  let resolveLoadFailure!: () => void;
  const loadFailure = new Promise<void>((resolve) => {
    resolveLoadFailure = resolve;
  });
  const client: FakeClient = {
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "fresh-session", agentSessionId: "fresh-agent" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: () => false,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => {
      await loadFailure;
      throw { error: { code: -32002, message: "session not found" } };
    },
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async () => {
      promptCalled = true;
      return { stopReason: "end_turn" };
    },
    requestCancelActivePrompt: async () => {
      cancelCalls += 1;
      return true;
    },
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {},
    setEventHandlers: () => {},
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => client as never,
    },
  );
  const controller = new AbortController();

  const turn = manager.startTurn({
    handle: createHandle("aborted-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "oneshot",
    requestId: "req-abort",
    signal: controller.signal,
  });
  const eventsPromise = collectEvents(turn.events);
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  resolveLoadFailure();
  await assert.rejects(turn.promptStarted, /cancelled before prompt submission/);
  const events = await eventsPromise;
  const result = await turn.result;

  assert.equal(promptCalled, false);
  assert.equal(cancelCalls, 0);
  assert.deepEqual(events, []);
  assert.deepEqual(result, { status: "cancelled", stopReason: "cancelled" });
});

test("AcpRuntimeManager handles offline oneshot controls, status, close, and missing records", async () => {
  const permissionPolicy = {
    autoDeny: ["execute"],
    defaultAction: "approve" as const,
  };
  const record = makeSessionRecord({
    acpxRecordId: "offline-session:oneshot:1",
    acpSessionId: "offline-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const setModeSessions: string[] = [];
  const setConfigSessions: string[] = [];
  const constructedOptions: Array<Record<string, unknown>> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store, permissionPolicy }),
    {
      clientFactory: (options) => {
        constructedOptions.push(options);
        return {
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "fresh-offline" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => false,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async (sessionId: string) => {
            setModeSessions.push(sessionId);
          },
          setSessionConfigOption: async (sessionId: string) => {
            setConfigSessions.push(sessionId);
            return { configOptions: [] };
          },
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  const handle = createHandle("offline-session", "offline-session:oneshot:1");

  const status = await manager.getStatus(handle);
  assert.match(status.summary ?? "", /session=offline-session/);
  assert.equal(status.details?.closed, false);

  await manager.setMode(handle, "plan", "oneshot");
  await manager.setConfigOption(handle, "approval", "manual", "oneshot");
  await manager.close(handle);

  assert.deepEqual(setModeSessions, ["fresh-offline", "fresh-offline"]);
  assert.deepEqual(setConfigSessions, ["fresh-offline"]);
  assert.deepEqual(
    constructedOptions.map((options) => options.permissionPolicy),
    [permissionPolicy, permissionPolicy],
  );

  const closed = await store.load("offline-session:oneshot:1");
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");

  await assert.rejects(
    async () => await manager.getStatus(createHandle("missing-session")),
    /ACP session not found/,
  );
});

test("AcpRuntimeManager closes the backend session when discarding persistent state", async () => {
  const permissionPolicy = {
    autoApprove: ["read"],
    defaultAction: "deny" as const,
  };
  const record = makeSessionRecord({
    acpxRecordId: "discard-session",
    acpSessionId: "discard-sid",
    agentCommand: "claude --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let startCalls = 0;
  let closeCalls = 0;
  const closedSessionIds: string[] = [];
  const constructedOptions: Array<Record<string, unknown>> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store, permissionPolicy }),
    {
      clientFactory: (options) => {
        constructedOptions.push(options);
        return {
          start: async () => {
            startCalls += 1;
          },
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          supportsCloseSession: () => true,
          closeSession: async (sessionId: string) => {
            closedSessionIds.push(sessionId);
          },
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  await manager.close(createHandle("discard-session"), {
    discardPersistentState: true,
  });

  assert.equal(startCalls, 1);
  assert.equal(closeCalls, 1);
  assert.deepEqual(closedSessionIds, ["discard-sid"]);
  assert.deepEqual(constructedOptions[0]?.permissionPolicy, permissionPolicy);
  const closed = await store.load("discard-session");
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");
  assert.equal(closed?.acpx?.reset_on_next_ensure, true);

  let recreatedSessions = 0;
  const restartedManager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => {
            recreatedSessions += 1;
            return { sessionId: "fresh-discard-sid", agentSessionId: "fresh-agent" };
          },
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          supportsCloseSession: () => true,
          closeSession: async () => {},
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const recreated = await restartedManager.ensureSession({
    sessionKey: "discard-session",
    agent: "claude",
    mode: "persistent",
    cwd: "/workspace",
  });

  assert.equal(recreatedSessions, 1);
  assert.equal(recreated.acpSessionId, "fresh-discard-sid");
  assert.equal(recreated.agentSessionId, "fresh-agent");
  assert.equal(recreated.messages.length, 0);
  assert.equal(recreated.acpx?.reset_on_next_ensure, undefined);
});

test("AcpRuntimeManager closes a retained client when the final backend-close flush fails", async () => {
  class FinalFlushFailStore extends InMemorySessionStore {
    failWrites = false;

    override async save(record: AcpSessionRecord): Promise<void> {
      if (this.failWrites) {
        throw new Error("final close flush failed");
      }
      await super.save(record);
    }
  }

  const store = new FinalFlushFailStore();
  let handlers: FakeClientHandlers = {};
  let closeCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          initializeResult: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          },
          start: async () => {},
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: "final-flush-sid" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          supportsCloseSession: () => true,
          closeSession: async (sessionId: string) => {
            handlers.onSessionUpdate?.({
              sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "during-close" }],
              },
            });
            store.failWrites = true;
          },
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {
            handlers = {};
          },
          setEventHandlers: (nextHandlers: FakeClientHandlers) => {
            handlers = nextHandlers;
          },
        }) as never,
    },
  );
  const record = await manager.ensureSession({
    sessionKey: "final-flush-close",
    agent: "codex",
    mode: "persistent",
  });

  await assert.rejects(
    async () =>
      await manager.close(createHandle("final-flush-close", record.acpxRecordId), {
        discardPersistentState: true,
      }),
    /final close flush failed/,
  );
  assert.equal(closeCalls, 1);
  assert.deepEqual(handlers, {});
});

test("AcpRuntimeManager treats missing backend sessions as a successful discard reset", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "discard-missing-session",
    acpSessionId: "missing-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let startCalls = 0;
  let closeCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {
            startCalls += 1;
          },
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          supportsCloseSession: () => true,
          closeSession: async () => {
            throw { error: { code: -32002, message: "session not found" } };
          },
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  await manager.close(createHandle("discard-missing-session"), {
    discardPersistentState: true,
  });

  assert.equal(startCalls, 1);
  assert.equal(closeCalls, 1);
  const closed = await store.load("discard-missing-session");
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");
  assert.equal(closed?.acpx?.reset_on_next_ensure, true);
});

test(
  "AcpRuntimeManager settles a published launch when shutdown interrupts its initial save",
  { timeout: 5_000 },
  async (t) => {
    const saveEntered = createDeferred<void>();
    const releaseSave = createDeferred<void>();
    class GatedInitialSaveStore extends InMemorySessionStore {
      override async save(record: AcpSessionRecord): Promise<void> {
        await super.save(record);
        if (this.savedRecordIds.length === 1) {
          saveEntered.resolve();
          await releaseSave.promise;
        }
      }
    }
    const store = new GatedInitialSaveStore();
    let closeCalls = 0;
    let running = true;
    const client = createModelsClientFactory({})();
    client.close = async () => {
      closeCalls += 1;
      running = false;
    };
    client.getAgentLifecycleSnapshot = () => ({ running, pid: 77_002 });
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => client as never },
    );
    t.after(async () => {
      releaseSave.resolve();
      await manager.shutdown();
    });
    const input = { sessionKey: "interrupted-launch", agent: "codex", mode: "persistent" as const };
    const rejected = assert.rejects(manager.ensureSession(input), {
      code: "ACP_BACKEND_UNAVAILABLE",
      message: "ACP runtime is shut down.",
    });
    await saveEntered.promise;
    assert.equal((await store.load(input.sessionKey))?.closed, false);
    const shutdown = manager.shutdown();
    releaseSave.resolve();
    await rejected;
    await shutdown;

    const closed = await store.load(input.sessionKey);
    assert.equal(closed?.closed, true);
    assert.equal(typeof closed?.closedAt, "string");
    assert.equal(closed?.acpx?.reset_on_next_ensure, true);
    assert.equal(closed?.pid, undefined);
    assert.ok(closeCalls > 0);

    let createCalls = 0;
    const restartedClient = createModelsClientFactory({})();
    restartedClient.createSession = async () => {
      createCalls += 1;
      return { sessionId: "fresh-after-interrupted-launch" };
    };
    restartedClient.loadSession = async () => assert.fail("must not load the abandoned session");
    const restarted = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => restartedClient as never },
    );
    t.after(() => restarted.shutdown());
    const fresh = await restarted.ensureSession(input);
    assert.equal(createCalls, 1);
    assert.equal(fresh.acpSessionId, "fresh-after-interrupted-launch");
  },
);

test(
  "AcpRuntimeManager keeps a published launch open when shutdown and client cleanup fail",
  { timeout: 5_000 },
  async (t) => {
    const saveEntered = createDeferred<void>();
    const releaseSave = createDeferred<void>();
    class GatedInitialSaveStore extends InMemorySessionStore {
      override async save(record: AcpSessionRecord): Promise<void> {
        await super.save(record);
        if (this.savedRecordIds.length === 1) {
          saveEntered.resolve();
          await releaseSave.promise;
        }
      }
    }
    const store = new GatedInitialSaveStore();
    const closeError = new Error("client cleanup failed");
    let closeCalls = 0;
    const client = createModelsClientFactory({})();
    client.close = async () => {
      closeCalls += 1;
      throw closeError;
    };
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => client as never },
    );
    t.after(async () => {
      releaseSave.resolve();
      await assert.rejects(manager.shutdown(), AggregateError);
    });
    const input = {
      sessionKey: "failed-launch-cleanup",
      agent: "codex",
      mode: "persistent" as const,
    };
    const rejected = assert.rejects(manager.ensureSession(input), {
      code: "ACP_BACKEND_UNAVAILABLE",
      message: "ACP runtime is shut down.",
    });
    await saveEntered.promise;
    const shutdown = assert.rejects(manager.shutdown(), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "ACP runtime shutdown failed.");
      assert.equal(error.errors[0], closeError);
      return true;
    });
    assert.equal(closeCalls, 1);
    releaseSave.resolve();
    await rejected;
    await shutdown;

    const record = await store.load(input.sessionKey);
    assert.equal(record?.closed, false);
    assert.equal(record?.acpx?.reset_on_next_ensure, undefined);
    assert.equal(closeCalls, 3);
  },
);

for (const retryPath of ["shutdown", "ensure"] as const) {
  test(`AcpRuntimeManager settles an abandoned launch after cleanup succeeds on ${retryPath}`, async (t) => {
    const saveEntered = createDeferred<void>();
    const releaseSave = createDeferred<void>();
    const saveError = new Error("initial save failed");
    class FailedInitialSaveStore extends InMemorySessionStore {
      override async save(record: AcpSessionRecord): Promise<void> {
        await super.save(record);
        if (this.savedRecordIds.length === 1) {
          saveEntered.resolve();
          await releaseSave.promise;
          if (retryPath === "ensure") {
            throw saveError;
          }
        }
      }
    }
    const store = new FailedInitialSaveStore();
    const closeError = new Error("transient cleanup failure");
    let closeCalls = 0;
    let running = true;
    const client = createModelsClientFactory({})();
    client.close = async () => {
      closeCalls += 1;
      if (closeCalls <= (retryPath === "shutdown" ? 2 : 1)) {
        throw closeError;
      }
      running = false;
    };
    client.getAgentLifecycleSnapshot = () => ({ running, pid: 77_003 });
    let createCalls = 0;
    const freshClient = createModelsClientFactory({})();
    freshClient.createSession = async () => {
      createCalls += 1;
      return { sessionId: "fresh-after-cleanup-retry" };
    };
    freshClient.loadSession = async () => assert.fail("must not reuse abandoned session");
    let clientCalls = 0;
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => (++clientCalls === 1 ? client : freshClient) as never },
    );
    t.after(async () => {
      releaseSave.resolve();
      await manager.shutdown().catch(() => {});
    });
    const input = { sessionKey: `retry-${retryPath}`, agent: "codex", mode: "persistent" as const };
    const rejected = assert.rejects(
      manager.ensureSession(input),
      retryPath === "shutdown"
        ? {
            code: "ACP_BACKEND_UNAVAILABLE",
          }
        : saveError,
    );
    await saveEntered.promise;
    const shutdown =
      retryPath === "shutdown" ? assert.rejects(manager.shutdown(), AggregateError) : undefined;
    releaseSave.resolve();
    await rejected;
    if (shutdown) {
      await shutdown;
      const record = await store.load(input.sessionKey);
      assert.equal(record?.closed, true);
      assert.equal(record?.acpx?.reset_on_next_ensure, true);
      assert.equal(record?.pid, undefined);
    } else {
      assert.equal((await store.load(input.sessionKey))?.closed, false);
      const fresh = await manager.ensureSession(input);
      assert.equal(fresh.acpSessionId, "fresh-after-cleanup-retry");
      assert.equal(createCalls, 1);
    }
    assert.equal(closeCalls, retryPath === "shutdown" ? 3 : 2);
  });
}

for (const retained of [false, true]) {
  for (const failure of ["cleanup", "save"] as const) {
    test(`AcpRuntimeManager retries discarded ${retained ? "retained" : "detached"} state after ${failure} failure`, async (t) => {
      const expectedError = new Error(`discard ${failure} failed`);
      let failSave = failure === "save";
      class FailingCloseStore extends InMemorySessionStore {
        override async save(record: AcpSessionRecord): Promise<void> {
          if (record.closed && failSave) {
            failSave = false;
            throw expectedError;
          }
          await super.save(record);
        }
      }
      const input = {
        sessionKey: `discard-${retained}-${failure}`,
        agent: "codex",
        mode: "persistent" as const,
      };
      const store = new FailingCloseStore(
        retained
          ? []
          : [
              makeSessionRecord({
                acpxRecordId: input.sessionKey,
                acpSessionId: "old-discard-session",
                agentCommand: "codex --acp",
                cwd: "/workspace",
              }),
            ],
      );
      let closeCalls = 0;
      let backendCloseCalls = 0;
      const oldClient = createModelsClientFactory({})();
      oldClient.close = async () => {
        closeCalls += 1;
        if (failure === "cleanup" && closeCalls === 1) {
          throw expectedError;
        }
      };
      oldClient.hasReusableSession = () => true;
      oldClient.supportsCloseSession = () => true;
      oldClient.closeSession = async () => {
        backendCloseCalls += 1;
      };
      const freshClient = createModelsClientFactory({})();
      freshClient.createSession = async () => ({ sessionId: "fresh-after-discard-retry" });
      freshClient.loadSession = async () => assert.fail("must not load discarded backend identity");
      let clientCalls = 0;
      const manager = new AcpRuntimeManager(
        createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
        { clientFactory: () => (++clientCalls === 1 ? oldClient : freshClient) as never },
      );
      t.after(() => manager.shutdown());
      if (retained) {
        await manager.ensureSession(input);
      }
      await assert.rejects(
        manager.close(createHandle(input.sessionKey), { discardPersistentState: true }),
        expectedError,
      );
      assert.equal((await store.load(input.sessionKey))?.closed, false);
      const fresh = await manager.ensureSession(input);
      assert.equal(fresh.acpSessionId, "fresh-after-discard-retry");
      assert.equal(backendCloseCalls, 1);
      assert.equal(closeCalls, 2);
    });
  }
}

for (const failure of ["unsupported", "request-error"] as const) {
  test(`AcpRuntimeManager settles a failed discard after ${failure} and retries the backend`, async (t) => {
    const record = makeSessionRecord({
      acpxRecordId: `failed-discard-${failure}`,
      acpSessionId: "failed-discard-backend",
      agentCommand: "codex --acp",
      cwd: "/workspace",
    });
    const store = new InMemorySessionStore([record]);
    const backendError = new Error("backend close failed");
    let startCalls = 0;
    let closeCalls = 0;
    let closeSessionCalls = 0;
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () => {
          const client = createModelsClientFactory({})();
          client.start = async () => {
            startCalls += 1;
          };
          client.close = async () => {
            closeCalls += 1;
          };
          client.supportsCloseSession = () => failure !== "unsupported";
          client.closeSession = async (sessionId) => {
            assert.equal(sessionId, record.acpSessionId);
            closeSessionCalls += 1;
            throw backendError;
          };
          return client as never;
        },
      },
    );
    t.after(() => manager.shutdown());
    const handle = createHandle(record.acpxRecordId);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await assert.rejects(
        manager.close(handle, { discardPersistentState: true }),
        failure === "unsupported"
          ? {
              code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
              message: `Agent does not support session/close for ${record.acpxRecordId}.`,
            }
          : (error: unknown) => error === backendError,
      );
      const closed = await store.load(record.acpxRecordId);
      assert.equal(closed?.closed, true);
      assert.equal(typeof closed?.closedAt, "string");
      assert.equal(closed?.acpx?.reset_on_next_ensure, true);
      assert.equal(startCalls, attempt);
      assert.equal(closeCalls, attempt);
      assert.equal(closeSessionCalls, failure === "unsupported" ? 0 : attempt);
    }

    let createCalls = 0;
    const freshClient = createModelsClientFactory({})();
    freshClient.createSession = async () => {
      createCalls += 1;
      return { sessionId: "fresh-after-failed-discard" };
    };
    freshClient.loadSession = async () => assert.fail("must not load the discarded session");
    const restarted = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => freshClient as never },
    );
    t.after(() => restarted.shutdown());
    const fresh = await restarted.ensureSession({
      sessionKey: record.acpxRecordId,
      agent: "codex",
      mode: "persistent",
    });
    assert.equal(createCalls, 1);
    assert.equal(fresh.acpSessionId, "fresh-after-failed-discard");
  });
}

test("AcpRuntimeManager applies timeoutMs to backend session shutdown during discard reset", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "discard-timeout-session",
    acpSessionId: "slow-backend-session",
    agentCommand: "claude --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let startCalls = 0;
  let closeCalls = 0;
  let closeSessionCalls = 0;
  const never = new Promise<void>(() => {});
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store, timeoutMs: 5 }),
    {
      clientFactory: () =>
        ({
          start: async () => {
            startCalls += 1;
          },
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          supportsCloseSession: () => true,
          closeSession: async () => {
            closeSessionCalls += 1;
            await never;
          },
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  await assert.rejects(
    async () =>
      await manager.close(createHandle("discard-timeout-session"), {
        discardPersistentState: true,
      }),
    /Timed out after 5ms/,
  );

  assert.equal(startCalls, 1);
  assert.equal(closeSessionCalls, 1);
  assert.equal(closeCalls, 1);
  const closed = await store.load("discard-timeout-session");
  assert.equal(closed?.closed, true);
  assert.equal(typeof closed?.closedAt, "string");
  assert.equal(closed?.acpx?.reset_on_next_ensure, true);
});

test("AcpRuntimeManager fails offline persistent controls clearly when session reuse is unavailable", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "offline-persistent-session",
    acpSessionId: "offline-persistent-backend-session",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let createSessionCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => {
            createSessionCalls += 1;
            return { sessionId: "fresh-offline" };
          },
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => false,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  await assert.rejects(
    async () => await manager.setMode(createHandle("offline-persistent-session"), "plan"),
    /Persistent ACP session offline-persistent-backend-session could not be resumed: agent does not support session\/resume or session\/load/,
  );
  await assert.rejects(
    async () =>
      await manager.setConfigOption(
        createHandle("offline-persistent-session"),
        "approval",
        "manual",
      ),
    /Persistent ACP session offline-persistent-backend-session could not be resumed: agent does not support session\/resume or session\/load/,
  );
  assert.equal(createSessionCalls, 0);
});

test("AcpRuntimeManager surfaces normalized prompt failures", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "error-session",
    acpSessionId: "error-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => {
            throw new AcpxOperationalError("prompt exploded", {
              outputCode: "RUNTIME",
              detailCode: "AGENT_DISCONNECTED",
              origin: "acp",
              retryable: true,
            });
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("error-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-error",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, []);
  assert.deepEqual(result, {
    status: "failed",
    error: {
      code: "RUNTIME",
      detailCode: "AGENT_DISCONNECTED",
      message: "prompt exploded",
      retryable: true,
      origin: "acp",
    },
  });
  const legacyEvents = await collectEvents(
    manager.runTurn({
      handle: createHandle("error-session"),
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-error-legacy",
    }),
  );
  assert.deepEqual(legacyEvents, [
    {
      type: "error",
      code: "RUNTIME",
      detailCode: "AGENT_DISCONNECTED",
      message: "prompt exploded",
      retryable: true,
    },
  ]);
});

test("AcpRuntimeManager rejects unsupported runtime attachment media types", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "attachment-session",
    acpSessionId: "attachment-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  assert.throws(
    () =>
      manager.startTurn({
        handle: createHandle("attachment-session"),
        text: "",
        attachments: [{ mediaType: "application/pdf", data: "Zm9v" }],
        mode: "prompt",
        sessionMode: "persistent",
        requestId: "req-attachment",
      }),
    /Unsupported ACP runtime attachment media type: application\/pdf/,
  );
});

test("AcpRuntimeManager preserves optional-image intent alongside required attachments", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "audio-attachment-session",
    acpSessionId: "audio-attachment-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let capturedPrompt: unknown;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => true,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async (_sessionId: string, input: unknown) => {
            capturedPrompt = input;
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("audio-attachment-session"),
    text: "transcribe",
    attachments: [
      { mediaType: "image/png", data: "cmVzdG9yZWQ=", optional: true },
      { mediaType: "image/png", data: "cmVxdWlyZWQ=" },
      { mediaType: "audio/wav", data: "UklGRg==", optional: true },
    ],
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-audio-attachment",
  });
  const { result } = await collectTurn(turn);

  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.deepEqual(capturedPrompt, [
    { type: "text", text: "transcribe" },
    {
      type: "image",
      mimeType: "image/png",
      data: "cmVzdG9yZWQ=",
      _meta: { "ai.openclaw/optional": true },
    },
    { type: "image", mimeType: "image/png", data: "cmVxdWlyZWQ=" },
    { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
  ]);
});

test(
  "AcpRuntimeManager keeps failed reconnect results pending until PID persistence and client cleanup complete",
  { timeout: 5_000 },
  async (t) => {
    const runtimePid = 424_242;
    let releaseFinalSave!: () => void;
    const finalSaveGate = new Promise<void>((resolve) => {
      releaseFinalSave = resolve;
    });
    let signalFinalSaveStarted!: () => void;
    const finalSaveStarted = new Promise<void>((resolve) => {
      signalFinalSaveStarted = resolve;
    });
    let finalSaveBlocked = false;
    class LeaseRaceSessionStore extends InMemorySessionStore {
      override async save(record: AcpSessionRecord): Promise<void> {
        if (record.pid === runtimePid && !finalSaveBlocked) {
          finalSaveBlocked = true;
          signalFinalSaveStarted();
          await finalSaveGate;
        }
        await super.save(record);
      }
    }

    const record = makeSessionRecord({
      acpxRecordId: "failed-reconnect-lease-session",
      acpSessionId: "stale-backend-session",
      agentCommand: "codex --acp",
      cwd: "/workspace",
      pid: 2_147_483_647,
    });
    const store = new LeaseRaceSessionStore([record]);
    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<void>();
    const closeCompleted = createDeferred<void>();
    let clientCloseCompleted = false;
    let promptCalled = false;
    const client: FakeClient = {
      start: async () => {},
      close: async () => {
        closeEntered.resolve();
        await releaseClose.promise;
        clientCloseCompleted = true;
        closeCompleted.resolve();
      },
      createSession: async () => ({ sessionId: "unused" }),
      loadSession: async () => ({ agentSessionId: "unused" }),
      hasReusableSession: () => false,
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw new Error("saved session cannot be loaded");
      },
      getAgentLifecycleSnapshot: () => ({
        pid: runtimePid,
        startedAt: "2026-01-01T00:01:00.000Z",
        running: true,
      }),
      prompt: async () => {
        promptCalled = true;
        return { stopReason: "end_turn" };
      },
      requestCancelActivePrompt: async () => false,
      hasActivePrompt: () => false,
      setSessionMode: async () => {},
      setSessionConfigOption: async () => {},
      clearEventHandlers: () => {},
      setEventHandlers: () => {},
    };
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => client as never },
    );

    const turn = manager.startTurn({
      handle: createHandle("failed-reconnect-lease-session"),
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-failed-reconnect-lease",
    });
    let emptyStreamReceipt: IteratorResult<AcpRuntimeEvent> | undefined;
    const emptyStreamEnd = turn.events[Symbol.asyncIterator]()
      .next()
      .then((receipt) => {
        emptyStreamReceipt = receipt;
        return receipt;
      });
    let resultSettled = false;
    let persistedPidAtResult: number | undefined;
    let clientClosedAtResult = false;
    let streamAtResult: IteratorResult<AcpRuntimeEvent> | undefined;
    const resultPromise = turn.result.then((result) => {
      resultSettled = true;
      persistedPidAtResult = store.records.get(record.acpxRecordId)?.pid;
      clientClosedAtResult = clientCloseCompleted;
      streamAtResult = emptyStreamReceipt;
      return result;
    });
    const settled = Promise.allSettled([emptyStreamEnd, resultPromise, closeCompleted.promise]);
    const aborted = createDeferred<never>();
    const releaseGates = () => {
      releaseFinalSave();
      releaseClose.resolve();
    };
    const onAbort = () => {
      releaseGates();
      aborted.reject(t.signal.reason);
    };
    t.signal.addEventListener("abort", onAbort, { once: true });
    const waitFor = <T>(pending: Promise<T>): Promise<T> =>
      Promise.race([pending, aborted.promise]);

    try {
      await waitFor(finalSaveStarted);
      await nextTurn();
      assert.equal(resultSettled, false, "the result must wait for PID persistence");
      releaseFinalSave();

      await waitFor(closeEntered.promise);
      // Drain runnable promise work while cleanup remains blocked, without a timed sleep.
      await nextTurn();
      assert.equal(clientCloseCompleted, false);
      assert.equal(resultSettled, false, "the result must wait for client close completion");
      releaseClose.resolve();
      await waitFor(closeCompleted.promise);

      const result = await waitFor(resultPromise);
      assert.deepEqual(result, {
        status: "failed",
        error: {
          code: "RUNTIME",
          detailCode: "SESSION_RESUME_REQUIRED",
          message:
            "Persistent ACP session stale-backend-session could not be resumed: saved session cannot be loaded",
          retryable: true,
          origin: "acp",
        },
      });
      assert.deepEqual(await waitFor(emptyStreamEnd), { done: true, value: undefined });
      assert.deepEqual(streamAtResult, { done: true, value: undefined });
      assert.equal(promptCalled, false);
      assert.equal(persistedPidAtResult, runtimePid);
      assert.equal(clientClosedAtResult, true);
    } finally {
      releaseGates();
      try {
        await waitFor(settled);
      } finally {
        t.signal.removeEventListener("abort", onAbort);
      }
    }
  },
);

test(
  "AcpRuntimeManager closes the stream and client before reporting an unexpected finalization failure",
  { timeout: 5_000 },
  async (t) => {
    const record = makeSessionRecord({
      acpxRecordId: "finalization-failure-session:oneshot:1",
      acpSessionId: "finalization-failure-backend-session",
      agentCommand: "codex --acp",
      cwd: "/workspace",
    });
    const store = new InMemorySessionStore([record]);
    let signalFinalizationHookReached!: () => void;
    const finalizationHookReached = new Promise<void>((resolve) => {
      signalFinalizationHookReached = resolve;
    });
    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<void>();
    const closeCompleted = createDeferred<void>();
    let closeCalls = 0;
    let clientCloseCompleted = false;
    const client: FakeClient = {
      start: async () => {},
      close: async () => {
        closeCalls += 1;
        closeEntered.resolve();
        await releaseClose.promise;
        clientCloseCompleted = true;
        closeCompleted.resolve();
      },
      createSession: async () => ({ sessionId: "unused" }),
      loadSession: async () => ({ agentSessionId: "unused" }),
      hasReusableSession: () => false,
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => ({ agentSessionId: "finalization-failure-agent" }),
      getAgentLifecycleSnapshot: () => ({ running: true }),
      prompt: async () => ({ stopReason: "end_turn" }),
      requestCancelActivePrompt: async () => false,
      hasActivePrompt: () => false,
      setSessionMode: async () => {},
      setSessionConfigOption: async () => {},
      clearEventHandlers: () => {
        signalFinalizationHookReached();
        throw new Error("finalization hook exploded");
      },
      setEventHandlers: () => {},
    };
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      { clientFactory: () => client as never },
    );

    const turn = manager.startTurn({
      handle: createHandle(record.acpxRecordId),
      text: "hello",
      mode: "prompt",
      sessionMode: "oneshot",
      requestId: "req-finalization-failure",
    });
    let emptyStreamReceipt: IteratorResult<AcpRuntimeEvent> | undefined;
    const emptyStreamEnd = turn.events[Symbol.asyncIterator]()
      .next()
      .then((receipt) => {
        emptyStreamReceipt = receipt;
        return receipt;
      });
    let resultSettled = false;
    let clientClosedAtResult = false;
    let streamAtResult: IteratorResult<AcpRuntimeEvent> | undefined;
    const resultPromise = turn.result.then((result) => {
      resultSettled = true;
      clientClosedAtResult = clientCloseCompleted;
      streamAtResult = emptyStreamReceipt;
      return result;
    });
    const settled = Promise.allSettled([emptyStreamEnd, resultPromise, closeCompleted.promise]);
    const aborted = createDeferred<never>();
    const releaseGates = () => releaseClose.resolve();
    const onAbort = () => {
      releaseGates();
      aborted.reject(t.signal.reason);
    };
    t.signal.addEventListener("abort", onAbort, { once: true });
    const waitFor = <T>(pending: Promise<T>): Promise<T> =>
      Promise.race([pending, aborted.promise]);

    try {
      await waitFor(finalizationHookReached);
      await waitFor(closeEntered.promise);
      await nextTurn();
      assert.equal(closeCalls, 1);
      assert.equal(clientCloseCompleted, false);
      assert.equal(resultSettled, false, "finalization failure must wait for client cleanup");
      releaseClose.resolve();
      await waitFor(closeCompleted.promise);

      assert.deepEqual(await waitFor(resultPromise), {
        status: "failed",
        error: {
          code: "RUNTIME",
          message: "finalization hook exploded",
          origin: "runtime",
        },
      });
      assert.deepEqual(await waitFor(emptyStreamEnd), { done: true, value: undefined });
      assert.deepEqual(streamAtResult, { done: true, value: undefined });
      assert.equal(closeCalls, 1);
      assert.equal(clientClosedAtResult, true);
    } finally {
      releaseGates();
      try {
        await waitFor(settled);
      } finally {
        t.signal.removeEventListener("abort", onAbort);
      }
    }
  },
);

test("AcpRuntimeManager fails the turn when the final owner checkpoint throws", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "finalize-persist-session",
    acpSessionId: "finalize-persist-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  let promptFinished = false;
  let savesAfterPrompt = 0;
  class FinalizePersistFailStore extends InMemorySessionStore {
    override async save(next: AcpSessionRecord): Promise<void> {
      if (promptFinished) {
        savesAfterPrompt += 1;
        throw new Error("ENOSPC: no space left on device");
      }
      await super.save(next);
    }
  }
  const store = new FinalizePersistFailStore([record]);
  let closeCalls = 0;
  let handlers: FakeClientHandlers = {};
  const client: FakeClient = {
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { prompt: true },
    },
    start: async () => {},
    close: async () => {
      closeCalls += 1;
    },
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId) => sessionId === "finalize-persist-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "finalize-persist-agent" }),
    getAgentLifecycleSnapshot: () => ({
      pid: 77_001,
      startedAt: "2026-01-01T00:00:00.000Z",
      running: true,
    }),
    prompt: async () => {
      handlers.onSessionUpdate?.({
        sessionId: "finalize-persist-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done" },
        },
      });
      promptFinished = true;
      return { stopReason: "end_turn" };
    },
    waitForSessionUpdatesIdle: async () => {},
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers) => {
      handlers = nextHandlers;
    },
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    { clientFactory: () => client as never },
  );

  const turn = manager.startTurn({
    handle: createHandle("finalize-persist-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-finalize-persist",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(result, {
    status: "failed",
    error: {
      code: "RUNTIME",
      message: "ENOSPC: no space left on device",
      origin: "runtime",
    },
  });
  assert.equal(closeCalls, 1);
  assert.equal(savesAfterPrompt, 2);
  assert.ok(events.some((event) => event.type === "text_delta"));
});

test("AcpRuntimeManager fails persistent turns clearly when session reuse is unavailable", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "persistent-session",
    acpSessionId: "persistent-backend-session",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let createSessionCalls = 0;
  let promptCalls = 0;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => {
            createSessionCalls += 1;
            return { sessionId: "fresh-session" };
          },
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => false,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => {
            promptCalls += 1;
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("persistent-session"),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-persistent",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, []);
  assert.deepEqual(result, {
    status: "failed",
    error: {
      code: "RUNTIME",
      detailCode: "SESSION_RESUME_REQUIRED",
      message:
        "Persistent ACP session persistent-backend-session could not be resumed: agent does not support session/resume or session/load",
      retryable: true,
      origin: "acp",
    },
  });
  assert.equal(createSessionCalls, 0);
  assert.equal(promptCalls, 0);
});

for (const scenario of [
  { command: "openclaw acp", name: undefined, resume: true },
  { command: "custom-launcher", name: "openclaw-acp", resume: true },
  { command: "openclaw acp", name: undefined, resume: false },
]) {
  test(`OpenClaw recovery never replaces missing sessions (${scenario.command}, resume=${scenario.resume})`, async () => {
    const record = makeSessionRecord({
      acpxRecordId: "openclaw-session:oneshot:1",
      acpSessionId: "missing-session",
      agentCommand: scenario.command,
      cwd: "/workspace",
    });
    const store = new InMemorySessionStore([record]);
    const calls: string[] = [];
    const manager = new AcpRuntimeManager(
      createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
      {
        clientFactory: () =>
          ({
            initializeResult: { agentInfo: { name: scenario.name, version: "test" } },
            start: async () => {},
            close: async () => {},
            hasReusableSession: () => false,
            supportsLoadSession: () => true,
            supportsResumeSession: () => scenario.resume,
            resumeSession: async () => {
              calls.push("resume");
              throw Object.assign(new Error("missing session"), { code: -32603 });
            },
            loadSessionWithOptions: async () => {
              calls.push("load");
              return {};
            },
            createSession: async () => {
              calls.push("new");
              return { sessionId: "replacement" };
            },
            prompt: async () => {
              calls.push("prompt");
              return { stopReason: "end_turn" };
            },
            getAgentLifecycleSnapshot: () => ({ running: true }),
            hasActivePrompt: () => false,
            requestCancelActivePrompt: async () => false,
            clearEventHandlers: () => {},
            setEventHandlers: () => {},
          }) as never,
      },
    );
    try {
      const { result } = await collectTurn(
        manager.startTurn({
          handle: createHandle("openclaw-session", record.acpxRecordId),
          text: "hello",
          mode: "prompt",
          sessionMode: "oneshot",
          requestId: "openclaw-reconnect",
        }),
      );
      assert.equal(result.status, "failed");
      assert.deepEqual(calls, ["resume"]);
      assert.equal((await store.load(record.acpxRecordId))?.acpSessionId, "missing-session");
    } finally {
      await manager.shutdown();
    }
  });
}

test("AcpRuntimeManager still falls back to a fresh session for oneshot turns", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "oneshot-session:oneshot:1",
    acpSessionId: "stale-backend-session",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let promptSessionId: string | undefined;
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {},
          close: async () => {},
          createSession: async () => ({
            sessionId: "fresh-session",
            agentSessionId: "fresh-agent",
          }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => false,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async (sessionId: string) => {
            promptSessionId = sessionId;
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        }) as never,
    },
  );

  const turn = manager.startTurn({
    handle: createHandle("oneshot-session", "oneshot-session:oneshot:1"),
    text: "hello",
    mode: "prompt",
    sessionMode: "oneshot",
    requestId: "req-oneshot",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, []);
  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.equal(promptSessionId, "fresh-session");
  const saved = await store.load("oneshot-session:oneshot:1");
  assert.equal(saved?.acpSessionId, "fresh-session");
  assert.equal(saved?.agentSessionId, "fresh-agent");
});

test("AcpRuntimeManager keeps only the replacement session's updates while reconnecting", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "reconnect-updates:oneshot:1",
    acpSessionId: "stale-session",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  let handlers: FakeClientHandlers = {};
  const emitCommands = (sessionId: string, name: string) => {
    handlers.onSessionUpdate?.({
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name, description: `${name} command` }],
      },
    });
  };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () =>
        ({
          start: async () => {
            emitCommands("other-session", "foreign-before-creation");
          },
          close: async () => {},
          createSession: async () => {
            emitCommands("stale-session", "stale-before-response");
            emitCommands("fresh-session", "before-response");
            emitCommands("other-session", "foreign-before-response");
            queueMicrotask(() => {
              queueMicrotask(() => emitCommands("other-session", "foreign-after-response"));
            });
            return { sessionId: "fresh-session" };
          },
          loadSession: async () => ({}),
          hasReusableSession: () => false,
          supportsLoadSession: () => false,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({}),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {
            handlers = {};
          },
          setEventHandlers: (nextHandlers: FakeClientHandlers) => {
            handlers = nextHandlers;
          },
        }) as never,
    },
  );

  const { events, result } = await collectTurn(
    manager.startTurn({
      handle: createHandle("reconnect-updates", "reconnect-updates:oneshot:1"),
      text: "hello",
      mode: "prompt",
      sessionMode: "oneshot",
      requestId: "req-reconnect-updates",
    }),
  );

  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.deepEqual(
    events.flatMap((event) =>
      event.type === "status" ? (event.availableCommands ?? []).map(({ name }) => name) : [],
    ),
    ["before-response"],
  );
  const saved = await store.load("reconnect-updates:oneshot:1");
  assert.equal(saved?.acpSessionId, "fresh-session");
  assert.deepEqual(saved?.acpx?.available_commands, [
    { name: "before-response", description: "before-response command", has_input: false },
  ]);
});

test("AcpRuntimeManager falls back when a kept-open persistent client is no longer reusable", async () => {
  const store = new InMemorySessionStore();
  let firstHandlers: FakeClientHandlers = {};
  let firstClientReusable = true;
  let firstClientCloseCalls = 0;
  let firstClientPromptCalls = 0;
  let secondClientPromptCalls = 0;
  let constructed = 0;

  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        constructed += 1;
        if (constructed === 1) {
          return {
            start: async () => {},
            close: async () => {
              firstClientCloseCalls += 1;
            },
            createSession: async () => ({
              sessionId: "pending-session-id",
              agentSessionId: "pending-agent-id",
            }),
            loadSession: async () => ({ agentSessionId: "unused" }),
            hasReusableSession: () => firstClientReusable,
            supportsLoadSession: () => true,
            supportsResumeSession: () => false,
            loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
            getAgentLifecycleSnapshot: () => ({ running: firstClientReusable }),
            prompt: async () => {
              firstClientPromptCalls += 1;
              return { stopReason: "end_turn" };
            },
            requestCancelActivePrompt: async () => false,
            hasActivePrompt: () => false,
            setSessionMode: async () => {},
            setSessionConfigOption: async () => {},
            clearEventHandlers: () => {
              firstHandlers = {};
            },
            setEventHandlers: (handlers: FakeClientHandlers) => {
              firstHandlers = handlers;
            },
          } as never;
        }

        return {
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "unused" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "resumed-agent-id" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => {
            secondClientPromptCalls += 1;
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "pending-persistent-session",
    agent: "codex",
    mode: "persistent",
  });
  firstHandlers.onSessionUpdate?.({
    sessionId: "pending-session-id",
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "before-disconnect" }],
    },
  });
  firstClientReusable = false;

  const turn = manager.startTurn({
    handle: createHandle("pending-persistent-session", record.acpxRecordId),
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-pending-persistent-session",
  });
  const { events, result } = await collectTurn(turn);

  assert.deepEqual(events, []);
  assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  assert.equal(firstClientCloseCalls, 1);
  assert.equal(firstClientPromptCalls, 0);
  assert.equal(secondClientPromptCalls, 1);
  assert.equal(constructed, 2);
  assert.deepEqual(
    (await manager.getStatus(createHandle("pending-persistent-session"))).availableCommands,
    [{ name: "before-disconnect", hasInput: false }],
  );
});

test("AcpRuntimeManager reuses a kept-open persistent client for controls before the first turn", async () => {
  const store = new InMemorySessionStore();
  let handlers: FakeClientHandlers = {};
  let constructed = 0;
  let createSessionCalls = 0;
  let loadSessionCalls = 0;
  let promptCalls = 0;
  let closeCalls = 0;
  let configCompleted = false;
  let signalConfigStarted!: () => void;
  const configStarted = new Promise<void>((resolve) => {
    signalConfigStarted = resolve;
  });
  let releaseConfig!: () => void;
  const configGate = new Promise<void>((resolve) => {
    releaseConfig = resolve;
  });
  const setModeSessions: string[] = [];
  const setConfigCalls: Array<{ sessionId: string; key: string; value: string }> = [];

  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        constructed += 1;
        return {
          start: async () => {},
          close: async () => {
            closeCalls += 1;
          },
          createSession: async () => {
            createSessionCalls += 1;
            return {
              sessionId: "pending-session-id",
              agentSessionId: "pending-agent-id",
            };
          },
          loadSession: async () => {
            loadSessionCalls += 1;
            return { agentSessionId: "unexpected-agent-id" };
          },
          hasReusableSession: (sessionId: string) => sessionId === "pending-session-id",
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => {
            loadSessionCalls += 1;
            return { agentSessionId: "unexpected-agent-id" };
          },
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async (sessionId: string) => {
            promptCalls += 1;
            assert.equal(sessionId, "pending-session-id");
            assert.equal(configCompleted, true);
            return { stopReason: "end_turn" };
          },
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async (sessionId: string, modeId: string) => {
            assert.equal(modeId, "auto");
            setModeSessions.push(sessionId);
          },
          setSessionConfigOption: async (sessionId: string, key: string, value: string) => {
            setConfigCalls.push({ sessionId, key, value });
            signalConfigStarted();
            handlers.onSessionUpdate?.({
              sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "during-control" }],
              },
            });
            await configGate;
            configCompleted = true;
            return {
              configOptions: [
                {
                  id: key,
                  name: "Approval",
                  type: "select",
                  currentValue: value,
                  options: [{ value, name: "Manual" }],
                },
              ],
            };
          },
          clearEventHandlers: () => {
            handlers = {};
          },
          setEventHandlers: (nextHandlers: FakeClientHandlers) => {
            handlers = nextHandlers;
          },
        } as never;
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "pending-control-session",
    agent: "codex",
    mode: "persistent",
  });
  const handle = createHandle("pending-control-session", record.acpxRecordId);

  await manager.setMode(handle, "auto");
  const configPromise = manager.setConfigOption(handle, "approval", "manual");
  await configStarted;
  const eventsPromise = collectEvents(
    manager.runTurn({
      handle,
      text: "hello",
      mode: "prompt",
      sessionMode: "persistent",
      requestId: "req-pending-control-session",
    }),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseConfig();
  await configPromise;
  const status = await manager.getStatus(handle);
  const events = await eventsPromise;

  assert.deepEqual(events, [{ type: "done", stopReason: "end_turn" }]);
  assert.equal(constructed, 1);
  assert.equal(createSessionCalls, 1);
  assert.equal(loadSessionCalls, 0);
  assert.equal(promptCalls, 1);
  assert.deepEqual(setModeSessions, ["pending-session-id"]);
  assert.deepEqual(setConfigCalls, [
    {
      sessionId: "pending-session-id",
      key: "approval",
      value: "manual",
    },
  ]);
  assert.deepEqual(status.details?.configOptions, [
    {
      id: "approval",
      name: "Approval",
      type: "select",
      currentValue: "manual",
      options: [{ value: "manual", name: "Manual" }],
    },
  ]);
  assert.deepEqual(status.availableCommands, [{ name: "during-control", hasInput: false }]);
  assert.deepEqual(store.records.get(record.acpxRecordId)?.acpx?.desired_config_options, {
    approval: "manual",
  });
  assert.equal(closeCalls, 0);

  await manager.close(handle);

  assert.equal(closeCalls, 1);
});

function createModelsClientFactory(options: {
  models?: SessionModelState;
  onSetSessionModel?: (sessionId: string, modelId: string) => void;
}): () => FakeClient {
  return (): FakeClient => ({
    initializeResult: { protocolVersion: 1 },
    start: async () => {},
    close: async () => {},
    createSession: async () => ({
      sessionId: "models-session",
      agentSessionId: "models-agent",
      ...(options.models !== undefined ? { models: options.models } : {}),
    }),
    loadSession: async () => ({ agentSessionId: "models-agent" }),
    hasReusableSession: () => false,
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "models-agent" }),
    getAgentLifecycleSnapshot: () => ({ pid: 1, startedAt: "now", running: true }),
    prompt: async () => ({ stopReason: "end_turn" }),
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => false,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    setSessionModel: async (sessionId: string, modelId: string) => {
      options.onSetSessionModel?.(sessionId, modelId);
    },
    clearEventHandlers: () => {},
    setEventHandlers: () => {},
  });
}

test("AcpRuntimeManager getStatus surfaces models advertised by the agent", async () => {
  const store = new InMemorySessionStore();
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/tmp", sessionStore: store }),
    {
      clientFactory: createModelsClientFactory({
        models: {
          configId: "model",
          currentModelId: "opus",
          availableModels: [
            { modelId: "opus", name: "Opus" },
            { modelId: "sonnet", name: "Sonnet" },
          ],
        },
      }) as never,
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "models-key",
    agent: "claude",
    mode: "persistent",
  });
  const handle = createHandle(record.acpxRecordId);
  const status = await manager.getStatus(handle);

  assert.deepEqual(status.models, {
    currentModelId: "opus",
    availableModelIds: ["opus", "sonnet"],
  });
});

test("AcpRuntimeManager getStatus omits models when the agent did not advertise any", async () => {
  const store = new InMemorySessionStore();
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/tmp", sessionStore: store }),
    {
      clientFactory: createModelsClientFactory({}) as never,
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "no-models-key",
    agent: "claude",
    mode: "persistent",
  });
  const handle = createHandle(record.acpxRecordId);
  const status = await manager.getStatus(handle);

  assert.equal(status.models, undefined);
});

test("AcpRuntimeManager getStatus.models survives a save/reload cycle", async () => {
  const store = new InMemorySessionStore();
  const factory = createModelsClientFactory({
    models: {
      configId: "model",
      currentModelId: "opus",
      availableModels: [
        { modelId: "opus", name: "Opus" },
        { modelId: "sonnet", name: "Sonnet" },
      ],
    },
  }) as never;

  const initial = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/tmp", sessionStore: store }),
    { clientFactory: factory },
  );
  const record = await initial.ensureSession({
    sessionKey: "persisted-models-key",
    agent: "claude",
    mode: "persistent",
  });
  const handle = createHandle(record.acpxRecordId);
  const beforeStatus = await initial.getStatus(handle);
  assert.deepEqual(beforeStatus.models, {
    currentModelId: "opus",
    availableModelIds: ["opus", "sonnet"],
  });

  const reloaded = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/tmp", sessionStore: store }),
    { clientFactory: factory },
  );
  const afterStatus = await reloaded.getStatus(handle);
  assert.deepEqual(afterStatus.models, beforeStatus.models);
});

test("AcpRuntimeManager forwards sessionOptions to createClient on fresh session", async () => {
  const store = new InMemorySessionStore();
  const factoryCalls: Array<Record<string, unknown>> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: (options) => {
        factoryCalls.push(options);
        return {
          initializeResult: { protocolVersion: 1, agentCapabilities: {} },
          start: async () => {},
          close: async () => {},
          createSession: async () => ({ sessionId: "new-sid", agentSessionId: "agent-sid" }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "system-prompt-session",
    agent: "codex",
    mode: "persistent",
    sessionOptions: { systemPrompt: "Be terse." },
  });

  assert.equal(factoryCalls.length, 1);
  assert.deepEqual(factoryCalls[0]?.sessionOptions, { systemPrompt: "Be terse." });
  assert.deepEqual(record.acpx?.session_options, {
    model: undefined,
    allowed_tools: undefined,
    max_turns: undefined,
    system_prompt: "Be terse.",
    env: undefined,
  });
});

test("AcpRuntimeManager persists sessionOptions { append } and model/allowedTools/maxTurns", async () => {
  const store = new InMemorySessionStore();
  const factoryCalls: Array<Record<string, unknown>> = [];
  const setModelCalls: Array<{ sessionId: string; modelId: string }> = [];
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: (options) => {
        factoryCalls.push(options);
        return {
          initializeResult: { protocolVersion: 1, agentCapabilities: {} },
          start: async () => {},
          close: async () => {},
          createSession: async () => ({
            sessionId: "new-sid",
            agentSessionId: "agent-sid",
            models: {
              configId: "model",
              currentModelId: "default",
              availableModels: [
                { modelId: "default", name: "Default" },
                { modelId: "fast", name: "Fast" },
              ],
            },
          }),
          loadSession: async () => ({ agentSessionId: "unused" }),
          hasReusableSession: () => false,
          supportsLoadSession: () => true,
          supportsResumeSession: () => false,
          loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
          getAgentLifecycleSnapshot: () => ({ running: true }),
          prompt: async () => ({ stopReason: "end_turn" }),
          requestCancelActivePrompt: async () => false,
          hasActivePrompt: () => false,
          setSessionMode: async () => {},
          setSessionModel: async (sessionId: string, modelId: string) => {
            setModelCalls.push({ sessionId, modelId });
          },
          setSessionConfigOption: async () => {},
          clearEventHandlers: () => {},
          setEventHandlers: () => {},
        } as never;
      },
    },
  );

  const sessionOptions = {
    systemPrompt: { append: "Also review tests." },
    model: "fast",
    allowedTools: ["read", "edit"],
    maxTurns: 5,
  };
  const record = await manager.ensureSession({
    sessionKey: "append-session",
    agent: "codex",
    mode: "persistent",
    sessionOptions,
  });

  assert.deepEqual(factoryCalls[0]?.sessionOptions, sessionOptions);
  assert.deepEqual(setModelCalls, [{ sessionId: "new-sid", modelId: "fast" }]);
  assert.equal(record.acpx?.current_model_id, "fast");
  assert.deepEqual(record.acpx?.available_models, ["default", "fast"]);
  assert.deepEqual(record.acpx?.session_options, {
    model: "fast",
    allowed_tools: ["read", "edit"],
    max_turns: 5,
    system_prompt: { append: "Also review tests." },
    env: undefined,
  });
});

test("persistSessionOptions preserves an explicit empty allowedTools list", () => {
  const record = makeSessionRecord({
    acpxRecordId: "empty-tools-session",
    acpSessionId: "empty-tools-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });

  persistSessionOptions(record, { allowedTools: [] });

  assert.deepEqual(record.acpx?.session_options, {
    model: undefined,
    allowed_tools: [],
    max_turns: undefined,
    system_prompt: undefined,
    env: undefined,
  });
});

test("disallowedTools persists, restores, and merges with explicit-empty precedence", () => {
  const record = makeSessionRecord({
    acpxRecordId: "deny-list-session",
    acpSessionId: "deny-list-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });

  persistSessionOptions(record, { disallowedTools: ["Bash"] });
  assert.deepEqual(record.acpx?.session_options, {
    model: undefined,
    allowed_tools: undefined,
    disallowed_tools: ["Bash"],
    max_turns: undefined,
    system_prompt: undefined,
    env: undefined,
  });
  const stored = sessionOptionsFromRecord(record);
  assert.deepEqual(stored, { disallowedTools: ["Bash"] });

  // Reconnect options that omit the deny list keep the saved one.
  assert.deepEqual(mergeSessionOptions({ model: "fast" }, stored), {
    model: "fast",
    disallowedTools: ["Bash"],
  });
  assert.deepEqual(mergeSessionOptions({ disallowedTools: undefined }, stored), {
    disallowedTools: ["Bash"],
  });
  // An explicit list, including an empty one, takes precedence.
  assert.deepEqual(mergeSessionOptions({ disallowedTools: [] }, stored), { disallowedTools: [] });
  assert.deepEqual(mergeSessionOptions({ disallowedTools: ["Write"] }, stored), {
    disallowedTools: ["Write"],
  });

  persistSessionOptions(record, { disallowedTools: [] });
  assert.deepEqual(record.acpx?.session_options?.disallowed_tools, []);
  assert.deepEqual(sessionOptionsFromRecord(record), { disallowedTools: [] });

  persistSessionOptions(record, { model: "fast" });
  assert.equal(Object.hasOwn(record.acpx?.session_options ?? {}, "disallowed_tools"), false);
  assert.deepEqual(sessionOptionsFromRecord(record), { model: "fast" });
});

test("persistSessionOptions preserves session env as a serialized record", () => {
  const record = makeSessionRecord({
    acpxRecordId: "env-session",
    acpSessionId: "env-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });

  const env = Object.fromEntries([
    ["__proto__", "session-literal-value"],
    ["GIT_AUTHOR_EMAIL", "agent-pm@example.local"],
    ["GIT_COMMITTER_NAME", "Agent PM"],
  ]);
  persistSessionOptions(record, { env });

  assert.deepEqual(record.acpx?.session_options, {
    model: undefined,
    allowed_tools: undefined,
    max_turns: undefined,
    system_prompt: undefined,
    env,
  });
  const persistedEnv = record.acpx?.session_options?.env;
  assert.ok(persistedEnv);
  assert.equal(Object.hasOwn(persistedEnv, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(persistedEnv), Object.prototype);
  assert.equal(JSON.stringify(persistedEnv), JSON.stringify(env));
});

test("sessionOptionsFromRecord restores session env from a persisted record", () => {
  const env = Object.fromEntries([
    ["__proto__", "restored-literal-value"],
    ["GIT_AUTHOR_EMAIL", "restored-pm@example.local"],
  ]);
  const record = makeSessionRecord({
    acpxRecordId: "env-restore-session",
    acpSessionId: "env-restore-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
    acpx: {
      session_options: {
        env,
      },
    },
  });

  const restored = sessionOptionsFromRecord(record);
  assert.deepEqual(restored?.env, env);
  assert.ok(restored?.env);
  assert.equal(Object.hasOwn(restored.env, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(restored.env), Object.prototype);
});

const literalSystemPromptCases: Array<{
  label: string;
  input: SystemPromptOption;
  expected: SystemPromptOption | undefined;
}> = [
  { label: "whitespace replacement", input: " \t\n", expected: " \t\n" },
  {
    label: "whitespace append",
    input: { append: " \t\n" },
    expected: { append: " \t\n" },
  },
  { label: "padded replacement", input: "  guidance\t ", expected: "  guidance\t " },
  {
    label: "padded append",
    input: { append: "  guidance\t " },
    expected: { append: "  guidance\t " },
  },
  { label: "empty replacement", input: "", expected: undefined },
  { label: "empty append", input: { append: "" }, expected: undefined },
];

test("persistSessionOptions preserves raw nonempty system prompts and omits empty prompts", () => {
  for (const scenario of literalSystemPromptCases) {
    const record = makeSessionRecord({
      acpxRecordId: "literal-prompt-session",
      acpSessionId: "literal-prompt-sid",
      agentCommand: "codex --acp",
      cwd: "/workspace",
    });

    persistSessionOptions(record, { systemPrompt: scenario.input });

    assert.deepEqual(
      record.acpx?.session_options?.system_prompt,
      scenario.expected,
      scenario.label,
    );
    if (scenario.expected === undefined) {
      assert.equal(record.acpx?.session_options, undefined, scenario.label);
    } else {
      assert.equal(
        JSON.stringify(record.acpx?.session_options?.system_prompt),
        JSON.stringify(scenario.expected),
        scenario.label,
      );
    }
  }
});

test("sessionOptionsFromRecord restores raw nonempty prompts from independently seeded records", () => {
  for (const scenario of literalSystemPromptCases) {
    const record = makeSessionRecord({
      acpxRecordId: "literal-prompt-restore-session",
      acpSessionId: "literal-prompt-restore-sid",
      agentCommand: "codex --acp",
      cwd: "/workspace",
      acpx: { session_options: { system_prompt: scenario.input } },
    });

    const restored = sessionOptionsFromRecord(record);

    assert.deepEqual(restored?.systemPrompt, scenario.expected, scenario.label);
    if (scenario.expected === undefined) {
      assert.equal(restored, undefined, scenario.label);
    }
  }
});

test("mergeSessionOptions merges session env per key with preferred overriding fallback", () => {
  const merged = mergeSessionOptions(
    {
      env: {
        GIT_AUTHOR_EMAIL: "preferred@example.local",
        PREFERRED_ONLY: "preferred",
      },
    },
    {
      env: {
        GIT_AUTHOR_EMAIL: "fallback@example.local",
        FALLBACK_ONLY: "fallback",
      },
    },
  );

  assert.deepEqual(merged?.env, {
    GIT_AUTHOR_EMAIL: "preferred@example.local",
    PREFERRED_ONLY: "preferred",
    FALLBACK_ONLY: "fallback",
  });
});

test("AcpRuntimeManager ignores sessionOptions when reusing an existing persistent record", async () => {
  const existing = makeSessionRecord({
    acpxRecordId: "reuse-key",
    acpSessionId: "sid-existing",
    agentCommand: "codex --acp",
    cwd: "/workspace",
    closed: true,
    closedAt: "2026-01-01T00:05:00.000Z",
  });
  const store = new InMemorySessionStore([existing]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
    {
      clientFactory: () => {
        throw new Error("clientFactory should not be called when reusing");
      },
    },
  );

  const record = await manager.ensureSession({
    sessionKey: "reuse-key",
    agent: "codex",
    mode: "persistent",
    cwd: "/workspace",
    sessionOptions: { systemPrompt: "ignored" },
  });

  assert.equal(record.acpSessionId, "sid-existing");
  assert.equal(record.acpx?.session_options, undefined);
});

test("AcpRuntimeManager getStatus surfaces token usage breakdowns and available commands", async () => {
  const record = makeSessionRecord(
    {
      acpxRecordId: "usage-status:1",
      acpSessionId: "usage-sid",
      agentCommand: "claude --acp",
      cwd: "/workspace",
      cumulative_token_usage: {
        input_tokens: 1000,
        output_tokens: 250,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 100,
        thought_tokens: 75,
        total_tokens: 1325,
      },
      cumulative_cost: {
        amount: 0.0123,
        currency: "USD",
      },
      request_token_usage: {
        "msg-1": {
          input_tokens: 500,
          output_tokens: 125,
          thought_tokens: 25,
          total_tokens: 650,
        },
        "msg-2": {
          input_tokens: 500,
          output_tokens: 125,
          thought_tokens: 50,
          total_tokens: 675,
        },
      },
    },
    { defaultAcpx: false },
  );
  record.acpx = {
    available_commands: [
      { name: "/compact", description: "Compact context", has_input: false },
      { name: "/clear", has_input: false },
      { name: "/cost", description: "Show cost", has_input: true },
    ],
  };

  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
  );

  const status = await manager.getStatus(createHandle("usage-status:1"));

  assert.deepEqual(status.usage, {
    cumulative: {
      inputTokens: 1000,
      outputTokens: 250,
      cachedReadTokens: 800,
      cachedWriteTokens: 100,
      thoughtTokens: 75,
      totalTokens: 1325,
    },
    cost: {
      amount: 0.0123,
      currency: "USD",
    },
    perRequest: {
      "msg-1": { inputTokens: 500, outputTokens: 125, thoughtTokens: 25, totalTokens: 650 },
      "msg-2": { inputTokens: 500, outputTokens: 125, thoughtTokens: 50, totalTokens: 675 },
    },
  });

  assert.deepEqual(status.availableCommands, [
    { name: "/compact", description: "Compact context", hasInput: false },
    { name: "/clear", hasInput: false },
    { name: "/cost", description: "Show cost", hasInput: true },
  ]);
});

test("AcpRuntimeManager getStatus omits usage and availableCommands when the record carries neither", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "empty-status:1",
    acpSessionId: "empty-sid",
    agentCommand: "gemini --acp",
    cwd: "/workspace",
  });
  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
  );

  const status = await manager.getStatus(createHandle("empty-status:1"));

  assert.equal(status.usage, undefined);
  assert.equal(status.availableCommands, undefined);
});

test("AcpRuntimeManager getStatus accepts legacy available command names", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "legacy-commands:1",
    acpSessionId: "legacy-commands-sid",
    agentCommand: "codex --acp",
    cwd: "/workspace",
  });
  record.acpx = {
    available_commands: ["/compact", "/clear"] as never,
  };

  const store = new InMemorySessionStore([record]);
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: store }),
  );

  const status = await manager.getStatus(createHandle("legacy-commands:1"));

  assert.deepEqual(status.availableCommands, [{ name: "/compact" }, { name: "/clear" }]);
});

function createSteeringClient(options: {
  initializeResult: Record<string, unknown>;
  steerOutcome?: string;
  rejectSteerBeforeWrite?: boolean;
  cancelInitial?: boolean;
  timeoutSteer?: boolean;
}) {
  let handlers: FakeClientHandlers = {};
  const prompts: Array<{
    text: string;
    steer: boolean;
    release: (usage: Record<string, unknown>) => void;
  }> = [];
  const promptWritten = createDeferred<void>();
  const steerRequests: unknown[] = [];
  const client = {
    initializeResult: options.initializeResult,
    start: async () => {},
    close: async () => {},
    createSession: async () => ({ sessionId: "unused" }),
    loadSession: async () => ({ agentSessionId: "unused" }),
    hasReusableSession: (sessionId: string) => sessionId === "steer-sid",
    supportsLoadSession: () => true,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => ({ agentSessionId: "unused" }),
    getAgentLifecycleSnapshot: () => ({ running: true }),
    prompt: async (
      _sessionId: string,
      input: unknown,
      onRequestWritten?: () => Promise<void> | void,
      _onElicitation?: unknown,
      _onPermissionRequest?: unknown,
      _authority?: unknown,
      promptOptions?: { steer?: boolean },
    ) => {
      if (promptOptions?.steer && options.rejectSteerBeforeWrite) {
        throw new Error("unsupported steer content");
      }
      const response = createDeferred<Record<string, unknown>>();
      const text = typeof input === "string" ? input : JSON.stringify(input);
      prompts.push({ text, steer: promptOptions?.steer === true, release: response.resolve });
      await onRequestWritten?.();
      promptWritten.resolve();
      handlers.onSessionUpdate?.({
        sessionId: "steer-sid",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply:${text}` },
        },
      });
      const usage = await response.promise;
      if (options.timeoutSteer && promptOptions?.steer) {
        throw new TimeoutError(1000);
      }
      const cancelled = options.cancelInitial && !promptOptions?.steer;
      return { stopReason: cancelled ? "cancelled" : "end_turn", usage };
    },
    steer: async (sessionId: string, prompt: unknown) => {
      steerRequests.push({ sessionId, prompt });
      return options.steerOutcome;
    },
    waitForSessionUpdatesIdle: async () => {},
    requestCancelActivePrompt: async () => false,
    hasActivePrompt: () => prompts.length > 0,
    setSessionMode: async () => {},
    setSessionConfigOption: async () => {},
    clearEventHandlers: () => {
      handlers = {};
    },
    setEventHandlers: (nextHandlers: FakeClientHandlers) => {
      handlers = nextHandlers;
    },
  };
  const sendUsage = (inputTokens: number, outputTokens: number) =>
    handlers.onSessionUpdate?.({
      sessionId: "steer-sid",
      update: {
        sessionUpdate: "usage_update",
        used: inputTokens + outputTokens,
        size: 1000,
        _meta: { usage: { inputTokens, outputTokens } },
        cost: { amount: 0.125, currency: "USD" },
      },
    });
  return { client, prompts, promptWritten, steerRequests, sendUsage };
}

function createSteeringManager(
  client: unknown,
  turnCompletion?: AcpRuntimeOptions["turnCompletion"],
) {
  const store = new InMemorySessionStore([
    makeSessionRecord({
      acpxRecordId: "steer-session",
      acpSessionId: "steer-sid",
      agentCommand: "agy acp",
      cwd: "/workspace",
    }),
  ]);
  const manager = new AcpRuntimeManager(
    { ...createRuntimeOptions({ cwd: "/workspace", sessionStore: store }), turnCompletion },
    { clientFactory: () => client as never },
  );
  const turn = manager.startTurn({
    handle: createHandle("steer-session"),
    text: "write facts",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "req-first",
  });
  return { store, manager, turn };
}

const antigravityInitializeResult = {
  protocolVersion: 1,
  agentCapabilities: { _meta: { antigravity: { tier: true } } },
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
};

test("AcpRuntimeManager steers an active turn with a concurrent prompt and settles after the last prompt", async () => {
  await checkConcurrentSteering("ordered");
  await checkConcurrentSteering("late-notification");
  await checkConcurrentSteering("notification-only");
  await checkConcurrentSteering("notification-only", "");
  await checkConcurrentSteering("unanswered");
});

async function checkConcurrentSteering(
  scenario: "ordered" | "late-notification" | "notification-only" | "unanswered",
  steerId = "req-steer",
) {
  const cancelInitial = scenario !== "ordered";
  const fake = createSteeringClient({
    initializeResult: antigravityInitializeResult,
    cancelInitial,
    timeoutSteer: scenario === "unanswered",
  });
  const releaseIdle = createDeferred<void>();
  const selected: string[] = [];
  const drains: string[] = [];
  const { store, manager, turn } = createSteeringManager(
    {
      ...fake.client,
      async flushSessionUpdates() {
        drains.push("flush");
      },
      async waitForSessionUpdatesIdle(options?: { idleMs?: number }) {
        if (!options?.idleMs) {
          return;
        }
        drains.push("idle");
        await releaseIdle.promise;
        if (scenario === "late-notification") {
          fake.sendUsage(3, 5);
        }
      },
    },
    {
      sessionUpdates: ({ acpxRecordId, sessionKey, sessionId }) => {
        assert.equal(acpxRecordId, "steer-session");
        assert.equal(sessionKey, "steer-session");
        selected.push(sessionId);
        return "ordered";
      },
    },
  );
  const collected = collectTurn(turn);
  await fake.promptWritten.promise;

  await manager.steerTurn({
    handle: createHandle("steer-session"),
    requestId: steerId,
    text: "stop now",
  });
  assert.deepEqual(
    fake.prompts.map((prompt) => [prompt.text, prompt.steer]),
    [
      ["write facts", false],
      ["stop now", true],
    ],
  );

  let settled = false;
  void turn.result.then(() => {
    settled = true;
  });
  fake.prompts[0].release({ inputTokens: 3, outputTokens: 5 });
  await nextTurn();
  await nextTurn();
  assert.equal(settled, false, "the turn stays active while the steered prompt runs");
  if (scenario === "notification-only" || scenario === "unanswered") {
    releaseIdle.resolve();
    await nextTurn();
    fake.sendUsage(7, 11);
    fake.prompts[1].release({});
  } else {
    fake.prompts[1].release({ inputTokens: 7, outputTokens: 11 });
  }

  await nextTurn();
  if (scenario === "late-notification") {
    assert.equal(settled, false, "cancellation still waits for late updates");
  }
  releaseIdle.resolve();
  const { events, result } = await collected;
  assert.deepEqual(selected, ["steer-sid"]);
  if (scenario === "unanswered") {
    assert.deepEqual(drains, ["idle", "idle"]);
    assert.equal(result.status, "failed");
    assert.equal(result.error.code, "TIMEOUT");
  } else {
    assert.deepEqual(drains, [cancelInitial ? "idle" : "flush", "flush"]);
    assert.deepEqual(result, { status: "completed", stopReason: "end_turn" });
  }
  assert.deepEqual(
    events.flatMap((event) => (event.type === "text_delta" ? [event.text] : [])),
    ["reply:write facts", "reply:stop now"],
  );
  const saved = await store.load("steer-session");
  assert.equal(saved?.lastRequestId, steerId);
  const perRequest = saved?.request_token_usage ?? {};
  assert.deepEqual(
    Object.keys(perRequest).toSorted(),
    steerId ? ["req-first", steerId] : ["req-first"],
  );
  assert.equal(perRequest["req-first"].input_tokens, 3);
  assert.equal(perRequest["req-first"].output_tokens, 5);
  if (steerId) {
    assert.equal(perRequest[steerId].input_tokens, 7);
    assert.equal(perRequest[steerId].output_tokens, 11);
  }
  assert.equal(saved?.cumulative_token_usage.input_tokens, 7);
  assert.equal(saved?.cumulative_token_usage.output_tokens, 11);
  if (cancelInitial) {
    const { usage } = await manager.getStatus(createHandle("steer-session"));
    assert.equal(usage?.cumulative?.inputTokens, 7);
    assert.equal(usage?.perRequest?.[steerId]?.outputTokens, steerId ? 11 : undefined);
    assert.deepEqual(usage?.cost, { amount: 0.125, currency: "USD" });
  }
  if (result.status === "completed") {
    assert.deepEqual(saved?.agentInfo, { name: "Antigravity ACP Server", version: "1.5.25" });
  }
  await assert.rejects(
    manager.steerTurn({ handle: createHandle("steer-session"), requestId: "late", text: "x" }),
    { code: "ACP_TURN_NOT_ACTIVE" },
  );
}

test("AcpRuntimeManager rejects steering before sending anything when the agent cannot steer", async () => {
  const fake = createSteeringClient({
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: "antigravity-acp", version: "2.0.0" },
    },
  });
  const { manager, turn } = createSteeringManager(fake.client);
  const collected = collectTurn(turn);
  await fake.promptWritten.promise;

  await assert.rejects(
    manager.steerTurn({ handle: createHandle("steer-session"), requestId: "r", text: "x" }),
    { code: "ACP_STEERING_UNSUPPORTED" },
  );
  assert.equal(fake.prompts.length, 1);
  assert.deepEqual(fake.steerRequests, []);
  fake.prompts[0].release({});
  assert.equal((await collected).result.status, "completed");
});

test("AcpRuntimeManager refuses steering before dispatch for standalone antigravity-acp 1.5.2", async () => {
  const fake = createSteeringClient({
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      },
      agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.5.2" },
    },
  });
  const { manager, turn } = createSteeringManager(fake.client);
  const collected = collectTurn(turn);
  await fake.promptWritten.promise;

  const handle = createHandle("steer-session");
  await assert.rejects(manager.steerTurn({ handle, requestId: "req-steer", text: "stop now" }), {
    code: "ACP_STEERING_UNSUPPORTED",
  });
  assert.equal(fake.prompts.length, 1);
  assert.deepEqual(fake.steerRequests, []);
  fake.prompts[0].release({});
  assert.equal((await collected).result.status, "completed");
});

test("AcpRuntimeManager steers through _session/steering when the agent advertises it", async () => {
  for (const [outcome, expected] of [
    ["injected", undefined],
    ["promptRequired", "ACP_TURN_NOT_ACTIVE"],
  ] as const) {
    const fake = createSteeringClient({
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: "claude-agent-acp", version: "0.30.0" },
        _meta: { steering: { supported: true } },
      },
      steerOutcome: outcome,
    });
    const { store, manager, turn } = createSteeringManager(fake.client);
    const collected = collectTurn(turn);
    await fake.promptWritten.promise;

    const steer = manager.steerTurn({
      handle: createHandle("steer-session"),
      requestId: "req-steer",
      text: "use tabs",
    });
    if (expected) {
      await assert.rejects(steer, { code: expected });
    } else {
      await steer;
    }
    assert.equal(fake.steerRequests.length, 1);
    assert.equal(fake.prompts.length, 1);
    fake.prompts[0].release({});
    assert.equal((await collected).result.status, "completed");
    const saved = await store.load("steer-session");
    assert.equal(saved?.lastRequestId, expected ? "req-first" : "req-steer");
    assert.deepEqual(saved?.initializeMeta, { steering: { supported: true } });
  }
});

test("AcpRuntimeManager keeps the active turn when a steer fails before it is sent", async () => {
  const fake = createSteeringClient({
    initializeResult: antigravityInitializeResult,
    rejectSteerBeforeWrite: true,
  });
  const { store, manager, turn } = createSteeringManager(fake.client);
  const collected = collectTurn(turn);
  await fake.promptWritten.promise;

  await assert.rejects(
    manager.steerTurn({ handle: createHandle("steer-session"), requestId: "r", text: "x" }),
    /unsupported steer content/,
  );
  fake.prompts[0].release({});
  assert.deepEqual((await collected).result, { status: "completed", stopReason: "end_turn" });
  const saved = await store.load("steer-session");
  assert.equal(saved?.lastRequestId, "req-first");
  assert.deepEqual(
    saved?.messages.filter((message) => typeof message === "object" && "User" in message),
    [{ User: { id: "req-first", content: [{ Text: "write facts" }] } }],
  );
});

test("AcpRuntimeManager rejects steering when no turn is active", async () => {
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: "/workspace", sessionStore: new InMemorySessionStore() }),
  );
  await assert.rejects(
    manager.steerTurn({ handle: createHandle("idle-session"), requestId: "r", text: "x" }),
    { code: "ACP_TURN_NOT_ACTIVE" },
  );
});

test(
  "AcpRuntimeManager stops an agent that never answers session/cancel",
  {
    timeout: 30_000,
  },
  async () => {
    await withTempDir("acpx-cancel-deadline-", async (cwd) => {
      const spawned: number[] = [];
      const exited: number[] = [];
      const mockAgentPath = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
      const manager = new AcpRuntimeManager(
        {
          ...createRuntimeOptions({
            cwd,
            sessionStore: createFileSessionStore({ stateDir: path.join(cwd, "state") }),
            agentRegistry: createAgentRegistry({
              overrides: {
                // The agent receives session/cancel but keeps the prompt running.
                fixture: [
                  process.execPath,
                  mockAgentPath,
                  "--supports-load-session",
                  "--cancel-delay-ms",
                  "600000",
                ],
              },
            }),
          }),
          processLifecycle: {
            onSpawned: (started) => void spawned.push(started.pid),
            onExit: (exit) => void exited.push(exit.pid),
          },
        },
        { cancelDeadlineMs: 200 },
      );
      try {
        const ensure = { sessionKey: "frozen", agent: "fixture", mode: "persistent", cwd } as const;
        const record = await manager.ensureSession(ensure);
        const turnInput = {
          handle: createHandle("frozen", record.acpxRecordId),
          mode: "prompt",
          sessionMode: "persistent",
        } as const;

        const frozen = manager.startTurn({
          ...turnInput,
          text: "sleep 60000",
          requestId: "frozen",
        });
        const collected = collectTurn(frozen);
        await frozen.promptStarted;
        await frozen.cancel();
        const { result } = await collected;
        assert.equal(result.status, "failed");
        assert.match(
          result.status === "failed" ? result.error.message : "",
          /did not answer session\/cancel within 200ms/,
        );
        assert.ok(spawned.length > 0);
        assert.deepEqual(
          spawned.filter((pid) => !exited.includes(pid)),
          [],
          "frozen agent was not stopped",
        );

        const next = manager.startTurn({ ...turnInput, text: "echo after", requestId: "after" });
        assert.equal((await collectTurn(next)).result.status, "completed");
        assert.equal((await manager.ensureSession(ensure)).acpSessionId, record.acpSessionId);
      } finally {
        await manager.shutdown();
      }
    });
  },
);
