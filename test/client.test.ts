import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import {
  methods,
  type AnyMessage,
  type ClientConnection,
  type ClientCapabilities,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk/unstable";
import {
  AcpClient,
  buildAgentSpawnOptions,
  buildQoderAcpCommandArgs,
  parseAcpJsonMessageLine,
  resolveClaudeCodeSettingSources,
  resolveAgentCloseAfterStdinEndMs,
  shouldIgnoreNonJsonAgentOutputLine,
} from "../src/acp/client.js";
import { withTimeout } from "../src/async-control.js";
import {
  AgentDisconnectedError,
  AgentSpawnError,
  AgentStartupError,
  AuthPolicyError,
  PermissionDeniedError,
  PermissionPromptUnavailableError,
  UnsupportedPromptContentError,
} from "../src/errors.js";
import { AcpRuntimeManager } from "../src/runtime/engine/manager.js";
import { runPromptTurn } from "../src/runtime/engine/prompt-turn.js";
import { connectAndLoadSession } from "../src/runtime/engine/reconnect.js";
import { createSessionConversation } from "../src/session/conversation-model.js";
import type { AcpPermissionDecision, AcpProcessStarted } from "../src/types.js";
import {
  createRuntimeOptions,
  InMemorySessionStore,
  makeSessionRecord,
} from "./runtime-test-helpers.js";
import { withMockedReadline, withTtyState } from "./tty-test-helpers.js";

test("parseAcpJsonMessageLine ignores non-object JSON values", () => {
  for (const line of ["1", "null", '"diagnostic"', "[]", "[{}]"]) {
    assert.equal(parseAcpJsonMessageLine(line), undefined);
  }
});

test("parseAcpJsonMessageLine preserves object-shaped protocol values", () => {
  assert.deepEqual(parseAcpJsonMessageLine('{"jsonrpc":"2.0","method":"session/update"}'), {
    jsonrpc: "2.0",
    method: "session/update",
  });
});

type ClientInternals = {
  resolveAgentLaunchPlan?: (
    epoch: number,
  ) => Promise<{ spawnCommand: string; args: string[]; spawnOptions: { env: NodeJS.ProcessEnv } }>;
  createTappedStream?: (base: {
    readable: ReadableStream<AnyMessage>;
    writable: WritableStream<AnyMessage>;
  }) => {
    readable: ReadableStream<AnyMessage>;
    writable: WritableStream<AnyMessage>;
  };
  createConnection?: (
    stream: {
      readable: ReadableStream<AnyMessage>;
      writable: WritableStream<AnyMessage>;
    },
    launch: { devinAcp: boolean },
    capabilities: ClientCapabilities,
  ) => ClientConnection;
  selectAuthMethod?: (methods: Array<{ id: string }>) =>
    | {
        methodId: string;
        credential: string;
        source: "env" | "config";
      }
    | undefined;
  authenticateIfRequired?: (
    connection: {
      agent: { request: (method: string, params: { methodId: string }) => Promise<void> };
    },
    methods: Array<{ id: string }>,
  ) => Promise<void>;
  handlePermissionRequest?: (
    params: RequestPermissionRequest,
  ) => Promise<RequestPermissionResponse>;
  handleReadTextFile?: (params: {
    sessionId: string;
    path: string;
    line?: number | null;
    limit?: number | null;
  }) => Promise<{ content: string }>;
  handleWriteTextFile?: (params: {
    sessionId: string;
    path: string;
    content: string;
  }) => Promise<Record<string, never>>;
  handleCreateTerminal?: (params: {
    sessionId: string;
    command: string;
    args?: string[];
  }) => Promise<{ terminalId: string }>;
  notePromptPermissionFailure?: (
    sessionId: string,
    error: PermissionPromptUnavailableError,
  ) => void;
  consumePromptPermissionFailure?: (
    sessionId: string,
  ) => PermissionPromptUnavailableError | undefined;
  handleSessionUpdate?: (notification: { sessionId: string }) => Promise<void>;
  waitForSessionUpdateDrain?: (idleMs: number, timeoutMs: number) => Promise<void>;
  recordAgentExit?: (
    child: ClientInternals["agent"],
    reason: "process_exit" | "process_close" | "pipe_close" | "connection_close",
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ) => void;
  attachAgentLifecycleObservers?: (
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    startedProcess: AcpProcessStarted,
    exitNotificationBarrier: Promise<void>,
  ) => void;
  filesystem?: {
    readTextFile: (params: {
      sessionId: string;
      path: string;
      line?: number | null;
      limit?: number | null;
    }) => Promise<{ content: string }>;
    writeTextFile: (params: {
      sessionId: string;
      path: string;
      content: string;
    }) => Promise<Record<string, never>>;
  };
  terminalManager?: {
    shutdown: () => Promise<void>;
    waitForTerminalExit?: (params: { sessionId: string; terminalId: string }) => Promise<unknown>;
    createTerminal?: (params: {
      sessionId: string;
      command: string;
      args?: string[];
    }) => Promise<{ terminalId: string }>;
  };
  cancel?: (sessionId: string) => Promise<void>;
  connection?: unknown;
  agent?: {
    pid?: number;
    killed?: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdin: PassThrough & { destroyed: boolean; end: () => void; destroy: () => void };
    stdout: PassThrough & { destroyed: boolean; destroy: () => void };
    stderr: PassThrough & { destroyed: boolean; destroy: () => void };
    kill: (signal?: NodeJS.Signals) => void;
    unref: () => void;
  };
  activePrompt?:
    | {
        sessionId: string;
        promise: Promise<{ stopReason: "end_turn" | "cancelled" }>;
        elicitationController?: AbortController;
      }
    | undefined;
  cancellingSessionIds: Set<string>;
  promptPermissionFailures: Map<string, PermissionPromptUnavailableError>;
  initResult?: Partial<InitializeResponse>;
  loadedSessionId?: string;
  lastKnownPid?: number;
  agentStartedAt?: string;
  closing: boolean;
  observedSessionUpdates: number;
  processedSessionUpdates: number;
  suppressSessionUpdates: boolean;
};

test("buildAgentSpawnOptions normalizes auth env keys and preserves existing values", () => {
  withEnv(
    {
      ACPX_AUTH_API_TOKEN: "existing-prefixed",
      API_TOKEN: "existing-normalized",
    },
    () => {
      const options = buildAgentSpawnOptions("/tmp/acpx-agent", {
        "api-token": "from-config",
        EXPLICIT_KEY: "explicit",
        "bad=key": "ignored-for-raw-key",
        empty: "   ",
      });

      assert.equal(options.cwd, "/tmp/acpx-agent");
      assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
      assert.equal(options.windowsHide, true);
      assert.equal(options.env.ACPX_AUTH_API_TOKEN, "existing-prefixed");
      assert.equal(options.env.API_TOKEN, "existing-normalized");
      assert.equal(options.env.EXPLICIT_KEY, "explicit");
      assert.equal(options.env.ACPX_AUTH_EXPLICIT_KEY, "explicit");
      assert.equal(options.env["bad=key"], undefined);
      assert.equal(options.env.ACPX_AUTH_BAD_KEY, "ignored-for-raw-key");
      assert.equal(options.env.empty, undefined);
    },
  );
});

for (const command of [
  "qoder",
  "qodercli",
  "/opt/test/bin/Qoder.cmd",
  "/opt/test/bin/Qodercli.exe",
]) {
  test(`resolveAgentCloseAfterStdinEndMs gives ${command} extra EOF shutdown grace`, () => {
    assert.equal(resolveAgentCloseAfterStdinEndMs(`${command} --acp`), 750);
    assert.equal(resolveAgentCloseAfterStdinEndMs("node ./test/mock-agent.js"), 100);
  });

  test(`shouldIgnoreNonJsonAgentOutputLine filters only known ${command} shutdown chatter`, () => {
    for (const line of [
      "Received interrupt signal. Cleaning up resources...",
      "Cleanup completed. Exiting...",
    ]) {
      assert.equal(shouldIgnoreNonJsonAgentOutputLine(`${command} --acp`, line), true);
      assert.equal(shouldIgnoreNonJsonAgentOutputLine("node ./test/mock-agent.js", line), false);
    }
    assert.equal(
      shouldIgnoreNonJsonAgentOutputLine(`${command} --acp`, "unexpected non-json output"),
      false,
    );
  });
}

test("buildQoderAcpCommandArgs forwards allowed-tools and max-turns", () => {
  assert.deepEqual(
    buildQoderAcpCommandArgs(["--acp"], {
      sessionOptions: {
        allowedTools: ["Read", "Grep", "custom_tool"],
        maxTurns: 9,
      },
    }),
    ["--acp", "--max-turns=9", "--allowed-tools=READ,GREP,custom_tool"],
  );
});

test("buildQoderAcpCommandArgs preserves explicit qoder startup flags", () => {
  assert.deepEqual(
    buildQoderAcpCommandArgs(
      ["--acp", "--max-turns=3", "--allowed-tools=READ", "--disallowed-tools=BASH"],
      {
        sessionOptions: {
          allowedTools: ["Write"],
          maxTurns: 7,
        },
      },
    ),
    ["--acp", "--max-turns=3", "--allowed-tools=READ", "--disallowed-tools=BASH"],
  );
});

test("AcpClient prefers env auth credentials over config credentials", async () => {
  await withEnv(
    {
      ACPX_AUTH_API_TOKEN: "from-env",
    },
    async () => {
      const client = makeClient({
        authCredentials: {
          API_TOKEN: "from-config",
          second_method: "fallback-config",
        },
      });
      const internals = asInternals(client);

      const selection = internals.selectAuthMethod?.([
        { id: "api-token" },
        { id: "second_method" },
      ]);
      assert.deepEqual(selection, {
        methodId: "api-token",
        credential: "from-env",
        source: "env",
      });

      let authenticatedMethod: string | undefined;
      await internals.authenticateIfRequired?.(
        {
          agent: {
            request: async (method: string, { methodId }: { methodId: string }) => {
              assert.equal(method, "authenticate");
              authenticatedMethod = methodId;
            },
          },
        },
        [{ id: "api-token" }],
      );

      assert.equal(authenticatedMethod, "api-token");
    },
  );
});

test("AcpClient ignores ambient normalized provider env vars for auth selection", async () => {
  await withEnv(
    {
      OPENAI_API_KEY: "sk-ambient",
      ACPX_AUTH_OPENAI_API_KEY: undefined,
    },
    async () => {
      const client = makeClient();
      const internals = asInternals(client);

      const selection = internals.selectAuthMethod?.([{ id: "openai-api-key" }]);
      assert.equal(selection, undefined);

      let authenticatedMethod: string | undefined;
      await internals.authenticateIfRequired?.(
        {
          agent: {
            request: async (method: string, { methodId }: { methodId: string }) => {
              assert.equal(method, "authenticate");
              authenticatedMethod = methodId;
            },
          },
        },
        [{ id: "openai-api-key" }],
      );

      assert.equal(authenticatedMethod, undefined);
    },
  );
});

test("AcpClient uses XAI_API_KEY for Grok Build xai.api_key auth", async () => {
  await withEnv(
    {
      XAI_API_KEY: "xai-ambient",
      ACPX_AUTH_XAI_API_KEY: undefined,
    },
    async () => {
      const client = makeClient({ agentCommand: "grok agent stdio" });
      const internals = asInternals(client);

      const selection = internals.selectAuthMethod?.([{ id: "xai.api_key" }]);
      assert.deepEqual(selection, {
        methodId: "xai.api_key",
        credential: "xai-ambient",
        source: "env",
      });

      let authenticatedMethod: string | undefined;
      await internals.authenticateIfRequired?.(
        {
          agent: {
            request: async (method: string, { methodId }: { methodId: string }) => {
              assert.equal(method, "authenticate");
              authenticatedMethod = methodId;
            },
          },
        },
        [{ id: "xai.api_key" }],
      );

      assert.equal(authenticatedMethod, "xai.api_key");
    },
  );
});

test("AcpClient does not authenticate with env credentials the host withholds", async () => {
  await withEnv(
    {
      XAI_API_KEY: "xai-ambient",
      ACPX_AUTH_XAI_API_KEY: undefined,
      ACPX_AUTH_API_TOKEN: "granted-token",
    },
    async () => {
      const methods = [{ id: "xai.api_key" }, { id: "cached_token" }];
      const agentManaged = { methodId: "cached_token", source: "agent" };
      for (const inherit of [
        { agentProcessEnvBlock: ["XAI_API_KEY"] },
        { agentProcessEnvAllow: [] },
        { agentProcessEnvAllow: ["XAI_API_KEY"], agentProcessEnvBlock: ["XAI_API_KEY"] },
      ]) {
        const grok = asInternals(makeClient({ agentCommand: "grok agent stdio", ...inherit }));
        assert.deepEqual(grok.selectAuthMethod?.(methods), agentManaged);
      }
      const allowed = asInternals(
        makeClient({ agentCommand: "grok agent stdio", agentProcessEnvAllow: ["XAI_API_KEY"] }),
      );
      assert.equal(allowed.selectAuthMethod?.(methods)?.source, "env");
      for (const inherit of [
        { agentProcessEnvBlock: ["ACPX_AUTH_API_TOKEN"] },
        { agentProcessEnvAllow: [] },
      ]) {
        const generic = asInternals(makeClient(inherit));
        assert.deepEqual(generic.selectAuthMethod?.([{ id: "api-token" }]), {
          methodId: "api-token",
          credential: "granted-token",
          source: "env",
        });
      }
    },
  );
});

test("AcpClient rejects allow and block lists that are not arrays of names", () => {
  for (const option of ["agentProcessEnvAllow", "agentProcessEnvBlock"]) {
    assert.throws(
      () => makeClient({ [option]: "XAI_API_KEY" as unknown as string[] }),
      new RegExp(`Invalid ${option}`),
    );
  }
});

test("AcpClient keeps XAI_API_KEY scoped to Grok Build auth", async () => {
  await withEnv(
    {
      XAI_API_KEY: "xai-ambient",
      ACPX_AUTH_XAI_API_KEY: undefined,
    },
    async () => {
      const client = makeClient({ agentCommand: "custom-acp-server" });
      const internals = asInternals(client);

      const selection = internals.selectAuthMethod?.([{ id: "xai.api_key" }]);
      assert.equal(selection, undefined);
    },
  );
});

for (const launch of [
  { agentCommand: "grok agent stdio" },
  { agentCommand: "grok agent --no-leader stdio" },
  { agentCommand: "grok", agentArgv: ["/opt/bin/grok", "agent", "--no-leader", "stdio"] },
  { agentCommand: "grok", agentArgv: ["C:\\tools\\grok.exe", "agent", "--no-leader", "stdio"] },
]) {
  // Raw command strings are rejected on Windows; the argv rows cover that platform.
  const rawCommandOnWindows = !("agentArgv" in launch) && process.platform === "win32";
  test(
    `AcpClient selects Grok Build cached_token for ${JSON.stringify(launch)}`,
    { skip: rawCommandOnWindows },
    async () => {
      await withEnv(
        {
          XAI_API_KEY: undefined,
          ACPX_AUTH_CACHED_TOKEN: undefined,
        },
        async () => {
          const client = makeClient(launch);
          const internals = asInternals(client);

          const selection = internals.selectAuthMethod?.([{ id: "cached_token" }]);
          assert.deepEqual(selection, {
            methodId: "cached_token",
            source: "agent",
          });

          let authenticatedMethod: string | undefined;
          await internals.authenticateIfRequired?.(
            {
              agent: {
                request: async (method: string, { methodId }: { methodId: string }) => {
                  assert.equal(method, "authenticate");
                  authenticatedMethod = methodId;
                },
              },
            },
            [{ id: "cached_token" }],
          );

          assert.equal(authenticatedMethod, "cached_token");
        },
      );
    },
  );
}

test("Grok cached-token authentication remains scoped to supported ACP commands", async () => {
  await withEnv({ ACPX_AUTH_CACHED_TOKEN: undefined }, async () => {
    for (const agentArgv of [
      ["custom-agent", "agent", "--no-leader", "stdio"],
      ["grok", "agent", "--no-leader", "chat"],
      ["grok", "agent", "--unknown", "stdio"],
      ["grok", "agent", "--model", "stdio"],
    ]) {
      const client = makeClient({ agentCommand: agentArgv.join(" "), agentArgv });
      assert.equal(asInternals(client).selectAuthMethod?.([{ id: "cached_token" }]), undefined);
    }
  });
});

test("AcpClient authenticateIfRequired throws when auth policy is fail and credentials are missing", async () => {
  const client = makeClient({ authPolicy: "fail" });
  const internals = asInternals(client);

  await assert.rejects(
    async () =>
      await internals.authenticateIfRequired?.(
        {
          agent: { request: async () => {} },
        },
        [{ id: "api-token" }],
      ),
    AuthPolicyError,
  );
});

for (const agentName of ["antigravity-acp", "Antigravity ACP Server"]) {
  for (const toolCallId of ["interaction_question", "ordinary-tool"]) {
    test(`AcpClient handles ${agentName} ${toolCallId} without inventing user answers`, async (t) => {
      let hostCalls = 0;
      const fixture = createClientFixture(t, {
        client: {
          permissionMode: "approve-all",
          onPermissionRequest: async () => {
            hostCalls += 1;
            return { outcome: "allow_once" };
          },
        },
      });
      const internals = asInternals(fixture.client);
      internals.initResult = { agentInfo: { name: agentName, version: "1.1.1" } };
      const prompt = fixture.prompt("question-session", "Continue");
      const promptRequest = await fixture.message(0);
      await fixture.send({
        jsonrpc: "2.0",
        id: "question",
        method: "session/request_permission",
        params: {
          sessionId: "question-session",
          toolCall: { toolCallId, title: "Choose a deployment target", kind: "other" },
          options: [
            { optionId: "production", name: "Production", kind: "allow_once" },
            { optionId: "staging", name: "Staging", kind: "allow_once" },
          ],
        },
      });
      const message = await fixture.message(1);
      assert("result" in message);
      const response = message.result as RequestPermissionResponse;
      const isQuestion = toolCallId.startsWith("interaction_");
      assert.deepEqual(
        response.outcome,
        isQuestion ? { outcome: "cancelled" } : { outcome: "selected", optionId: "production" },
      );
      if (isQuestion) {
        assert.equal(hostCalls, 0);
        await fixture.reply(promptRequest);
        await assert.rejects(prompt, /requested a user answer/);
      } else {
        assert.equal(hostCalls, 1);
        await fixture.reply(promptRequest);
        assert.equal((await prompt).stopReason, "end_turn");
      }
    });
  }
}

for (const identity of [
  { agentCommand: "codebuddy --acp" },
  {
    agentCommand: "C:\\tools\\codebuddy.cmd --acp",
    agentArgv: ["C:\\tools\\codebuddy.cmd", "--acp"],
  },
  { agentName: "CodeBuddy" },
]) {
  for (const selected of ["allow_once", "allow_session", "deny"]) {
    test(`CodeBuddy legacy permission kinds preserve ${selected} for ${JSON.stringify(identity)}`, async (t) => {
      let received: RequestPermissionRequest["options"] | undefined;
      const fixture = createClientFixture(t, {
        client: {
          ...identity,
          onPermissionRequest: async (request) => {
            received = request.raw.options;
            return { outcome: "selected", optionId: selected };
          },
        },
      });
      if (identity.agentName) {
        asInternals(fixture.client).initResult = {
          agentInfo: { name: identity.agentName, version: "1.0.0" },
        };
      }
      const options = [
        { optionId: "allow_once", kind: "allow", name: "Once" },
        { optionId: "allow_session", kind: "allow", name: "Session" },
        { optionId: "deny", kind: "reject", name: "Deny" },
      ];
      await fixture.send({
        jsonrpc: "2.0",
        id: "legacy-permission",
        method: "session/request_permission",
        params: { ...makePermissionRequest("legacy", "edit"), options },
      });
      const response = await fixture.response("legacy-permission");
      assert("result" in response);
      assert.deepEqual(response.result, { outcome: { outcome: "selected", optionId: selected } });
      assert.deepEqual(received, [
        { ...options[0], kind: "allow_once" },
        { ...options[1], kind: "allow_always" },
        { ...options[2], kind: "reject_once" },
      ]);
      assert.equal(options[0].kind, "allow");
    });
  }
}

for (const scenario of [
  { command: "some-codebuddy-wrapper --acp", optionId: "allow_once", kind: "allow" },
  { command: "codebuddy --acp", optionId: "unknown", kind: "allow" },
  { command: "codebuddy --acp", optionId: "deny", kind: "allow" },
]) {
  test(`CodeBuddy compatibility rejects unrecognized legacy permission ${JSON.stringify(scenario)}`, async (t) => {
    let called = false;
    const fixture = createClientFixture(t, {
      client: {
        agentCommand: scenario.command,
        onPermissionRequest: async () => {
          called = true;
          return { outcome: "allow_once" };
        },
      },
    });
    await fixture.send({
      jsonrpc: "2.0",
      id: "invalid-permission",
      method: "session/request_permission",
      params: {
        ...makePermissionRequest("legacy", "edit"),
        options: [{ optionId: scenario.optionId, kind: scenario.kind, name: "Unknown" }],
      },
    });
    const response = await fixture.response("invalid-permission");
    assert("error" in response);
    assert.equal(called, false);
  });
}

test("AcpClient handlePermissionRequest short-circuits cancels and tracks unavailable prompts", async () => {
  const client = makeClient({
    permissionMode: "approve-reads",
    nonInteractivePermissions: "fail",
  });
  const internals = asInternals(client);
  const request = makePermissionRequest("session-1", "edit");

  internals.cancellingSessionIds.add("session-1");
  const cancelled = await internals.handlePermissionRequest?.(request);
  assert.deepEqual(cancelled, {
    outcome: {
      outcome: "cancelled",
    },
  });
  assert.deepEqual(client.getPermissionStats(), {
    requested: 0,
    approved: 0,
    denied: 0,
    cancelled: 0,
  });

  internals.cancellingSessionIds.clear();
  await withTty(false, false, async () => {
    const unavailable = await internals.handlePermissionRequest?.(request);
    assert.deepEqual(unavailable, {
      outcome: {
        outcome: "cancelled",
      },
    });
  });

  assert.deepEqual(client.getPermissionStats(), {
    requested: 1,
    approved: 0,
    denied: 0,
    cancelled: 1,
  });
  const noted = internals.consumePromptPermissionFailure?.("session-1");
  assert(noted instanceof PermissionPromptUnavailableError);
  assert.equal(internals.consumePromptPermissionFailure?.("session-1"), undefined);
});

test("AcpClient handlePermissionRequest records approved decisions", async () => {
  const client = makeClient({
    permissionMode: "approve-all",
  });

  const response = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-2", "read"),
  );

  assert.deepEqual(response, {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  });
  assert.deepEqual(client.getPermissionStats(), {
    requested: 1,
    approved: 1,
    denied: 0,
    cancelled: 0,
  });
});

test("AcpClient partial runtime option updates preserve permission policy", async () => {
  const client = makeClient({
    permissionMode: "approve-all",
    permissionPolicy: {
      autoDeny: ["execute"],
    },
  });

  client.updateRuntimeOptions({ verbose: true });

  const denied = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-policy-preserve-1", "execute"),
  );

  assert.deepEqual(denied, {
    outcome: {
      outcome: "selected",
      optionId: "reject",
    },
  });

  client.updateRuntimeOptions({ permissionPolicy: undefined });

  const approved = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-policy-preserve-2", "execute"),
  );

  assert.deepEqual(approved, {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  });
});

test("AcpClient snapshots permission policies at configuration boundaries", async () => {
  const initialPolicy = {
    autoDeny: ["execute"],
  };
  const client = makeClient({
    permissionMode: "approve-all",
    permissionPolicy: initialPolicy,
  });

  initialPolicy.autoDeny.splice(0, 1);
  const deniedFromInitialSnapshot = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-policy-snapshot-1", "execute"),
  );
  assert.equal(deniedFromInitialSnapshot?.outcome.outcome, "selected");
  if (deniedFromInitialSnapshot?.outcome.outcome === "selected") {
    assert.equal(deniedFromInitialSnapshot.outcome.optionId, "reject");
  }

  const updatedPolicy = {
    autoDeny: ["execute"],
  };
  client.updateRuntimeOptions({ permissionPolicy: updatedPolicy });
  updatedPolicy.autoDeny.splice(0, 1);
  const deniedFromUpdatedSnapshot = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-policy-snapshot-2", "execute"),
  );
  assert.equal(deniedFromUpdatedSnapshot?.outcome.outcome, "selected");
  if (deniedFromUpdatedSnapshot?.outcome.outcome === "selected") {
    assert.equal(deniedFromUpdatedSnapshot.outcome.optionId, "reject");
  }
});

test("AcpClient onPermissionRequest decision short-circuits the mode-based resolver", async () => {
  let callbackInvocations = 0;
  const client = makeClient({
    permissionMode: "approve-reads",
    nonInteractivePermissions: "deny",
    onPermissionRequest: async (req) => {
      callbackInvocations += 1;
      assert.equal(req.sessionId, "session-cb-1");
      assert.equal(req.inferredKind, "edit");
      return { outcome: "allow_once" };
    },
  });

  const response = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-cb-1", "edit"),
  );

  assert.deepEqual(response, {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  });
  assert.equal(callbackInvocations, 1);
  assert.deepEqual(client.getPermissionStats(), {
    requested: 1,
    approved: 1,
    denied: 0,
    cancelled: 0,
  });
});

for (const scenario of [
  { name: "mode denial", ids: ["cancel", "decline"], expected: "decline" },
  {
    name: "automatic approval",
    ids: ["cancel", "decline"],
    expected: "allow",
    mode: "approve-all" as const,
  },
  {
    name: "noninteractive denial",
    ids: ["cancel", "decline"],
    expected: "decline",
    mode: "approve-reads" as const,
  },
  {
    name: "permission policy denial",
    ids: ["cancel", "decline"],
    expected: "decline",
    mode: "approve-all" as const,
    policy: { defaultAction: "deny" as const },
  },
  {
    name: "permission-profile refusal",
    ids: ["cancel", "reject_permissions"],
    expected: "reject_permissions",
  },
  { name: "already ordered denial", ids: ["decline", "cancel"], expected: "decline" },
  {
    name: "host denial",
    ids: ["cancel", "decline"],
    expected: "decline",
    host: "reject_once" as const,
  },
  { name: "abort-only refusal", ids: ["cancel"], expected: "cancel", notice: true },
  {
    name: "host denial despite a throwing notice observer",
    ids: ["cancel"],
    expected: "cancel",
    mode: "approve-all" as const,
    host: "reject_once" as const,
    notice: true,
    throwNotice: true,
  },
  {
    name: "mode denial despite a throwing notice observer",
    ids: ["cancel"],
    expected: "cancel",
    notice: true,
    throwNotice: true,
  },
  { name: "missing refusal", ids: [], notice: true },
  { name: "explicit host cancellation", ids: ["cancel", "decline"], host: "cancel" as const },
  {
    name: "unrelated adapter",
    ids: ["cancel", "decline"],
    expected: "cancel",
    agent: "unrelated-adapter",
  },
]) {
  test(`AcpClient routes Codex permission ${scenario.name} through ACP`, async (t) => {
    const notices: string[] = [];
    const fixture = createClientFixture(t, {
      client: {
        permissionMode: scenario.mode ?? "deny-all",
        permissionPolicy: scenario.policy,
        onClientOperation: (operation) => {
          notices.push(operation.summary);
          if (scenario.throwNotice) {
            throw new Error("synthetic notice observer failure");
          }
        },
        onPermissionRequest: scenario.host
          ? async (request) => {
              assert.deepEqual(
                request.raw.options.map((option) => option.optionId),
                ["allow", ...scenario.ids],
              );
              return { outcome: scenario.host };
            }
          : undefined,
      },
    });
    asInternals(fixture.client).initResult = {
      agentInfo: { name: scenario.agent ?? "@agentclientprotocol/codex-acp", version: "1.12.0" },
    };
    const request: RequestPermissionRequest = {
      sessionId: "synthetic-permission",
      toolCall: { toolCallId: "synthetic-call", title: "synthetic operation", kind: "execute" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        ...scenario.ids.map((optionId) => ({
          optionId,
          name: optionId,
          kind: "reject_once" as const,
        })),
      ],
    };
    await fixture.send({
      jsonrpc: "2.0",
      id: "permission",
      method: "session/request_permission",
      params: request,
    });
    const message = await fixture.message(0);
    assert("result" in message);
    const response = message.result as RequestPermissionResponse;
    assert.equal(fixture.client.getPermissionStats().requested, 1);
    assert.deepEqual(
      response.outcome,
      scenario.expected
        ? { outcome: "selected", optionId: scenario.expected }
        : { outcome: "cancelled" },
    );
    if (scenario.notice) {
      assert.equal(notices.length, 1);
      assert.match(notices[0], /cancel.*turn/i);
      assert.match(JSON.stringify(response._meta), /permissionNotice/);
    } else {
      assert.deepEqual(notices, []);
      assert.equal(response._meta, undefined);
    }
  });
}

test("AcpClient onPermissionRequest returning undefined falls through to mode-based resolver", async () => {
  let callbackInvocations = 0;
  const client = makeClient({
    permissionMode: "approve-all",
    onPermissionRequest: async () => {
      callbackInvocations += 1;
      return undefined;
    },
  });

  const response = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-cb-2", "edit"),
  );

  assert.deepEqual(response, {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  });
  assert.equal(callbackInvocations, 1);
  assert.deepEqual(client.getPermissionStats(), {
    requested: 1,
    approved: 1,
    denied: 0,
    cancelled: 0,
  });
});

test("AcpClient onPermissionRequest throws fall through to mode-based resolver", async () => {
  let callbackInvocations = 0;
  const client = makeClient({
    permissionMode: "approve-all",
    onPermissionRequest: async () => {
      callbackInvocations += 1;
      throw new Error("UI exploded");
    },
  });

  const response = await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-cb-3", "edit"),
  );

  assert.deepEqual(response, {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  });
  assert.equal(callbackInvocations, 1);
});

test("AcpClient onPermissionRequest receives an AbortSignal that fires on session cancel", async (t) => {
  let observedSignal: AbortSignal | undefined;
  const fixture = createClientFixture(t, {
    client: {
      permissionMode: "approve-all",
      onPermissionRequest: async (_req, ctx) => {
        observedSignal = ctx.signal;
        return { outcome: "allow_once" };
      },
    },
  });
  const { client } = fixture;

  await asInternals(client).handlePermissionRequest?.(
    makePermissionRequest("session-cb-4", "edit"),
  );

  assert(observedSignal instanceof AbortSignal);
  assert.equal(observedSignal?.aborted, false);

  await client.cancel("session-cb-4");
  assert.equal(observedSignal?.aborted, true);
});

for (const decision of [
  { outcome: "allow_once" },
  { outcome: "selected", optionId: "allow" },
] satisfies AcpPermissionDecision[]) {
  test(`AcpClient cancels a late ${decision.outcome} host decision after session cancel`, async (t) => {
    let resolveDecision!: (decision: AcpPermissionDecision) => void;
    const decisionPromise = new Promise<AcpPermissionDecision>((resolve) => {
      resolveDecision = resolve;
    });
    let callbackStarted!: () => void;
    const callbackStartedPromise = new Promise<void>((resolve) => {
      callbackStarted = resolve;
    });
    let observedSignal: AbortSignal | undefined;

    const fixture = createClientFixture(t, {
      client: {
        permissionMode: "approve-all",
        onPermissionRequest: async (_req, ctx) => {
          observedSignal = ctx.signal;
          callbackStarted();
          return await decisionPromise;
        },
      },
    });
    const { client } = fixture;
    const internals = asInternals(client);

    const responsePromise = internals.handlePermissionRequest?.(
      makePermissionRequest("session-cb-5", "edit"),
    );
    await callbackStartedPromise;

    await client.cancel("session-cb-5");
    assert.equal(observedSignal?.aborted, true);

    resolveDecision(decision);
    const response = await responsePromise;

    assert.deepEqual(response, {
      outcome: {
        outcome: "cancelled",
      },
    });
    assert.deepEqual(client.getPermissionStats(), {
      requested: 1,
      approved: 0,
      denied: 0,
      cancelled: 1,
    });
  });
}

test("AcpClient onPermissionRequest treats abort rejections as cancelled", async (t) => {
  let callbackStarted!: () => void;
  const callbackStartedPromise = new Promise<void>((resolve) => {
    callbackStarted = resolve;
  });

  const fixture = createClientFixture(t, {
    client: {
      permissionMode: "approve-all",
      onPermissionRequest: async (_req, ctx) => {
        callbackStarted();
        await new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    },
  });
  const { client } = fixture;
  const internals = asInternals(client);

  const responsePromise = internals.handlePermissionRequest?.(
    makePermissionRequest("session-cb-6", "edit"),
  );
  await callbackStartedPromise;

  await client.cancel("session-cb-6");
  const response = await responsePromise;

  assert.deepEqual(response, {
    outcome: {
      outcome: "cancelled",
    },
  });
  assert.deepEqual(client.getPermissionStats(), {
    requested: 1,
    approved: 0,
    denied: 0,
    cancelled: 1,
  });
});

test("AcpClient client-method permission errors update permission stats", async () => {
  const client = makeClient();
  const internals = asInternals(client);

  internals.filesystem = {
    readTextFile: async () => {
      throw new PermissionDeniedError("Permission denied for fs/read_text_file");
    },
    writeTextFile: async () => {
      throw new PermissionDeniedError("Permission denied for fs/write_text_file");
    },
  };
  internals.terminalManager = {
    shutdown: async () => {},
    createTerminal: async () => {
      throw new PermissionPromptUnavailableError();
    },
  };

  await assert.rejects(
    async () =>
      await internals.handleReadTextFile?.({
        sessionId: "session-read",
        path: "/tmp/read.txt",
      }),
    PermissionDeniedError,
  );
  await assert.rejects(
    async () =>
      await internals.handleWriteTextFile?.({
        sessionId: "session-write",
        path: "/tmp/write.txt",
        content: "updated",
      }),
    PermissionDeniedError,
  );
  await assert.rejects(
    async () =>
      await internals.handleCreateTerminal?.({
        sessionId: "session-terminal",
        command: "echo",
        args: ["hi"],
      }),
    PermissionPromptUnavailableError,
  );

  assert.deepEqual(client.getPermissionStats(), {
    requested: 3,
    approved: 0,
    denied: 2,
    cancelled: 1,
  });
  const noted = internals.consumePromptPermissionFailure?.("session-terminal");
  assert(noted instanceof PermissionPromptUnavailableError);
});

for (const scenario of [
  {
    name: "AcpClient createSession forwards claudeCode options in _meta",
    options: { sessionOptions: { model: "sonnet", allowedTools: ["Read", "Grep"], maxTurns: 12 } },
    meta: {
      claudeCode: { options: { model: "sonnet", allowedTools: ["Read", "Grep"], maxTurns: 12 } },
    },
  },
  {
    name: "AcpClient createSession forwards a Claude tool deny list in _meta",
    options: {
      agentCommand: "npx -y @agentclientprotocol/claude-agent-acp",
      sessionOptions: { disallowedTools: ["Bash", "WebFetch"] },
    },
    meta: {
      claudeCode: {
        options: { settingSources: ["project", "local"], disallowedTools: ["Bash", "WebFetch"] },
      },
    },
  },
  {
    name: "AcpClient createSession forwards an explicit empty Claude tool deny list in _meta",
    options: { sessionOptions: { disallowedTools: [] } },
    meta: { claudeCode: { options: { disallowedTools: [] } } },
  },
  {
    name: "AcpClient creates built-in Claude sessions without user settings by default",
    options: { agentCommand: "npx -y @agentclientprotocol/claude-agent-acp" },
    meta: { claudeCode: { options: { settingSources: ["project", "local"] } } },
  },
  {
    name: "AcpClient omits Claude's default model sentinel from session metadata",
    options: {
      agentCommand: "npx -y @agentclientprotocol/claude-agent-acp",
      sessionOptions: { model: "default" },
    },
    meta: { claudeCode: { options: { settingSources: ["project", "local"] } } },
  },
  {
    name: "AcpClient preserves a non-Claude model named default",
    options: { sessionOptions: { model: "default" } },
    meta: { claudeCode: { options: { model: "default" } } },
  },
  {
    name: "AcpClient createSession forwards systemPrompt string in _meta",
    options: { sessionOptions: { systemPrompt: "you are an obsidian assistant" } },
    meta: { systemPrompt: "you are an obsidian assistant" },
  },
  {
    name: "AcpClient createSession forwards systemPrompt append in _meta alongside claudeCode options",
    options: {
      sessionOptions: { model: "sonnet", systemPrompt: { append: "always speak in spanish" } },
    },
    meta: {
      claudeCode: { options: { model: "sonnet" } },
      systemPrompt: { append: "always speak in spanish" },
    },
  },
  {
    name: "AcpClient createSession forwards codex model metadata without setting it explicitly",
    options: {
      agentCommand: "npx -y @agentclientprotocol/codex-acp",
      sessionOptions: { model: "GPT-5-2" },
    },
    meta: { claudeCode: { options: { model: "GPT-5-2" } } },
  },
]) {
  test(scenario.name, async (t) => {
    pinClaudeUserSettingsOptOut(t);
    const fixture = createClientFixture(t, { client: scenario.options });
    const cwd = path.resolve("/tmp/acpx-client-meta");
    const pending = fixture.track(fixture.client.createSession(cwd));
    const request = await fixture.message(0);
    assert("method" in request);
    assert.equal(request.method, "session/new");
    assert.deepEqual(request.params, { cwd, mcpServers: [], _meta: scenario.meta });
    await fixture.reply(request, { sessionId: "session-meta" });
    assert.equal((await pending).sessionId, "session-meta");
    assert.equal(fixture.messages.length, 1, "session creation must not send a model control");
  });
}

test("AcpClient negotiates MCP transports again on each connection", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-mcp-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const peer = `
    const fs = require('node:fs');
    const mcpCapabilities = JSON.parse(fs.readFileSync('capabilities.json', 'utf8'));
    const agentCapabilities = { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } };
    if (mcpCapabilities) agentCapabilities.mcpCapabilities = mcpCapabilities;
    const meta = JSON.parse(fs.readFileSync('meta.json', 'utf8'));
    if (meta) agentCapabilities._meta = meta;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id == null) return;
      let result = {};
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities };
      else if (method === 'session/prompt') result = { stopReason: 'end_turn' };
      else {
        const servers = params.mcpServers;
        const unsupported = servers.find(s => s.type && !mcpCapabilities?.[s.type] && !(meta?.antigravity && s.type === 'http' && mcpCapabilities?.http === undefined));
        if (unsupported) {
          const error = { code: -32602, message: 'Unsupported MCP transport: ' + unsupported.type };
          console.log(JSON.stringify({ jsonrpc: '2.0', id, error }));
          return;
        }
        fs.appendFileSync('wire', JSON.stringify([method, servers]) + '\\n');
        if (method === 'session/new' || method === 'session/fork') result.sessionId = 'test';
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });`;
  const stdio = { name: "local", command: "tool", args: [], env: [] };
  const http = {
    type: "http" as const,
    name: "remote",
    url: "https://example.invalid/mcp",
    headers: [{ name: "X-Fixture", value: "synthetic" }],
  };
  const sse = { ...http, type: "sse" as const, name: "events" };
  const client = makeClient({
    cwd,
    agentCommand: process.execPath,
    agentArgv: [process.execPath, "-e", peer],
    mcpServers: [http, stdio, sse],
  });
  t.after(() => client.close());
  const warnings: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (String(chunk).includes("MCP servers")) {
      warnings.push(String(chunk));
      return true;
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
  const antigravity = {
    antigravity: { tier: "free", systemPrompt: { append: true }, autoReview: false },
  };
  for (const [caps, expected, warning, meta] of [
    [null, [stdio], "remote (http), events (sse)", null],
    [{ http: true, sse: true }, [http, stdio, sse], undefined, null],
    [{ http: false, sse: true }, [stdio, sse], "remote (http)", null],
    [{ http: true }, [http, stdio], "events (sse)", null],
    [null, [http, stdio], "events (sse)", antigravity],
    [{ http: false }, [stdio], "remote (http), events (sse)", antigravity],
  ] as const) {
    warnings.length = 0;
    await fs.writeFile(path.join(cwd, "capabilities.json"), JSON.stringify(caps));
    await fs.writeFile(path.join(cwd, "meta.json"), JSON.stringify(meta));
    await fs.writeFile(path.join(cwd, "wire"), "");
    await client.start();
    const { sessionId } = await client.createSession();
    assert.equal((await client.prompt(sessionId, "hello")).stopReason, "end_turn");
    await client.loadSession(sessionId);
    await client.resumeSession(sessionId);
    await client.forkSession(sessionId);
    await client.close();
    const wire = await fs.readFile(path.join(cwd, "wire"), "utf8");
    assert.deepEqual(
      wire
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      ["new", "load", "resume", "fork"].map((method) => [`session/${method}`, expected]),
    );
    assert.deepEqual(
      warnings,
      warning
        ? [`[acpx] Skipped MCP servers whose transport the agent did not advertise: ${warning}\n`]
        : [],
    );
  }
});

for (const method of ["load", "resume"] as const) {
  test(`AcpClient ${method} preserves Claude setting isolation and session metadata`, async (t) => {
    pinClaudeUserSettingsOptOut(t);
    const fixture = createClientFixture(t, {
      client: {
        agentCommand: "npx -y @agentclientprotocol/claude-agent-acp",
        sessionOptions: {
          model: "default",
          allowedTools: ["Read"],
          disallowedTools: ["Bash"],
          maxTurns: 5,
          systemPrompt: "synthetic",
        },
      },
    });
    const cwd = path.resolve("/tmp/acpx-client-meta");
    const pending = fixture.track(
      method === "load"
        ? fixture.client.loadSession("session-meta", cwd)
        : fixture.client.resumeSession("session-meta", cwd),
    );
    const request = await fixture.message(0);
    assert("method" in request);
    assert.equal(request.method, `session/${method}`);
    assert.deepEqual(request.params, {
      sessionId: "session-meta",
      cwd,
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            settingSources: ["project", "local"],
            allowedTools: ["Read"],
            disallowedTools: ["Bash"],
            maxTurns: 5,
          },
        },
        systemPrompt: "synthetic",
      },
    });
    await fixture.reply(request, {});
    await pending;
  });
}

const antigravityAppendCapability = { _meta: { antigravity: { systemPrompt: { append: true } } } };

for (const scenario of [
  {
    name: "adds the Antigravity append when the agent advertises it",
    agentCapabilities: antigravityAppendCapability,
    sessionOptions: { model: "sonnet", systemPrompt: { append: "synthetic rules" } },
    meta: {
      claudeCode: { options: { model: "sonnet" } },
      systemPrompt: { append: "synthetic rules" },
      antigravity: { systemPrompt: { append: "synthetic rules" } },
    },
  },
  {
    name: "omits the Antigravity append when the agent does not advertise it",
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: false } } } },
    sessionOptions: { model: "sonnet", systemPrompt: { append: "synthetic rules" } },
    meta: {
      claudeCode: { options: { model: "sonnet" } },
      systemPrompt: { append: "synthetic rules" },
    },
  },
  {
    name: "leaves a replacement system prompt out of the Antigravity slot",
    agentCapabilities: antigravityAppendCapability,
    sessionOptions: { model: "sonnet", systemPrompt: "synthetic replacement" },
    meta: {
      claudeCode: { options: { model: "sonnet" } },
      systemPrompt: "synthetic replacement",
    },
  },
  {
    name: "sends only the Antigravity append when no other option is set",
    agentCapabilities: antigravityAppendCapability,
    sessionOptions: { systemPrompt: { append: "synthetic rules" } },
    meta: {
      systemPrompt: { append: "synthetic rules" },
      antigravity: { systemPrompt: { append: "synthetic rules" } },
    },
  },
  {
    name: "adds no Antigravity slot without a system prompt",
    agentCapabilities: antigravityAppendCapability,
    sessionOptions: { model: "sonnet" },
    meta: { claudeCode: { options: { model: "sonnet" } } },
  },
]) {
  for (const method of ["new", "load", "resume"] as const) {
    test(`AcpClient session/${method} ${scenario.name}`, async (t) => {
      const fixture = createClientFixture(t, {
        client: { sessionOptions: scenario.sessionOptions },
      });
      asInternals(fixture.client).initResult = { agentCapabilities: scenario.agentCapabilities };
      const cwd = path.resolve("/tmp/acpx-client-meta");
      const pending = fixture.track<unknown>(
        method === "new"
          ? fixture.client.createSession(cwd)
          : method === "load"
            ? fixture.client.loadSession("session-meta", cwd)
            : fixture.client.resumeSession("session-meta", cwd),
      );
      const request = await fixture.message(0);
      assert("method" in request);
      assert.equal(request.method, `session/${method}`);
      assert.deepEqual(request.params, {
        ...(method === "new" ? {} : { sessionId: "session-meta" }),
        cwd,
        mcpServers: [],
        _meta: scenario.meta,
      });
      await fixture.reply(request, { sessionId: "session-meta" });
      await pending;
    });
  }
}

for (const method of ["load", "resume"] as const) {
  for (const scenario of [
    {
      command: "openclaw acp",
      id: "12ab3456-7890-1234-abcd-123456789abc",
      key: "acp-bridge:12ab3456-7890-1234-abcd-123456789abc",
    },
    {
      command: "openclaw acp --session agent:main:custom",
      id: "12ab3456-7890-1234-abcd-123456789abc",
      key: undefined,
    },
    {
      command: "openclaw acp --session-label=review",
      id: "12ab3456-7890-1234-abcd-123456789abc",
      key: undefined,
    },
    {
      command: "custom-launcher",
      name: "openclaw-acp",
      id: "agent:main:review",
      key: "agent:main:review",
    },
  ]) {
    test(`AcpClient OpenClaw ${method} strictly resumes ${scenario.id}`, async (t) => {
      const fixture = createClientFixture(t, { client: { agentCommand: scenario.command } });
      asInternals(fixture.client).initResult = {
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        ...(scenario.name ? { agentInfo: { name: scenario.name, version: "test" } } : {}),
      };
      const cwd = path.resolve("/tmp/acpx-openclaw");
      const pending = fixture.track(
        method === "load"
          ? fixture.client.loadSession(scenario.id, cwd)
          : fixture.client.resumeSession(scenario.id, cwd),
      );
      const request = await fixture.message(0);
      assert("method" in request);
      assert.equal(request.method, "session/resume");
      assert.deepEqual(request.params, {
        sessionId: scenario.id,
        cwd,
        mcpServers: [],
        _meta: { ...(scenario.key ? { sessionKey: scenario.key } : {}), requireExisting: true },
      });
      await fixture.reply(request, {});
      await pending;
    });
  }
  test(`AcpClient OpenClaw ${method} rejects agents without resume support`, async (t) => {
    const fixture = createClientFixture(t, { client: { agentCommand: "openclaw acp" } });
    asInternals(fixture.client).initResult = { agentCapabilities: { loadSession: true } };
    await assert.rejects(
      method === "load"
        ? fixture.client.loadSession("existing")
        : fixture.client.resumeSession("existing"),
      /OpenClaw.*session\/resume/u,
    );
    assert.equal(fixture.messages.length, 0);
  });
}

for (const scenario of [
  { name: "read failure", resumeCode: -32603 },
  { name: "missing resume", resumeCode: -32002 },
  { name: "unsupported resume", resumeCode: -32601 },
  { name: "missing load", resumeCode: -32603, loadCode: -32002 },
  { name: "temporary load", resumeCode: -32603, loadCode: -32603 },
  { name: "authentication", resumeCode: -32000, noLoad: true },
  { name: "permission", resumeCode: -32001, noLoad: true },
  { name: "unadvertised load", resumeCode: -32603, noLoad: true },
  { name: "OpenClaw bridge", resumeCode: -32603, noLoad: true },
  { name: "cancelled", resumeCode: -32603, noLoad: true },
  { name: "cancelled during load", resumeCode: -32603 },
]) {
  test(`AcpClient same-session load fallback: ${scenario.name}`, async (t) => {
    const fixture = createClientFixture(t, {
      client: {
        agentCommand: scenario.name === "OpenClaw bridge" ? "openclaw acp" : "fixture-agent",
        sessionOptions: { systemPrompt: { append: "retained instructions" } },
      },
    });
    asInternals(fixture.client).initResult = {
      agentCapabilities: {
        loadSession: scenario.name !== "unadvertised load",
        sessionCapabilities: { resume: {} },
      },
    };
    const controller = new AbortController();
    const pending = fixture.track(
      fixture.client.resumeSession("original-session", process.cwd(), {
        signal: controller.signal,
      }),
    );
    const resume = await fixture.message(0);
    assert("method" in resume && "id" in resume);
    assert.equal(resume.method, "session/resume");
    if (scenario.name === "cancelled") {
      controller.abort(new Error("cancelled before load"));
    }
    await fixture.send({
      jsonrpc: "2.0",
      id: resume.id,
      error: { code: scenario.resumeCode, message: "Failed to read session; retry or load" },
    });
    if (scenario.noLoad) {
      await assert.rejects(pending);
      assert.equal(fixture.messages.length, 1);
      return;
    }
    const load = await Promise.race([
      fixture.message(1),
      pending.then(() => assert.fail("resume settled before load")),
    ]);
    assert("method" in load && "id" in load);
    assert.equal(load.method, "session/load");
    assert.deepEqual(load.params, resume.params);
    assert.equal(asInternals(fixture.client).suppressSessionUpdates, true);
    if (scenario.loadCode) {
      await fixture.send({
        jsonrpc: "2.0",
        id: load.id,
        error: { code: scenario.loadCode, message: "load failed" },
      });
      await assert.rejects(pending, { code: scenario.loadCode });
      assert.equal(asInternals(fixture.client).loadedSessionId, undefined);
    } else if (scenario.name === "cancelled during load") {
      controller.abort();
      await fixture.reply(load, {});
      await assert.rejects(pending, (error) => error === controller.signal.reason);
    } else {
      await fixture.reply(load, {
        models: {
          currentModelId: "restored-model",
          availableModels: [{ modelId: "restored-model", name: "Restored model" }],
        },
      });
      assert.equal((await pending).models?.currentModelId, "restored-model");
      assert.equal(asInternals(fixture.client).loadedSessionId, "original-session");
    }
    assert.equal(asInternals(fixture.client).suppressSessionUpdates, false);
    assert.equal(fixture.messages.length, 2);
  });
}

test("a late resume error cannot start a load during setup cleanup", async (t) => {
  await checkSetupCleanup(t, false);
});

test("setup cleanup stops an admitted retry before load dispatch", async (t) => {
  await checkSetupCleanup(t, true);
});

async function checkSetupCleanup(t: TestContext, duringRetry: boolean) {
  const release = createDeferred<void>();
  const fixture = createClientFixture(t, { release: () => release.resolve() });
  const client = asInternals(fixture.client);
  client.initResult = { agentCapabilities: { loadSession: true } };
  client.terminalManager = { shutdown: () => release.promise };
  const close = () => {
    fixture.track(fixture.client.close());
  };
  const pending = fixture.track(
    fixture.client.resumeSession("original", process.cwd(), undefined, () => {
      // Close while load awaits the translated cwd, before the request reaches the wire.
      queueMicrotask(close);
      return undefined;
    }),
  );
  const resume = await fixture.message(0);
  assert("method" in resume && "id" in resume);
  if (!duringRetry) {
    close();
  }
  await fixture.send({
    jsonrpc: "2.0",
    id: resume.id,
    error: { code: -32603, message: "Failed to read session" },
  });
  await Promise.race([
    assert.rejects(pending, { code: -32603 }),
    fixture.message(1).then(() => assert.fail("load sent during cleanup")),
  ]);
  release.resolve();
  await fixture.client.close();
}

function createReconnectFixture(t: TestContext) {
  const fixture = createClientFixture(t);
  const { client } = fixture;
  asInternals(client).initResult = {
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
  };
  t.mock.method(client, "start", async () => {});
  const record = makeSessionRecord({
    acpxRecordId: "late",
    acpSessionId: "original",
    agentCommand: "fixture-agent",
    cwd: process.cwd(),
  });
  async function failResume() {
    const resume = await fixture.message(0);
    assert("method" in resume && "id" in resume);
    assert.equal(resume.method, "session/resume");
    await fixture.send({
      jsonrpc: "2.0",
      id: resume.id,
      error: { code: -32603, message: "Failed to read session" },
    });
  }
  return { ...fixture, record, failResume };
}

test("cancellation retires a stalled mode restore after a load retry", async (t) => {
  const fixture = createReconnectFixture(t);
  const { client, record } = fixture;
  record.acpx = { desired_mode_id: "plan" };
  const manager = new AcpRuntimeManager(
    createRuntimeOptions({ cwd: record.cwd, sessionStore: new InMemorySessionStore([record]) }),
    { clientFactory: () => client, cancelDeadlineMs: 25 },
  );
  const id = record.acpxRecordId;
  const turn = manager.startTurn({
    handle: { sessionKey: id, backend: "acpx", runtimeSessionName: id, acpxRecordId: id },
    text: "hello",
    mode: "prompt",
    sessionMode: "persistent",
    requestId: "cancel-restore",
  });
  try {
    await fixture.failResume();
    const load = await Promise.race([fixture.message(1), turn.result]);
    assert("method" in load && load.method === "session/load");
    await fixture.reply(load, {
      modes: {
        currentModeId: "auto",
        availableModes: [
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      },
    });
    const mode = await fixture.message(2);
    assert("method" in mode && mode.method === "session/set_mode");
    await turn.cancel();
    assert.equal((await withTimeout(turn.result, 2_000)).status, "cancelled");
  } finally {
    await client.close();
    await manager.shutdown();
  }
});

test("a late resume error cannot start a load after reconnect times out", async (t) => {
  const fixture = createReconnectFixture(t);
  const { client, record } = fixture;
  await assert.rejects(connectAndLoadSession({ client, record, timeoutMs: 10 }), {
    name: "TimeoutError",
  });
  await fixture.failResume();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fixture.messages.length, 1);
});

test("resolveClaudeCodeSettingSources includes user settings only when explicitly enabled", () => {
  assert.deepEqual(resolveClaudeCodeSettingSources({}), ["project", "local"]);
  assert.deepEqual(resolveClaudeCodeSettingSources({ ACPX_CLAUDE_INCLUDE_USER_SETTINGS: "1" }), [
    "user",
    "project",
    "local",
  ]);
  assert.deepEqual(resolveClaudeCodeSettingSources({ ACPX_CLAUDE_INCLUDE_USER_SETTINGS: "true" }), [
    "project",
    "local",
  ]);
});

for (const scenario of [
  {
    name: "AcpClient setSessionModel uses the model session config option",
    client: {},
    model: "GPT-5-2",
    control: {
      configId: "model",
      currentModelId: "GPT-5-2",
      availableModels: [{ modelId: "GPT-5-2", name: "GPT-5-2" }],
    },
    expected: "GPT-5-2",
  },
  {
    name: "AcpClient setSessionModel honors an advertised custom config id",
    client: {},
    model: "GPT-5-2",
    control: {
      configId: "llm",
      currentModelId: "GPT-5-2",
      availableModels: [{ modelId: "GPT-5-2", name: "GPT-5-2" }],
    },
    expected: "GPT-5-2",
  },
  {
    name: "AcpClient normalizes a Cursor model alias to its unique advertised id",
    client: { agentCommand: "cursor-agent acp" },
    model: "composer-2.5",
    control: {
      configId: "model",
      currentModelId: "composer-2.5[fast=false]",
      availableModels: [{ modelId: "composer-2.5[fast=false]", name: "Composer 2.5" }],
    },
    expected: "composer-2.5[fast=false]",
  },
]) {
  test(scenario.name, async (t) => {
    const fixture = createClientFixture(t, { client: scenario.client });
    const pending = fixture.track(
      fixture.client.setSessionModel("session-456", scenario.model, scenario.control),
    );
    const request = await fixture.message(0);
    assert("method" in request);
    assert.equal(request.method, "session/set_config_option");
    assert.deepEqual(request.params, {
      sessionId: "session-456",
      configId: scenario.control.configId,
      value: scenario.expected,
    });
    await fixture.reply(request, { configOptions: [] });
    await pending;
  });
}

test("AcpClient setSessionModel rejects sessions without advertised model control", async () => {
  const client = makeClient();

  await assert.rejects(
    async () => await client.setSessionModel("session-456", "GPT-5-2", undefined),
    /did not advertise a model config option or legacy session\/set_model support/,
  );
});

for (const control of ["model", "config"] as const) {
  test(`AcpClient ${control} control preserves authority failures before model validation`, async (t) => {
    const fixture = createClientFixture(t);
    const failure = new Error("model authority revoked");
    const models = {
      configId: "model",
      currentModelId: "known-model",
      availableModels: [{ modelId: "known-model", name: "Known model" }],
    };
    for (const authority of [
      { signal: AbortSignal.abort(failure) },
      {
        assertActive: () => {
          throw failure;
        },
      },
    ]) {
      await assert.rejects(
        control === "model"
          ? fixture.client.setSessionModel("session-456", "unknown-model", models, authority)
          : fixture.client.setSessionConfigOption(
              "session-456",
              "model",
              "unknown-model",
              models,
              authority,
            ),
        (error: unknown) => error === failure,
      );
      assert.equal(fixture.messages.length, 0);
    }
  });
}

test("AcpClient setSessionModel preserves explicitly advertised legacy model control", async (t) => {
  const fixture = createClientFixture(t);
  const created = fixture.track(fixture.client.createSession("/tmp/acpx-client-legacy-model"));
  const createRequest = await fixture.message(0);
  assert("method" in createRequest);
  assert.equal(createRequest.method, "session/new");
  await fixture.reply(createRequest, {
    sessionId: "legacy-session",
    models: {
      currentModelId: "default-model",
      availableModels: [
        { modelId: "default-model", name: "Default Model" },
        { modelId: "alternate-model", name: "Alternate Model" },
      ],
    },
  });
  const result = await created;
  assert.equal(result.models?.configId, undefined);
  const changed = fixture.track(
    fixture.client.setSessionModel(result.sessionId, "alternate-model", result.models),
  );
  const request = await fixture.message(1);
  assert("method" in request);
  assert.equal(request.method, "session/set_model");
  assert.deepEqual(request.params, { sessionId: "legacy-session", modelId: "alternate-model" });
  await fixture.reply(request, {});
  await changed;
});

for (const scenario of [
  {
    data: { message: "alternate-model requires a Pro plan" },
    expected: "alternate-model requires a Pro plan",
  },
  {
    data: { details: "model quota exhausted", message: "alternate-model requires a Pro plan" },
    expected: "model quota exhausted",
  },
]) {
  test(`AcpClient setSessionModel reports the adapter's ${Object.keys(scenario.data).join(" and ")}`, async (t) => {
    const fixture = createClientFixture(t);
    const created = fixture.track(fixture.client.createSession("/tmp/acpx-client-model-error"));
    const createRequest = await fixture.message(0);
    assert("method" in createRequest);
    await fixture.reply(createRequest, {
      sessionId: "model-error-session",
      models: {
        currentModelId: "default-model",
        availableModels: [
          { modelId: "default-model", name: "Default Model" },
          { modelId: "alternate-model", name: "Alternate Model" },
        ],
      },
    });
    const result = await created;
    const changed = fixture.track(
      fixture.client.setSessionModel(result.sessionId, "alternate-model", result.models),
    );
    const request = await fixture.message(1);
    assert("method" in request && "id" in request);
    assert.equal(request.method, "session/set_model");
    await fixture.send({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32603, message: "Internal error", data: scenario.data },
    });
    await assert.rejects(changed, {
      message: `Failed session/set_model for model "alternate-model": ${scenario.expected} (ACP -32603, adapter reported "Internal error")`,
    });
  });
}

test("AcpClient ignores malformed config snapshots instead of withdrawing the catalog", async (t) => {
  const fixture = createClientFixture(t);
  const pending = fixture.track(
    fixture.client.loadSession("session-null-config", "/tmp/acpx-null-config"),
  );
  const request = await fixture.message(0);
  assert("method" in request);
  assert.equal(request.method, "session/load");
  await fixture.reply(request, { configOptions: null });
  const result = await pending;
  assert.equal(result.configOptionsPresent, false);
  assert.equal(result.configOptions, undefined);
  assert.equal(result.models, undefined);
});

for (const response of [
  null,
  { configOptions: null },
  { configOptions: 5 },
  { configOptions: "oops" },
  { configOptions: {} },
]) {
  test(`AcpClient normalizes a malformed config acknowledgement for queue transport: ${JSON.stringify(response)}`, async (t) => {
    const fixture = createClientFixture(t);
    const pending = fixture.track(
      fixture.client.setSessionConfigOption("session-config", "effort", "high", undefined),
    );
    const request = await fixture.message(0);
    await fixture.reply(request, response as unknown as Record<string, unknown>);
    assert.deepEqual(await pending, {});
  });
}

test("AcpClient closes sessions through session/close and clears the loaded session id", async (t) => {
  const fixture = createClientFixture(t);
  const { client } = fixture;
  const internals = asInternals(client);
  internals.initResult = { agentCapabilities: { sessionCapabilities: { close: {} } } };
  internals.loadedSessionId = "session-close-1";
  assert.equal(client.supportsCloseSession(), true);
  const pending = fixture.track(client.closeSession("session-close-1"));
  const request = await fixture.message(0);
  assert("method" in request);
  assert.equal(request.method, "session/close");
  assert.deepEqual(request.params, { sessionId: "session-close-1" });
  await fixture.reply(request, {});
  await pending;
  assert.equal(internals.loadedSessionId, undefined);
});

test("AcpClient lists agent sessions through session/list", async (t) => {
  const fixture = createClientFixture(t);
  const { client } = fixture;
  asInternals(client).initResult = { agentCapabilities: { sessionCapabilities: { list: {} } } };
  assert.equal(client.supportsListSessions(), true);
  const pending = fixture.track(
    client.listSessions({ cwd: "/tmp/acpx-client-list", cursor: "cursor-1" }),
  );
  const request = await fixture.message(0);
  assert("method" in request);
  assert.equal(request.method, "session/list");
  assert.deepEqual(request.params, { cwd: "/tmp/acpx-client-list", cursor: "cursor-1" });
  await fixture.reply(request, {
    sessions: [
      {
        sessionId: "agent-session-1",
        cwd: "/tmp/acpx-client-list",
        title: "Agent session",
        updatedAt: "2026-05-21T00:00:00.000Z",
        _meta: { messageCount: 3 },
      },
    ],
    nextCursor: "cursor-2",
  });
  const result = await pending;
  assert.equal(result.nextCursor, "cursor-2");
  assert.equal(result.sessions[0]?.sessionId, "agent-session-1");
  assert.deepEqual(result.sessions[0]?._meta, { messageCount: 3 });
});

test("AcpClient session update handling drains queued callbacks and swallows handler failures", async () => {
  const notifications: string[] = [];
  const client = makeClient({
    onSessionUpdate: (notification) => {
      notifications.push(notification.sessionId);
      if (notification.sessionId === "bad") {
        throw new Error("boom");
      }
    },
  });
  const internals = asInternals(client);

  await Promise.all([
    internals.handleSessionUpdate?.({ sessionId: "good" }),
    internals.handleSessionUpdate?.({ sessionId: "bad" }),
  ]);
  await internals.waitForSessionUpdateDrain?.(0, 100);

  assert.deepEqual(notifications, ["good", "bad"]);
  assert.equal(internals.observedSessionUpdates, 2);
  assert.equal(internals.processedSessionUpdates, 2);

  internals.suppressSessionUpdates = true;
  await internals.handleSessionUpdate?.({ sessionId: "suppressed" });
  assert.deepEqual(notifications, ["good", "bad"]);
});

test("AcpClient lifecycle snapshot and cancel helpers reflect active prompt state", async () => {
  const client = makeClient();
  const internals = asInternals(client);

  assert.equal(client.hasActivePrompt(), false);
  assert.equal(await client.requestCancelActivePrompt(), false);
  assert.equal(await client.cancelActivePrompt(0), undefined);

  let cancelledSessionId: string | undefined;
  internals.cancel = async (sessionId: string) => {
    cancelledSessionId = sessionId;
  };
  internals.activePrompt = {
    sessionId: "session-3",
    promise: Promise.resolve({ stopReason: "cancelled" }),
  };
  internals.lastKnownPid = 4321;
  internals.agentStartedAt = "2026-01-01T00:00:00.000Z";

  assert.equal(client.hasActivePrompt(), true);
  assert.equal(client.hasActivePrompt("session-3"), true);
  assert.equal(await client.requestCancelActivePrompt(), true);
  assert.equal(cancelledSessionId, "session-3");

  internals.recordAgentExit?.(internals.agent, "process_exit", 1, "SIGTERM");
  internals.recordAgentExit?.(internals.agent, "pipe_close", 0, null);
  const snapshot = client.getAgentLifecycleSnapshot();
  assert.equal(snapshot.pid, 4321);
  assert.equal(snapshot.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.lastExit?.reason, "process_exit");
  assert.equal(snapshot.lastExit?.unexpectedDuringPrompt, true);

  const cancelled = await client.cancelActivePrompt(50);
  assert.deepEqual(cancelled, { stopReason: "cancelled" });
});

test("AcpClient lifecycle snapshot adds a crash exit status reported after the pipe closes", () => {
  const client = makeClient();
  const internals = asInternals(client);
  const current = { pid: 101 } as ClientInternals["agent"];
  const replaced = { pid: 100 } as ClientInternals["agent"];
  internals.agent = current;
  internals.activePrompt = { sessionId: "session-1", promise: new Promise(() => {}) };

  internals.recordAgentExit?.(current, "connection_close", null, null);
  internals.recordAgentExit?.(replaced, "process_exit", 7, null);
  assert.equal(client.getAgentLifecycleSnapshot().lastExit?.exitCode, null);

  internals.recordAgentExit?.(current, "process_exit", 91, null);
  internals.recordAgentExit?.(current, "process_close", 0, "SIGTERM");
  const lastExit = client.getAgentLifecycleSnapshot().lastExit;
  assert.equal(lastExit?.reason, "connection_close");
  assert.equal(lastExit?.exitCode, 91);
  assert.equal(lastExit?.signal, null);

  // A shutdown acpx started must not save its own SIGTERM as a crash.
  const retired = makeClient();
  const retiredInternals = asInternals(retired);
  retiredInternals.agent = current;
  retiredInternals.closing = true;
  retiredInternals.recordAgentExit?.(current, "connection_close", null, null);
  retiredInternals.recordAgentExit?.(current, "process_exit", null, "SIGTERM");
  assert.equal(retired.getAgentLifecycleSnapshot().lastExit?.signal, null);
});

test(
  "AcpClient coalesces cancellation until the active prompt finishes",
  { timeout: 5_000 },
  async (t) => {
    const fixture = createClientFixture(t);
    const { client } = fixture;
    const first = fixture.prompt("session-cancel", "first");
    await fixture.message(0);

    assert.deepEqual(
      await Promise.all([
        client.cancel("session-cancel"),
        client.requestCancelActivePrompt(),
        client.cancelActivePrompt(0),
      ]),
      [undefined, true, undefined],
    );
    assert.equal(await client.requestCancelActivePrompt(), true);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/cancel"],
    );
    await fixture.reply(await fixture.message(0));
    await first;
    assert.equal(await client.requestCancelActivePrompt(), false);
    assert.equal(await client.cancelActivePrompt(0), undefined);
    assert.equal(fixture.messages.length, 2);

    const second = fixture.prompt("session-cancel", "second");
    await fixture.message(2);
    const waiting = fixture.track(client.cancelActivePrompt(5_000));
    await fixture.message(3);
    await fixture.reply(await fixture.message(2));
    assert.deepEqual(await waiting, { stopReason: "end_turn" });
    await second;
    assert.equal(fixture.messages.length, 4);

    await client.cancel("inactive-session");
    assert.deepEqual(fixture.messages[4], {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "inactive-session" },
    });
  },
);

test(
  "AcpClient cancellation of another session leaves the active prompt available",
  { timeout: 5_000 },
  async (t) => {
    let permissionSignal: AbortSignal | undefined;
    const fixture = createClientFixture(t, {
      client: {
        onPermissionRequest: async (_request, { signal }) => {
          permissionSignal = signal;
          return { outcome: "allow_once" };
        },
      },
    });
    const { client } = fixture;
    const prompt = fixture.prompt("session-active", "hello");
    const request = await fixture.message(0);
    await fixture.permission("session-active");
    assert(permissionSignal);
    await client.cancel("session-other");
    assert.equal(client.hasActivePrompt("session-active"), true);
    assert.equal(permissionSignal.aborted, false);
    assert.deepEqual(fixture.messages[1], {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "session-other" },
    });

    assert.equal(await client.requestCancelActivePrompt(), true);
    assert.equal(permissionSignal.aborted, true);
    assert.deepEqual(fixture.messages[2], {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "session-active" },
    });
    assert.equal(fixture.messages.length, 3);
    await fixture.reply(request);
    await prompt;
  },
);

test(
  "AcpClient coalesces synchronous elicitation and permission abort reentry",
  { timeout: 5_000 },
  async (t) => {
    const reentered: Array<Promise<boolean>> = [];
    const fixture = createClientFixture(t, {
      client: {
        onPermissionRequest: async (_request, { signal }) => {
          signal.addEventListener(
            "abort",
            () => {
              reentered.push(fixture.track(fixture.client.requestCancelActivePrompt()));
            },
            { once: true },
          );
          return { outcome: "allow_once" };
        },
      },
    });
    const { client } = fixture;
    const prompt = fixture.prompt("session-reentry", "hello");
    await fixture.message(0);
    await fixture.permission("session-reentry");
    const active = asInternals(client).activePrompt;
    assert(active?.elicitationController);
    active.elicitationController.signal.addEventListener(
      "abort",
      () => {
        reentered.push(fixture.track(client.requestCancelActivePrompt()));
      },
      { once: true },
    );

    await client.cancel("session-reentry");
    assert.equal(reentered.length, 2);
    assert.deepEqual(await Promise.all(reentered), [true, true]);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/cancel"],
    );
    await fixture.reply(await fixture.message(0));
    await prompt;
  },
);

test(
  "AcpClient queues cancellation before an abort listener starts the next prompt",
  { timeout: 5_000 },
  async (t) => {
    const fixture = createClientFixture(t);
    const { client } = fixture;
    const first = fixture.prompt("session-next", "first");
    await fixture.message(0);
    const active = asInternals(client).activePrompt;
    assert(active?.elicitationController);
    let second: Promise<unknown> | undefined;
    active.elicitationController.signal.addEventListener(
      "abort",
      () => {
        second = fixture.prompt("session-next", "second");
      },
      { once: true },
    );

    await client.cancel("session-next");
    const secondRequest = await fixture.message(2);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/cancel", "session/prompt"],
    );
    assert(second);
    await fixture.reply(await fixture.message(0));
    await fixture.reply(secondRequest);
    await Promise.all([first, second]);
  },
);

test(
  "AcpClient queues a replacement prompt before abort listeners cancel its owner",
  { timeout: 5_000 },
  async (t) => {
    const releaseSecondWrite = createDeferred<void>();
    let promptsWritten = 0;
    const fixture = createClientFixture(t, {
      async write(message) {
        if ("method" in message && message.method === "session/prompt" && ++promptsWritten === 2) {
          await releaseSecondWrite.promise;
        }
      },
      release: () => releaseSecondWrite.resolve(),
    });
    const { client } = fixture;
    const first = fixture.prompt("session-replaced", "first");
    await fixture.message(0);
    const active = asInternals(client).activePrompt;
    assert(active?.elicitationController);
    let cancellation: Promise<boolean> | undefined;
    active.elicitationController.signal.addEventListener(
      "abort",
      () => {
        cancellation = fixture.track(client.requestCancelActivePrompt());
      },
      { once: true },
    );

    const second = fixture.prompt("session-replaced", "second");
    const secondRequest = await fixture.message(1);
    assert("method" in secondRequest);
    assert.equal(secondRequest.method, "session/prompt");
    assert.equal(fixture.messages.length, 2);
    assert(cancellation);
    releaseSecondWrite.resolve();
    assert.equal(await cancellation, true);
    assert.equal(await client.requestCancelActivePrompt(), true);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/prompt", "session/cancel"],
    );
    await fixture.reply(await fixture.message(0));
    await fixture.reply(secondRequest);
    await Promise.all([first, second]);
  },
);

test(
  "AcpClient steers with a concurrent prompt without cancelling the first prompt's permission request",
  { timeout: 5_000 },
  async (t) => {
    const hostDecision = createDeferred<{ outcome: "allow_once" }>();
    const hostCalled = createDeferred<void>();
    const fixture = createClientFixture(t, {
      client: {
        onPermissionRequest: async () => {
          hostCalled.resolve();
          return await hostDecision.promise;
        },
      },
      release: () => hostDecision.resolve({ outcome: "allow_once" }),
    });
    const { client } = fixture;
    const first = fixture.prompt("session-steer", "first");
    const firstRequest = await fixture.message(0);
    const permission = fixture.permission("session-steer");
    await hostCalled.promise;

    const second = fixture.track(
      client.prompt("session-steer", "second", undefined, undefined, undefined, undefined, {
        steer: true,
      }),
    );
    const secondRequest = await fixture.message(1);
    assert("method" in secondRequest);
    assert.equal(secondRequest.method, "session/prompt");
    await fixture.reply(firstRequest);
    assert.equal((await first).stopReason, "end_turn");
    assert.equal(client.hasActivePrompt("session-steer"), true);

    hostDecision.resolve({ outcome: "allow_once" });
    assert.deepEqual((await permission).outcome, { outcome: "selected", optionId: "allow" });
    await fixture.reply(secondRequest);
    assert.equal((await second).stopReason, "end_turn");
    assert.equal(client.hasActivePrompt(), false);
  },
);

test(
  "AcpClient sends _session/steering with a prompt-required idle fallback",
  { timeout: 5_000 },
  async (t) => {
    const fixture = createClientFixture(t);
    const steer = fixture.track(fixture.client.steer("session-ext", "use tabs"));
    const request = await fixture.message(0);
    assert("method" in request);
    assert.equal(request.method, "_session/steering");
    assert.deepEqual(request.params, {
      sessionId: "session-ext",
      prompt: [{ type: "text", text: "use tabs" }],
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    await fixture.reply(request, { outcome: "injected" });
    assert.equal(await steer, "injected");
  },
);

test(
  "AcpClient shares a failed cancellation attempt but permits an explicit retry",
  { timeout: 5_000 },
  async (t) => {
    const attempt = createDeferred<void>();
    const called = createDeferred<void>();
    const fixture = createClientFixture(t, { release: () => attempt.resolve() });
    const { client } = fixture;
    const prompt = fixture.prompt("session-retry", "hello");
    await fixture.message(0);
    const { agent } = fixture.connection;
    const sendCancel = agent.notify.bind(agent);
    let calls = 0;
    agent.notify = (method: string, params?: unknown) => {
      assert.equal(method, "session/cancel");
      calls += 1;
      if (calls === 1) {
        called.resolve();
        return attempt.promise;
      }
      return sendCancel(method, params);
    };
    const failure = new Error("cancel was not enqueued");
    const results = fixture.track(
      Promise.allSettled([client.cancel("session-retry"), client.requestCancelActivePrompt()]),
    );
    await called.promise;
    assert.equal(calls, 1);
    attempt.reject(failure);
    for (const result of await results) {
      assert(result.status === "rejected");
      assert.equal(result.reason, failure);
    }

    assert.equal(await client.requestCancelActivePrompt(), true);
    assert.equal(await client.requestCancelActivePrompt(), true);
    assert.equal(calls, 2);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/cancel"],
    );
    await fixture.reply(await fixture.message(0));
    await prompt;
  },
);

test(
  "AcpClient keeps a successor cancellation when an older attempt rejects",
  { timeout: 5_000 },
  async (t) => {
    const oldAttempt = createDeferred<void>();
    const oldCalled = createDeferred<void>();
    const releaseNewSend = createDeferred<void>();
    const fixture = createClientFixture(t, {
      async write(message) {
        if ("method" in message && message.method === "session/cancel") {
          await releaseNewSend.promise;
        }
      },
      release() {
        oldAttempt.resolve();
        releaseNewSend.resolve();
      },
    });
    const { client } = fixture;
    const first = fixture.prompt("session-isolation", "first");
    await fixture.message(0);
    const { agent } = fixture.connection;
    const sendCancel = agent.notify.bind(agent);
    let calls = 0;
    agent.notify = (method: string, params?: unknown) => {
      assert.equal(method, "session/cancel");
      calls += 1;
      if (calls === 1) {
        oldCalled.resolve();
        return oldAttempt.promise;
      }
      return sendCancel(method, params);
    };
    const oldResult = fixture.track(Promise.allSettled([client.requestCancelActivePrompt()]));
    await oldCalled.promise;
    const second = fixture.prompt("session-isolation", "second");
    const secondRequest = await fixture.message(1);
    const newer = fixture.track(client.requestCancelActivePrompt());
    await fixture.message(2);
    const failure = new Error("old cancel was not enqueued");
    oldAttempt.reject(failure);
    const [result] = await oldResult;
    assert(result?.status === "rejected");
    assert.equal(result.reason, failure);
    const repeated = fixture.track(client.requestCancelActivePrompt());
    releaseNewSend.resolve();
    assert.deepEqual(await Promise.all([newer, repeated]), [true, true]);
    assert.equal(calls, 2);
    assert.deepEqual(
      fixture.messages.map((message) => "method" in message && message.method),
      ["session/prompt", "session/prompt", "session/cancel"],
    );
    await fixture.reply(await fixture.message(0));
    await fixture.reply(secondRequest);
    await Promise.all([first, second]);
  },
);

for (const mode of ["same-session-live", "same-session-cancelled", "different-session"]) {
  test(
    "AcpClient preserves successor permission ownership: " + mode,
    { timeout: 5_000 },
    async (t) => {
      const signals: AbortSignal[] = [];
      const fixture = createClientFixture(t, {
        client: {
          onPermissionRequest: async (_request, { signal }) => {
            signals.push(signal);
            return { outcome: "allow_once" };
          },
        },
      });
      const { client } = fixture;
      const first = fixture.prompt("session-old", "first");
      const firstRequest = await fixture.message(0);
      await fixture.permission("session-old");
      const nextSession = mode === "different-session" ? "session-other" : "session-old";
      const second = fixture.prompt(nextSession, "second");
      const secondRequest = await fixture.message(1);
      await fixture.permission(nextSession);
      assert.equal(signals.length, 2);
      assert.equal(signals[0]?.aborted, mode !== "different-session");
      if (mode === "same-session-cancelled") {
        await client.cancel(nextSession);
      }

      await fixture.reply(firstRequest);
      await first;
      if (mode === "same-session-cancelled") {
        assert.deepEqual(await fixture.permission(nextSession), {
          outcome: { outcome: "cancelled" },
        });
        assert.equal(signals.length, 2);
      } else {
        assert.equal(signals[1]?.aborted, false);
        assert.equal(signals[0]?.aborted, true);
        await client.cancel(nextSession);
        assert.equal(signals[1]?.aborted, true);
      }
      assert.deepEqual(await fixture.permission(nextSession), {
        outcome: { outcome: "cancelled" },
      });
      assert.equal(signals.length, 2);
      await fixture.reply(secondRequest);
      await second;
    },
  );
}

for (const completion of ["older", "newer"]) {
  test(
    "AcpClient preserves pending session permissions behind another active session: " + completion,
    { timeout: 5_000 },
    async (t) => {
      const permissionEntered = createDeferred<AbortSignal>();
      const releasePermission = createDeferred<void>();
      const fixture = createClientFixture(t, {
        client: {
          onPermissionRequest: async (_request, { signal }) => {
            permissionEntered.resolve(signal);
            await releasePermission.promise;
            return { outcome: "allow_once" };
          },
        },
        release: () => releasePermission.resolve(),
      });
      const first = fixture.prompt("session-overlap", "first");
      const firstRequest = await fixture.message(0);
      const second = fixture.prompt("session-overlap", "second");
      const secondRequest = await fixture.message(1);
      const permission = fixture.permission("session-overlap");
      const signal = await permissionEntered.promise;
      const third = fixture.prompt("session-other", "third");
      const thirdRequest = await fixture.message(2);
      const finishOlder = completion === "older";

      await fixture.reply(finishOlder ? firstRequest : secondRequest);
      await (finishOlder ? first : second);
      releasePermission.resolve();
      assert.deepEqual(
        await permission,
        finishOlder
          ? { outcome: { outcome: "selected", optionId: "allow" } }
          : { outcome: { outcome: "cancelled" } },
      );
      assert.equal(signal.aborted, !finishOlder);

      await fixture.reply(finishOlder ? secondRequest : firstRequest);
      await (finishOlder ? second : first);
      assert.equal(signal.aborted, true);
      await fixture.reply(thirdRequest);
      await third;
    },
  );
}

for (const phase of ["cancel", "settle"]) {
  test(
    "AcpClient detaches permission ownership before " + phase + " callbacks",
    { timeout: 5_000 },
    async (t) => {
      const signals: AbortSignal[] = [];
      const fixture = createClientFixture(t, {
        client: {
          onPermissionRequest: async (_request, { signal }) => {
            signals.push(signal);
            return { outcome: "allow_once" };
          },
        },
      });
      const { client } = fixture;
      const first = fixture.prompt("session-callback", "first");
      const firstRequest = await fixture.message(0);
      await fixture.permission("session-callback");
      const active = asInternals(client).activePrompt;
      assert(active?.elicitationController);
      let second: Promise<unknown> | undefined;
      let nextPermission: Promise<RequestPermissionResponse> | undefined;
      active.elicitationController.signal.addEventListener(
        "abort",
        () => {
          second = fixture.prompt("session-callback", "second");
          nextPermission = fixture.permission("session-callback");
        },
        { once: true },
      );

      if (phase === "cancel") {
        await client.cancel("session-callback");
      } else {
        await fixture.reply(firstRequest);
        await first;
      }
      const secondRequest = await fixture.message(phase === "cancel" ? 2 : 1);
      assert(second);
      assert(nextPermission);
      assert.deepEqual(await nextPermission, {
        outcome: { outcome: "selected", optionId: "allow" },
      });
      assert.equal(signals.length, 2);
      assert.notEqual(signals[0], signals[1]);
      assert.equal(signals[0]?.aborted, true);
      assert.equal(signals[1]?.aborted, false);
      await client.cancel("session-callback");
      assert.equal(signals[1]?.aborted, true);

      if (phase === "cancel") {
        await fixture.reply(firstRequest);
        await first;
      }
      await fixture.reply(secondRequest);
      await second;
    },
  );
}

test("AcpClient reports prompt readiness only after the transport accepts the request", async () => {
  const writeEntered = createDeferred<AnyMessage>();
  const releaseWrite = createDeferred<void>();
  const requestWritten = createDeferred<void>();
  const agentToClient = new TransformStream<AnyMessage>();
  const client = makeClient();
  connectClientToStream(client, {
    readable: agentToClient.readable,
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        writeEntered.resolve(message);
        await releaseWrite.promise;
      },
    }),
  });

  let readinessCalls = 0;
  let active = true;
  const prompt = client.prompt(
    "session-write-ready",
    "hello",
    () => {
      readinessCalls += 1;
      requestWritten.resolve();
    },
    undefined,
    undefined,
    { assertActive: () => assert.ok(active, "prompt admission revoked") },
  );
  const request = await writeEntered.promise;

  assert.equal(readinessCalls, 0);
  releaseWrite.resolve();
  await requestWritten.promise;
  assert.equal(readinessCalls, 1);
  active = false;

  await writeAgentMessage(agentToClient.writable, responseFor(request));
  assert.deepEqual(await prompt, { stopReason: "end_turn" });
});

test("AcpClient rejects a failed prompt write without reporting readiness", async () => {
  const writeEntered = createDeferred<void>();
  const failWrite = createDeferred<void>();
  const agentToClient = new TransformStream<AnyMessage>();
  const client = makeClient();
  connectClientToStream(client, {
    readable: agentToClient.readable,
    writable: new WritableStream<AnyMessage>({
      async write() {
        writeEntered.resolve();
        await failWrite.promise;
      },
    }),
  });

  let readinessCalls = 0;
  const prompt = client.prompt("session-write-failed", "hello", () => {
    readinessCalls += 1;
  });

  await writeEntered.promise;
  failWrite.reject(new Error("transport write failed"));
  await assert.rejects(prompt, /transport write failed/);
  assert.equal(readinessCalls, 0);
});

test("AcpClient keeps accepted prompts alive when the readiness observer throws", async () => {
  const writeEntered = createDeferred<AnyMessage>();
  const agentToClient = new TransformStream<AnyMessage>();
  const client = makeClient();
  connectClientToStream(client, {
    readable: agentToClient.readable,
    writable: new WritableStream<AnyMessage>({
      write(message) {
        writeEntered.resolve(message);
      },
    }),
  });

  const prompt = client.prompt("session-observer-failed", "hello", () => {
    throw new Error("observer failed");
  });
  const request = await writeEntered.promise;
  await writeAgentMessage(agentToClient.writable, responseFor(request));

  assert.deepEqual(await prompt, { stopReason: "end_turn" });
});

test("AcpClient keeps a queued prompt unready until its own transport write succeeds", async () => {
  const firstWriteEntered = createDeferred<AnyMessage>();
  const secondWriteEntered = createDeferred<AnyMessage>();
  const releaseFirstWrite = createDeferred<void>();
  const releaseSecondWrite = createDeferred<void>();
  const firstRequestWritten = createDeferred<void>();
  const secondRequestWritten = createDeferred<void>();
  const agentToClient = new TransformStream<AnyMessage>();
  const client = makeClient();
  let writeCount = 0;
  connectClientToStream(client, {
    readable: agentToClient.readable,
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        writeCount += 1;
        if (writeCount === 1) {
          firstWriteEntered.resolve(message);
          await releaseFirstWrite.promise;
          return;
        }
        secondWriteEntered.resolve(message);
        await releaseSecondWrite.promise;
      },
    }),
  });

  let secondReadinessCalls = 0;
  const firstPrompt = client.prompt("session-queued", "first", () => {
    firstRequestWritten.resolve();
  });
  const secondPrompt = client.prompt("session-queued", "second", () => {
    secondReadinessCalls += 1;
    secondRequestWritten.resolve();
  });

  const firstRequest = await firstWriteEntered.promise;
  assert.equal(writeCount, 1);
  assert.equal(secondReadinessCalls, 0);

  releaseFirstWrite.resolve();
  await firstRequestWritten.promise;
  const secondRequest = await secondWriteEntered.promise;
  assert.equal(secondReadinessCalls, 0);

  await writeAgentMessage(agentToClient.writable, responseFor(firstRequest));
  releaseSecondWrite.resolve();
  await secondRequestWritten.promise;
  assert.equal(secondReadinessCalls, 1);
  await writeAgentMessage(agentToClient.writable, responseFor(secondRequest));

  assert.deepEqual(await firstPrompt, { stopReason: "end_turn" });
  assert.deepEqual(await secondPrompt, { stopReason: "end_turn" });
});

for (const outcome of ["revoked", "aborted", "active"] as const) {
  test(
    `AcpClient checks ${outcome} prompt authority after the SDK write queue`,
    { timeout: 5_000 },
    async (t) => {
      const releaseWrite = createDeferred<void>();
      const requestWritten = createDeferred<void>();
      const fixture = createClientFixture(t, {
        release: () => releaseWrite.resolve(),
        async write(message) {
          if ("method" in message && message.method === "session/cancel") {
            await releaseWrite.promise;
          } else {
            await fixture.reply(message);
          }
        },
      });
      const blockedWrite = fixture.track(fixture.client.cancel("write-barrier"));
      await fixture.message(0);
      const error = new Error("prompt admission revoked while queued for writing");
      const controller = new AbortController();
      let active = true;
      let readinessCalls = 0;
      const pending = fixture.track(
        fixture.client.prompt(
          "queued-authority",
          "guarded prompt",
          () => {
            readinessCalls += 1;
            requestWritten.resolve();
          },
          undefined,
          undefined,
          {
            signal: controller.signal,
            assertActive: () => {
              if (!active) {
                throw error;
              }
            },
          },
        ),
      );
      // Drain dispatch microtasks while the prior transport write remains held.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (outcome === "revoked") {
        active = false;
      } else if (outcome === "aborted") {
        controller.abort(error);
      }
      releaseWrite.resolve();
      await blockedWrite;
      const failure = await pending.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      assert.equal(failure, outcome === "active" ? undefined : error);
      if (outcome === "active") {
        await requestWritten.promise;
      }
      assert.equal(readinessCalls, outcome === "active" ? 1 : 0);
      assert.deepEqual(
        fixture.messages.map((message) => ("method" in message ? message.method : undefined)),
        outcome === "active" ? ["session/cancel", "session/prompt"] : ["session/cancel"],
      );
      assert.equal(fixture.client.hasActivePrompt(), false);
      if (outcome === "revoked") {
        assert.equal(controller.signal.aborted, false);
      }
    },
  );
}

test("AcpClient rejects rich prompt content not advertised by promptCapabilities", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let promptCalled = false;
  internals.initResult = {
    agentCapabilities: {
      promptCapabilities: {
        image: true,
      },
    },
  };
  internals.connection = {
    agent: {
      request: async () => {
        promptCalled = true;
        return { stopReason: "end_turn" };
      },
    },
  };

  await assert.rejects(
    async () =>
      await client.prompt("session-audio", [
        { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
      ]),
    (error: unknown) =>
      error instanceof UnsupportedPromptContentError &&
      error.message.includes("promptCapabilities.audio"),
  );
  assert.equal(promptCalled, false);
});

test("AcpClient omits only optional images unsupported by the current peer", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  const text = { type: "text" as const, text: "Continue from the restored history" };
  const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
  const optionalImage = { ...image, _meta: { "ai.openclaw/optional": true } };
  let capturedPrompt: unknown;
  internals.connection = {
    agent: {
      request: async (_method: string, params: { prompt: unknown }) => {
        capturedPrompt = params.prompt;
        return { stopReason: "end_turn" };
      },
    },
  };

  for (const imageSupport of [undefined, false, true, false]) {
    internals.initResult = {
      agentCapabilities: {
        promptCapabilities: imageSupport === undefined ? {} : { image: imageSupport },
      },
    };
    await client.prompt("restored-session", [text, optionalImage]);
    assert.deepEqual(capturedPrompt, imageSupport ? [text, optionalImage] : [text]);
  }

  for (const requiredImage of [
    image,
    { ...image, _meta: { "ai.openclaw/optional": false } },
    { ...image, _meta: { "ai.openclaw/optional": "true" } },
  ]) {
    capturedPrompt = undefined;
    await assert.rejects(
      client.prompt("restored-session", [text, optionalImage, requiredImage]),
      UnsupportedPromptContentError,
    );
    assert.equal(capturedPrompt, undefined);
  }
});

test("AcpClient sends audio prompts when the agent advertises audio support", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let capturedPrompt: unknown;
  internals.initResult = {
    agentCapabilities: {
      promptCapabilities: {
        audio: true,
      },
    },
  };
  internals.connection = {
    agent: {
      request: async (_method: string, params: { prompt: unknown }) => {
        capturedPrompt = params.prompt;
        return { stopReason: "end_turn" };
      },
    },
  };

  await client.prompt("session-audio", [
    { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
  ]);

  assert.deepEqual(capturedPrompt, [{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]);
});

test("AcpClient does not infer prompt readiness from connection promise creation", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let resolvePrompt!: (value: { stopReason: "end_turn" }) => void;
  const promptResponse = new Promise<{ stopReason: "end_turn" }>((resolve) => {
    resolvePrompt = resolve;
  });
  let reported = false;
  internals.connection = {
    agent: { request: () => promptResponse },
  };

  const pending = client.prompt("session-start", "hello", () => {
    reported = true;
  });
  await Promise.resolve();

  assert.equal(reported, false);
  assert.equal(client.hasActivePrompt(), true);
  resolvePrompt({ stopReason: "end_turn" });
  assert.deepEqual(await pending, { stopReason: "end_turn" });
  assert.equal(reported, false);
});

test("AcpClient does not report prompt readiness when request creation throws", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let reported = false;
  internals.connection = {
    agent: {
      request: () => {
        throw new Error("request creation failed");
      },
    },
  };

  await assert.rejects(
    client.prompt("session-start-failure", "hello", () => {
      reported = true;
    }),
    /request creation failed/,
  );

  assert.equal(reported, false);
});

test("AcpClient does not report prompt readiness when the connection is already closed", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let reported = false;
  const failure = new Error("ACP connection closed");
  internals.connection = {
    signal: AbortSignal.abort(failure),
    agent: { request: () => Promise.reject(failure) },
  };

  await assert.rejects(
    client.prompt("session-closed-before-start", "hello", () => {
      reported = true;
    }),
    failure,
  );

  assert.equal(reported, false);
});

test("AcpClient does not submit a prompt after agent exit settles the queued request", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let promptCalls = 0;
  let reported = false;
  internals.connection = {
    agent: {
      request: async () => {
        promptCalls += 1;
        return { stopReason: "end_turn" as const };
      },
    },
  };

  const pending = client.prompt("session-exited-before-start", "hello", () => {
    reported = true;
  });
  internals.recordAgentExit?.(internals.agent, "connection_close", null, null);

  await assert.rejects(pending, AgentDisconnectedError);
  await Promise.resolve();
  assert.equal(promptCalls, 0);
  assert.equal(reported, false);
});

test("AcpClient does not report prompt readiness when the connection closes during request creation", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  const connection = new AbortController();
  let reported = false;
  internals.connection = {
    signal: connection.signal,
    agent: {
      request: () => {
        connection.abort(new Error("closed after request creation began"));
        return Promise.resolve({ stopReason: "end_turn" });
      },
    },
  };

  await client.prompt("session-close-during-start", "hello", () => {
    reported = true;
  });

  assert.equal(reported, false);
});

test("AcpClient prompt rejects when the agent disconnects mid-prompt", async () => {
  const client = makeClient();
  const internals = asInternals(client);

  internals.connection = {
    agent: { request: async () => await new Promise(() => {}) },
  };

  const pending = client.prompt("session-5", "sleep 60000");
  internals.recordAgentExit?.(internals.agent, "connection_close", null, null);

  const result = await Promise.race([
    pending.then(
      () => ({ type: "resolved" as const }),
      (error) => ({ type: "rejected" as const, error }),
    ),
    new Promise<{ type: "timeout" }>((resolve) => {
      setTimeout(() => resolve({ type: "timeout" }), 100);
    }),
  ]);

  assert.equal(result.type, "rejected");
  assert(result.error instanceof AgentDisconnectedError);
  assert.match(result.error.message, /disconnected during request/i);
  assert.equal(client.hasActivePrompt(), false);
});

test("AcpClient reports ordered process lifecycle events to embedding hosts", async () => {
  const observed: string[] = [];
  let launchId: string | undefined;
  let pid: number | undefined;
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    processLaunchScope: { kind: "runtime-session", sessionKey: "lease-session" },
    processLifecycle: {
      onBeforeSpawn: (launch) => {
        observed.push("before");
        launchId = launch.launchId;
        assert.equal(Object.isFrozen(launch), true);
        assert.equal(Object.isFrozen(launch.args), true);
        assert.deepEqual(launch.scope, {
          kind: "runtime-session",
          sessionKey: "lease-session",
        });
        assert.equal(launch.cwd, process.cwd());
        assert(launch.command.length > 0);
      },
      onSpawned: (started) => {
        observed.push("spawned");
        assert.equal(started.launchId, launchId);
        assert.equal(Object.isFrozen(started), true);
        assert(Number.isInteger(started.pid));
        assert(started.startedAt.length > 0);
        pid = started.pid;
      },
      onSpawnFailed: () => {
        assert.fail("spawn should succeed");
      },
      onExit: (exit) => {
        observed.push("exit");
        assert.equal(exit.launchId, launchId);
        assert.equal(exit.pid, pid);
        assert(exit.exitedAt.length > 0);
        resolveExit?.();
      },
    },
  });

  await client.start();
  await client.close();
  await exited;

  assert.deepEqual(observed, ["before", "spawned", "exit"]);
});

test("AcpClient aborts before spawn when lifecycle admission fails", async () => {
  const admissionError = new Error("lease persistence failed");
  let spawned = false;
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    processLifecycle: {
      onBeforeSpawn: async () => {
        throw admissionError;
      },
      onSpawned: () => {
        spawned = true;
      },
    },
  });

  await assert.rejects(
    () => client.start(),
    (error: unknown) => {
      assert.equal(error, admissionError);
      return true;
    },
  );
  assert.equal(spawned, false);
});

test("AcpClient retires a launcher child cancelled during spawn adoption", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled during adoption");
  let child: ReturnType<typeof spawn> | undefined;
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    launchProcess(command, args, options) {
      const pending = spawn(command, args, options);
      child = pending;
      const { pid, stdin, stdout, stderr } = pending;
      Object.assign(pending, { pid: undefined, stdin: null, stdout: null, stderr: null });
      pending.once("spawn", () => Object.assign(pending, { pid, stdin, stdout, stderr }));
      queueMicrotask(() => controller.abort(reason));
      return pending;
    },
  });
  try {
    await assert.rejects(client.start({ signal: controller.signal }), (error) => error === reason);
    assert.ok(child?.pid);
    assert.ok(child.signalCode || child.exitCode !== null);
  } finally {
    await client.close();
  }
});

test("AcpClient correlates spawn failures with the prepared launch", async () => {
  let launchId: string | undefined;
  let failureLaunchId: string | undefined;
  let observedFailure: unknown;
  let exited = false;
  const client = makeClient({
    agentCommand: "acpx-test-missing-agent",
    agentArgv: ["acpx-test-missing-agent"],
    processLifecycle: {
      onBeforeSpawn: (launch) => {
        launchId = launch.launchId;
      },
      onSpawnFailed: (failure) => {
        failureLaunchId = failure.launchId;
        observedFailure = failure.error;
        assert(failure.failedAt.length > 0);
      },
      onExit: () => {
        exited = true;
      },
    },
  });

  await assert.rejects(
    () => client.start(),
    (error: unknown) => {
      assert(error instanceof AgentSpawnError);
      assert.equal(error, observedFailure);
      return true;
    },
  );
  assert.equal(failureLaunchId, launchId);
  assert.equal(exited, false);
});

test(
  "AcpClient diagnoses the prepared command using its child PATH and cwd",
  { skip: process.platform === "win32" },
  async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-spawn-diagnostic-"));
    const bin = path.join(cwd, "bin");
    await fs.mkdir(bin);
    const command = path.basename(process.execPath);
    const options = {
      agentCommand: "display-command",
      agentArgv: [command],
      cwd,
      agentProcessEnv: { PATH: "bin" },
    };
    try {
      await assert.rejects(makeClient(options).start(), (error: unknown) => {
        assert(error instanceof AgentSpawnError);
        assert(
          error.message.includes(
            `No runnable executable named ${JSON.stringify(command)} was found on the child PATH.`,
          ),
        );
        assert.equal(error.agentCommand, "display-command");
        return true;
      });

      await fs.writeFile(path.join(bin, command), "#!/acpx-missing-test-interpreter\n", {
        mode: 0o755,
      });
      await assert.rejects(makeClient(options).start(), (error: unknown) => {
        assert(error instanceof AgentSpawnError);
        assert.match(error.message, /required executable, interpreter, working directory/i);
        assert.doesNotMatch(
          error.message,
          /No runnable executable|Executable path could not be resolved/,
        );
        return true;
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

test(
  "AcpClient launches installed opencode only from an agent PATH",
  { skip: process.platform === "win32" },
  async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-opencode-path-"));
    const bin = path.join(cwd, "bin");
    const spaced = path.join(cwd, "bin ");
    await fs.mkdir(bin);
    await fs.mkdir(spaced);
    for (const dir of [cwd, bin, spaced]) {
      await fs.writeFile(path.join(dir, "opencode"), "#!/bin/sh\n", { mode: 0o755 });
    }
    const defaultArgv = ["npx", "-y", "--package=opencode-ai", "--", "opencode", "acp"];
    const launchFor = async (env: Partial<ConstructorParameters<typeof AcpClient>[0]>) =>
      await asInternals(
        makeClient({ agentCommand: defaultArgv.join(" "), agentArgv: defaultArgv, cwd, ...env }),
      ).resolveAgentLaunchPlan?.(0);
    try {
      for (const [pathValue, expected] of [
        ["", "/usr/bin:/bin"],
        [":", "/usr/bin:/bin"],
        ["::", "/usr/bin:/bin"],
        [" : ", " : "],
        [":missing::also-missing:", "missing:also-missing"],
      ] as const) {
        const plan = await launchFor({ agentProcessEnv: { PATH: pathValue } });
        assert.equal(plan?.spawnCommand, "npx", JSON.stringify(pathValue));
        assert.deepEqual(plan?.args, defaultArgv.slice(1));
        assert.equal(plan?.spawnOptions.env.PATH, expected);
      }
      const blocked = await launchFor({ agentProcessEnvBlock: ["PATH"] });
      assert.equal(blocked?.spawnCommand, "npx");
      assert.equal(blocked?.spawnOptions.env.PATH, undefined);
      assert.deepEqual(blocked?.args, defaultArgv.slice(1));
      for (const [pathValue, expected] of [
        [bin, bin],
        [`:${bin}`, bin],
        [`${bin}:`, bin],
        [`missing::${bin}`, bin],
        [`:${spaced}:${bin}`, spaced],
        [`.:${bin}`, cwd],
      ]) {
        const plan = await launchFor({ agentProcessEnv: { PATH: pathValue } });
        assert.equal(
          plan?.spawnCommand,
          path.join(expected, "opencode"),
          JSON.stringify(pathValue),
        );
        assert.deepEqual(plan?.args, ["acp"]);
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

test("AcpClient does not await non-settling spawn failure observers", async () => {
  let observerCalled = false;
  const client = makeClient({
    agentCommand: "acpx-test-missing-agent",
    agentArgv: ["acpx-test-missing-agent"],
    processLifecycle: {
      onSpawnFailed: () => {
        observerCalled = true;
        return new Promise<void>(() => {});
      },
    },
  });

  const result = await Promise.race([
    client.start().then(
      () => ({ type: "resolved" as const }),
      (error: unknown) => ({ type: "rejected" as const, error }),
    ),
    new Promise<{ type: "timeout" }>((resolve) => {
      setTimeout(() => resolve({ type: "timeout" }), 100);
    }),
  ]);

  assert.equal(observerCalled, true);
  assert.equal(result.type, "rejected");
  assert(result.error instanceof AgentSpawnError);
});

test("AcpClient terminates a spawned process when spawned admission fails", async () => {
  const admissionError = new Error("spawned lease persistence failed");
  let spawnedPid: number | undefined;
  let exitedPid: number | undefined;
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    processLifecycle: {
      onSpawned: (started) => {
        spawnedPid = started.pid;
        throw admissionError;
      },
      onExit: (exit) => {
        exitedPid = exit.pid;
        resolveExit?.();
      },
    },
  });

  await assert.rejects(
    () => client.start(),
    (error: unknown) => {
      assert.equal(error, admissionError);
      return true;
    },
  );
  await exited;

  assert.equal(exitedPid, spawnedPid);
});

test("AcpClient reports an early exit after spawned admission settles", async () => {
  const admissionError = new Error("spawned lease persistence failed");
  const observed: string[] = [];
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    processLifecycle: {
      onSpawned: async (started) => {
        observed.push("spawned:start");
        process.kill(started.pid);
        await new Promise((resolve) => setTimeout(resolve, 100));
        observed.push("spawned:end");
        throw admissionError;
      },
      onExit: () => {
        observed.push("exit");
        resolveExit?.();
      },
    },
  });

  await assert.rejects(
    () => client.start(),
    (error: unknown) => {
      assert.equal(error, admissionError);
      return true;
    },
  );
  await exited;

  assert.deepEqual(observed, ["spawned:start", "spawned:end", "exit"]);
});

test("AcpClient rejects when the agent exits during successful spawned admission", async () => {
  const stderrLine = "exited during spawned admission";
  const observed: string[] = [];
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [
      process.execPath,
      "--eval",
      `setTimeout(() => {
        process.stderr.write(${JSON.stringify(`${stderrLine}\n`)});
        process.exit(17);
      }, 20);`,
    ],
    processLifecycle: {
      onSpawned: async () => {
        observed.push("spawned:start");
        await new Promise((resolve) => setTimeout(resolve, 100));
        observed.push("spawned:end");
      },
      onExit: () => {
        observed.push("exit");
        resolveExit?.();
      },
    },
  });

  const result = await Promise.race([
    client.start().then(
      () => ({ type: "resolved" as const }),
      (error: unknown) => ({ type: "rejected" as const, error }),
    ),
    new Promise<{ type: "timeout" }>((resolve) => {
      setTimeout(() => resolve({ type: "timeout" }), 2_000);
    }),
  ]);

  assert.equal(result.type, "rejected");
  assert(result.error instanceof AgentStartupError);
  assert.equal(result.error.exitCode, 17);
  assert.equal(result.error.signal, null);
  assert.match(result.error.message, /exited during spawned admission/);
  await exited;
  assert.deepEqual(observed, ["spawned:start", "spawned:end", "exit"]);
});

test("AcpClient reports a prior launch exit without invalidating the current launch", async (t) => {
  const observed: Array<{ exitCode: number | null; signal: NodeJS.Signals | null }> = [];
  const client = makeClient({
    agentCommand: process.execPath,
    agentArgv: [process.execPath, path.join(process.cwd(), "dist-test", "test", "mock-agent.js")],
    processLifecycle: {
      onExit: ({ exitCode, signal }) => {
        observed.push({ exitCode, signal });
      },
    },
  });
  t.after(async () => await client.close());
  const child = spawn(process.execPath, ["--eval", "process.exit(17)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  assert.equal(child.exitCode, 17);
  await client.start();

  const startedProcess: AcpProcessStarted = Object.freeze({
    launchId: "already-exited-launch",
    scope: Object.freeze({ kind: "client" }),
    command: process.execPath,
    args: Object.freeze(["--eval", "process.exit(17)"]),
    cwd: process.cwd(),
    pid: child.pid!,
    startedAt: new Date().toISOString(),
  });
  const internals = asInternals(client);
  internals.attachAgentLifecycleObservers?.(child, startedProcess, Promise.resolve());
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(observed, [{ exitCode: 17, signal: null }]);
  assert.equal(client.getAgentLifecycleSnapshot().lastExit, undefined);
  assert.equal(client.getAgentLifecycleSnapshot().running, true);
});

test("AcpClient start fails fast when the agent exits during initialize", async () => {
  const stderrLine = "startup boom";
  const client = makeClient({
    agentCommand: `${JSON.stringify(process.execPath)} --eval ${JSON.stringify(
      `process.stderr.write(${JSON.stringify(`${stderrLine}\n`)}); process.exit(1);`,
    )}`,
  });

  const startedAt = Date.now();
  await assert.rejects(
    () => client.start(),
    (error: unknown) => {
      assert(error instanceof AgentStartupError);
      assert.equal(error.exitCode, 1);
      assert.equal(error.signal, null);
      assert.match(error.message, /startup boom/);
      return true;
    },
  );
  assert(Date.now() - startedAt < 2_000);
});

test("AcpClient shares in-flight cleanup across concurrent close calls", async () => {
  const client = makeClient();
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  let shutdowns = 0;
  asInternals(client).terminalManager = {
    shutdown: async () => {
      shutdowns += 1;
      entered.resolve();
      await release.promise;
    },
  };
  const first = client.close();
  await entered.promise;
  const second = client.close();
  try {
    assert.equal(first, second);
    assert.equal(shutdowns, 1);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
});

test("AcpClient close cancels a start waiting for earlier cleanup", async () => {
  let launches = 0;
  const client = makeClient({
    processLifecycle: {
      onBeforeSpawn: () => {
        launches += 1;
        throw new Error("queued start reached spawn after close");
      },
    },
  });
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  asInternals(client).terminalManager = {
    shutdown: async () => {
      entered.resolve();
      await release.promise;
    },
  };
  const retiring = client.close();
  await entered.promise;
  const starting = assert.rejects(client.start(), /closed while the agent was starting/);
  const closing = client.close();
  release.resolve();
  await Promise.all([retiring, starting, closing]);
  assert.equal(launches, 0);
});

test("AcpClient close resets in-memory state and shuts down terminal manager", async () => {
  const client = makeClient();
  const internals = asInternals(client);
  let shutdownCalls = 0;
  let killCalls = 0;
  let unrefCalls = 0;

  internals.terminalManager = {
    shutdown: async () => {
      shutdownCalls += 1;
    },
  };

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  internals.agent = {
    pid: 9876,
    killed: false,
    exitCode: 0,
    signalCode: null,
    stdin: Object.assign(stdin, {
      end: () => stdin.destroy(),
      destroy: () => PassThrough.prototype.destroy.call(stdin),
    }),
    stdout: Object.assign(stdout, {
      destroy: () => PassThrough.prototype.destroy.call(stdout),
    }),
    stderr: Object.assign(stderr, {
      destroy: () => PassThrough.prototype.destroy.call(stderr),
    }),
    kill: () => {
      killCalls += 1;
    },
    unref: () => {
      unrefCalls += 1;
    },
  };
  internals.connection = { close: () => {} };
  internals.activePrompt = {
    sessionId: "session-4",
    promise: new Promise(() => {}),
  };
  internals.cancellingSessionIds.add("session-4");
  internals.notePromptPermissionFailure?.("session-4", new PermissionPromptUnavailableError());
  internals.observedSessionUpdates = 5;
  internals.processedSessionUpdates = 4;
  internals.suppressSessionUpdates = true;

  await client.close();

  assert.equal(shutdownCalls, 1);
  assert.equal(killCalls, 0);
  assert.equal(unrefCalls, 0);
  assert.equal(internals.connection, undefined);
  assert.equal(internals.agent, undefined);
  assert.equal(internals.activePrompt, undefined);
  assert.equal(internals.cancellingSessionIds.size, 0);
  assert.equal(internals.promptPermissionFailures.size, 0);
  assert.equal(internals.observedSessionUpdates, 0);
  assert.equal(internals.processedSessionUpdates, 0);
  assert.equal(internals.suppressSessionUpdates, false);
  assert.equal(internals.closing, true);
});

for (const fallback of ["host", "mode"] as const) {
  for (const newerPlainTurn of [false, true]) {
    test(`unowned permission requests cannot bypass a turn handler through ${fallback} (newer plain turn: ${newerPlainTurn})`, async (t) => {
      const calls: string[] = [];
      const fixture = createClientFixture(t, {
        client: {
          permissionMode: fallback === "host" ? "deny-all" : "approve-all",
          ...(fallback === "host"
            ? {
                onPermissionRequest: async () => {
                  calls.push("runtime");
                  return { outcome: "allow_once" as const };
                },
              }
            : {}),
        },
      });
      const prompt = fixture.track(
        fixture.client.prompt("owned-session", "hello", undefined, undefined, async () => {
          calls.push("turn");
          return { outcome: "reject_once" };
        }),
      );
      const request = await fixture.message(0);
      const newer = newerPlainTurn ? fixture.prompt("plain-session", "hello") : undefined;
      const newerRequest = newer ? await fixture.message(1) : undefined;
      await fixture.send({
        jsonrpc: "2.0",
        id: "unowned",
        method: "session/request_permission",
        params: makePermissionRequest("unknown-session", "edit"),
      });
      const response = await fixture.response("unowned");
      assert("result" in response);
      assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
      assert.deepEqual(calls, []);
      if (newerRequest) {
        await fixture.send({
          jsonrpc: "2.0",
          id: "known-plain",
          method: "session/request_permission",
          params: makePermissionRequest("plain-session", "edit"),
        });
        const known = await fixture.response("known-plain");
        assert("result" in known);
        assert.deepEqual(known.result, { outcome: { outcome: "selected", optionId: "allow" } });
        await fixture.reply(newerRequest);
        await newer;
        await fixture.send({
          jsonrpc: "2.0",
          id: "still-unowned",
          method: "session/request_permission",
          params: makePermissionRequest("unknown-session", "edit"),
        });
        const stillUnowned = await fixture.response("still-unowned");
        assert("result" in stillUnowned);
        assert.deepEqual(stillUnowned.result, { outcome: { outcome: "cancelled" } });
      }
      await fixture.reply(request);
      await prompt;
      await fixture.send({
        jsonrpc: "2.0",
        id: "outside-prompt",
        method: "session/request_permission",
        params: makePermissionRequest("unknown-session", "edit"),
      });
      const outside = await fixture.response("outside-prompt");
      assert("result" in outside);
      assert.deepEqual(outside.result, { outcome: { outcome: "selected", optionId: "allow" } });
    });
  }
}

test(
  "a timed-out prompt cannot retire a same-session successor's permission owner",
  { timeout: 10_000 },
  async (t) => {
    const startTimeout = createDeferred<void>();
    const permissionEntered = createDeferred<AbortSignal>();
    const releasePermission = createDeferred<void>();
    const fixture = createClientFixture(t, {
      client: {
        permissionMode: "deny-all",
        onPermissionRequest: async (_request, { signal }) => {
          permissionEntered.resolve(signal);
          await releasePermission.promise;
          return { outcome: "allow_once" };
        },
      },
      release: () => {
        startTimeout.resolve();
        releasePermission.resolve();
      },
    });
    const first = fixture.track(
      runPromptTurn({
        client: fixture.client,
        sessionId: "same-session",
        prompt: "old",
        timeoutMs: 5,
        conversation: createSessionConversation(),
        onPromptStarted: () => startTimeout.promise,
      }),
    );
    const firstRequest = await fixture.message(0);
    const second = fixture.prompt("same-session", "successor");
    const secondRequest = await fixture.message(1);
    await fixture.send({
      jsonrpc: "2.0",
      id: "successor-permission",
      method: "session/request_permission",
      params: makePermissionRequest("same-session", "edit"),
    });
    const signal = await permissionEntered.promise;
    startTimeout.resolve();
    await assert.rejects(first, /Timed out/u);
    assert.equal(signal.aborted, false);
    releasePermission.resolve();
    const response = await fixture.response("successor-permission");
    assert("result" in response);
    assert.deepEqual(response.result, { outcome: { outcome: "selected", optionId: "allow" } });
    await fixture.reply(firstRequest, { stopReason: "cancelled" });
    await fixture.reply(secondRequest);
    await second;
  },
);

test("pending session permissions use their own turn handler behind another active session", async (t) => {
  const calls: string[] = [];
  const fixture = createClientFixture(t);
  const first = fixture.track(
    fixture.client.prompt("first-session", "hello", undefined, undefined, async () => {
      calls.push("first");
      return { outcome: "allow_once" };
    }),
  );
  const firstRequest = await fixture.message(0);
  const second = fixture.track(
    fixture.client.prompt("second-session", "hello", undefined, undefined, async () => {
      calls.push("second");
      return { outcome: "reject_once" };
    }),
  );
  const secondRequest = await fixture.message(1);
  await fixture.send({
    jsonrpc: "2.0",
    id: "first-permission",
    method: "session/request_permission",
    params: makePermissionRequest("first-session", "edit"),
  });
  const response = await fixture.response("first-permission");
  assert("result" in response);
  assert.deepEqual(response.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.deepEqual(calls, ["first"]);
  await fixture.reply(firstRequest);
  await fixture.reply(secondRequest);
  await Promise.all([first, second]);
});

const delegatedRequestScenarios: Array<{
  name: string;
  operation: "permission" | "write" | "terminal";
  client?: Partial<ConstructorParameters<typeof AcpClient>[0]>;
}> = [
  { name: "permission", operation: "permission" },
  {
    name: "permission after empty host result",
    operation: "permission",
    client: { onPermissionRequest: async () => undefined },
  },
  {
    name: "permission after host error",
    operation: "permission",
    client: {
      onPermissionRequest: async () => {
        throw new Error("synthetic host failure");
      },
    },
  },
  {
    name: "escalated permission",
    operation: "permission",
    client: { permissionPolicy: { escalate: ["edit"] } },
  },
  { name: "write", operation: "write" },
  { name: "terminal", operation: "terminal" },
];

for (const scenario of delegatedRequestScenarios) {
  const { operation } = scenario;
  for (const phase of ["cancel", "settle", "request-cancel"] as const) {
    test(
      `delegated ${scenario.name} requests cannot outlive prompt ${phase}`,
      { timeout: 10_000 },
      async (t) => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-delegated-lifetime-"));
        const question = pendingPermissionQuestion();
        const { entered, answer } = question;
        const fixture = createClientFixture(t, {
          client: { cwd, permissionMode: "approve-reads", ...scenario.client },
          release: () => answer.resolve("n"),
        });
        try {
          await withTtyState({ stdin: true, stderr: true }, async () => {
            await withMockedReadline(question.createInterface, async () => {
              const sessionId = "session-lifetime";
              const marker = path.join(cwd, "late-effect.txt");
              const prompt = fixture.prompt(sessionId, "request a synthetic operation");
              const promptRequest = await fixture.message(0);
              const request = delegatedOperationRequest(operation, sessionId, marker);
              await fixture.send(request);
              await entered.promise;
              if (phase === "cancel") {
                await fixture.client.cancel(sessionId);
              }
              if (phase === "request-cancel") {
                await fixture.send({
                  jsonrpc: "2.0",
                  method: "$/cancel_request",
                  params: { requestId: "delegated-operation" },
                });
              } else {
                await fixture.reply(promptRequest, {
                  stopReason: phase === "cancel" ? "cancelled" : "end_turn",
                });
                await prompt;
              }
              await new Promise<void>((resolve) => setImmediate(resolve));
              const closedBeforeLateAnswer = question.isClosed();
              answer.resolve("y");
              const response = await fixture.response("delegated-operation");
              if (operation === "terminal" && "result" in response) {
                const terminalId = (response.result as { terminalId?: string }).terminalId;
                if (terminalId) {
                  await asInternals(fixture.client).terminalManager?.waitForTerminalExit?.({
                    sessionId,
                    terminalId,
                  });
                }
              }
              assert.equal(closedBeforeLateAnswer, true, "retiring the turn closes its question");
              if (operation === "permission") {
                assert("result" in response);
                assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
                assert.equal(fixture.client.getPermissionStats().approved, 0);
              } else {
                assert("error" in response, "retired operations must return a cancellation error");
                await assert.rejects(fs.access(marker), { code: "ENOENT" });
              }
              if (phase === "request-cancel") {
                await fixture.send({
                  jsonrpc: "2.0",
                  id: "still-active",
                  method: "session/request_permission",
                  params: makePermissionRequest(sessionId, "read"),
                });
                const next = await fixture.response("still-active");
                assert("result" in next);
                assert.deepEqual(next.result, {
                  outcome: { outcome: "selected", optionId: "allow" },
                });
                await fixture.reply(promptRequest);
                await prompt;
              }
            });
          });
        } finally {
          answer.resolve("n");
          await fixture.client.close();
          await fs.rm(cwd, { recursive: true, force: true });
        }
      },
    );
  }
}

function delegatedOperationRequest(
  operation: "permission" | "write" | "terminal",
  sessionId: string,
  marker: string,
): AnyMessage {
  if (operation === "permission") {
    return {
      jsonrpc: "2.0",
      id: "delegated-operation",
      method: "session/request_permission",
      params: makePermissionRequest(sessionId, "edit"),
    };
  }
  return {
    jsonrpc: "2.0",
    id: "delegated-operation",
    method: operation === "write" ? "fs/write_text_file" : "terminal/create",
    params:
      operation === "write"
        ? { sessionId, path: marker, content: "late write" }
        : {
            sessionId,
            command: process.execPath,
            args: [
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], 'late terminal')",
              marker,
            ],
          },
  };
}

function pendingPermissionQuestion() {
  const entered = createDeferred<void>();
  const answer = createDeferred<string>();
  let closed = false;
  return {
    entered,
    answer,
    isClosed: () => closed,
    createInterface: () => ({
      question: async (_prompt: string, options?: { signal?: AbortSignal }) => {
        entered.resolve();
        const aborted = createDeferred<string>();
        const onAbort = () => aborted.reject(options?.signal?.reason);
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await Promise.race([answer.promise, aborted.promise]);
        } finally {
          options?.signal?.removeEventListener("abort", onAbort);
        }
      },
      close: () => {
        closed = true;
      },
    }),
  };
}

test(
  "expired runtime prompts do not invoke late elicitation handlers",
  { timeout: 10_000 },
  async (t) => {
    let calls = 0;
    const fixture = createClientFixture(t, { client: { elicitationModes: ["form"] } });
    const turn = fixture.track(
      runPromptTurn({
        client: fixture.client,
        sessionId: "expired-session",
        prompt: "hello",
        timeoutMs: 5,
        conversation: createSessionConversation(),
        onElicitation: async () => {
          calls += 1;
          return { action: "accept", content: { answer: "late" } };
        },
      }),
    );
    const request = await fixture.message(0);
    await assert.rejects(turn, /Timed out/u);
    await fixture.send({
      jsonrpc: "2.0",
      id: "late-elicitation",
      method: methods.client.elicitation.create,
      params: {
        mode: "form",
        sessionId: "expired-session",
        message: "Late question",
        requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
      },
    });
    const response = await fixture.response("late-elicitation");
    assert("result" in response);
    assert.equal((response.result as { action?: string }).action, "cancel");
    assert.equal(calls, 0);
    await fixture.reply(request, { stopReason: "cancelled" });
  },
);

test(
  "changing an admitted prompt's host guard does not revoke future tool or file permission",
  { timeout: 10_000 },
  async (t) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-admitted-authority-"));
    const fixture = createClientFixture(t, { client: { cwd, permissionMode: "approve-all" } });
    let active = true;
    const written = createDeferred<void>();
    const prompt = fixture.track(
      fixture.client.prompt(
        "admitted-session",
        "hello",
        () => written.resolve(),
        undefined,
        undefined,
        { assertActive: () => assert(active, "admission revoked") },
      ),
    );
    try {
      const request = await fixture.message(0);
      await written.promise;
      active = false;
      await fixture.send({
        jsonrpc: "2.0",
        id: "admitted-permission",
        method: "session/request_permission",
        params: makePermissionRequest("admitted-session", "edit"),
      });
      const permission = await fixture.response("admitted-permission");
      assert("result" in permission);
      assert.deepEqual(permission.result, { outcome: { outcome: "selected", optionId: "allow" } });
      const file = path.join(cwd, "admitted.txt");
      await fixture.send({
        jsonrpc: "2.0",
        id: "admitted-write",
        method: "fs/write_text_file",
        params: { sessionId: "admitted-session", path: file, content: "still admitted" },
      });
      assert("result" in (await fixture.response("admitted-write")));
      assert.equal(await fs.readFile(file, "utf8"), "still admitted");
      await fixture.reply(request);
      await prompt;
    } finally {
      await fixture.client.close();
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

test(
  "client close revokes permission questions before awaiting terminal cleanup",
  { timeout: 10_000 },
  async (t) => {
    const question = pendingPermissionQuestion();
    const shutdownEntered = createDeferred<void>();
    const releaseShutdown = createDeferred<void>();
    const fixture = createClientFixture(t, {
      client: { permissionMode: "approve-reads" },
      release: () => {
        question.answer.resolve("n");
        releaseShutdown.resolve();
      },
    });
    const terminals = asInternals(fixture.client).terminalManager;
    assert(terminals);
    const shutdown = terminals.shutdown.bind(terminals);
    terminals.shutdown = async () => {
      shutdownEntered.resolve();
      await releaseShutdown.promise;
      await shutdown();
    };
    await withTtyState({ stdin: true, stderr: true }, async () => {
      await withMockedReadline(question.createInterface, async () => {
        const prompt = fixture.prompt("closing-session", "hello");
        await fixture.message(0);
        await fixture.send({
          jsonrpc: "2.0",
          id: "closing-permission",
          method: "session/request_permission",
          params: makePermissionRequest("closing-session", "edit"),
        });
        await question.entered.promise;
        const closing = fixture.track(fixture.client.close());
        try {
          await shutdownEntered.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          const closedBeforeLateAnswer = question.isClosed();
          question.answer.resolve("y");
          const response = await fixture.response("closing-permission");
          assert.equal(closedBeforeLateAnswer, true);
          assert("result" in response);
          assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
        } finally {
          question.answer.resolve("n");
          releaseShutdown.resolve();
          await closing;
          await Promise.allSettled([prompt]);
        }
      });
    });
  },
);

test(
  "runtime timeout revokes pending permission before draining late updates",
  { timeout: 10_000 },
  async (t) => {
    const question = pendingPermissionQuestion();
    const drainEntered = createDeferred<void>();
    const releaseDrain = createDeferred<void>();
    const fixture = createClientFixture(t, {
      client: { permissionMode: "approve-reads" },
      release: () => {
        question.answer.resolve("n");
        releaseDrain.resolve();
      },
    });
    fixture.client.waitForSessionUpdatesIdle = async () => {
      drainEntered.resolve();
      await releaseDrain.promise;
    };
    await withTtyState({ stdin: true, stderr: true }, async () => {
      await withMockedReadline(question.createInterface, async () => {
        const turn = fixture.track(
          runPromptTurn({
            client: fixture.client,
            sessionId: "timeout-session",
            prompt: "hello",
            timeoutMs: 5,
            conversation: createSessionConversation(),
            promptMessageId: "synthetic-prompt",
            onPromptStarted: () => question.entered.promise,
          }),
        );
        const promptRequest = await fixture.message(0);
        await fixture.send({
          jsonrpc: "2.0",
          id: "timeout-permission",
          method: "session/request_permission",
          params: makePermissionRequest("timeout-session", "edit"),
        });
        try {
          await drainEntered.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          const closedBeforeLateAnswer = question.isClosed();
          question.answer.resolve("y");
          const response = await fixture.response("timeout-permission");
          assert.equal(closedBeforeLateAnswer, true);
          assert("result" in response);
          assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
        } finally {
          question.answer.resolve("n");
          releaseDrain.resolve();
          await assert.rejects(turn, /Timed out/u);
          await fixture.reply(promptRequest, { stopReason: "cancelled" });
        }
      });
    });
  },
);

function makeClient(
  overrides: Partial<ConstructorParameters<typeof AcpClient>[0]> = {},
): AcpClient {
  return new AcpClient({
    agentCommand: "node ./test/mock-agent.js",
    cwd: process.cwd(),
    permissionMode: "approve-reads",
    ...overrides,
  });
}

function asInternals(client: AcpClient): ClientInternals {
  return client as unknown as ClientInternals;
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createClientFixture(
  t: TestContext,
  options: {
    client?: Partial<ConstructorParameters<typeof AcpClient>[0]>;
    write?: (message: AnyMessage) => Promise<void> | void;
    release?: () => void;
  } = {},
) {
  const client = makeClient(options.client);
  const incoming = new TransformStream<AnyMessage>();
  const messages: AnyMessage[] = [];
  const written: Array<Deferred<AnyMessage>> = [];
  const pending: Array<Promise<unknown>> = [];
  const message = (index: number) => (written[index] ??= createDeferred<AnyMessage>()).promise;
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.push(operation);
    void operation.catch(() => {});
    return operation;
  }
  const connection = connectClientToStream(client, {
    readable: incoming.readable,
    writable: new WritableStream<AnyMessage>({
      async write(value) {
        const index = messages.push(value) - 1;
        void message(index);
        written[index].resolve(value);
        await options.write?.(value);
      },
    }),
  });
  t.after(async () => {
    options.release?.();
    try {
      await incoming.writable.close();
    } finally {
      await client.close();
      await Promise.allSettled(pending);
    }
  });
  return {
    client,
    connection,
    messages,
    message,
    async response(id: string) {
      for (let index = 0; ; index += 1) {
        const value = await message(index);
        if ("id" in value && value.id === id && !("method" in value)) {
          return value;
        }
      }
    },
    track,
    send(value: AnyMessage) {
      return writeAgentMessage(incoming.writable, value);
    },
    prompt(sessionId: string, text: string) {
      return track(client.prompt(sessionId, text));
    },
    permission(sessionId: string) {
      const handler = asInternals(client).handlePermissionRequest;
      assert(handler);
      return track(handler.call(client, makePermissionRequest(sessionId, "edit")));
    },
    reply(request: AnyMessage, result?: Record<string, unknown>) {
      return writeAgentMessage(incoming.writable, responseFor(request, result));
    },
  };
}

function connectClientToStream(
  client: AcpClient,
  base: {
    readable: ReadableStream<AnyMessage>;
    writable: WritableStream<AnyMessage>;
  },
): ClientConnection {
  const internals = asInternals(client);
  const tapped = internals.createTappedStream?.(base);
  assert(tapped);
  const connection = internals.createConnection?.(
    tapped,
    { devinAcp: false },
    {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    },
  );
  assert(connection);
  internals.connection = connection;
  return connection;
}

function responseFor(
  request: AnyMessage,
  result: Record<string, unknown> = { stopReason: "end_turn" },
): AnyMessage {
  assert("id" in request);
  return {
    jsonrpc: "2.0",
    id: request.id,
    result,
  };
}

async function writeAgentMessage(
  writable: WritableStream<AnyMessage>,
  message: AnyMessage,
): Promise<void> {
  const writer = writable.getWriter();
  try {
    await writer.write(message);
  } finally {
    writer.releaseLock();
  }
}

function makePermissionRequest(
  sessionId: string,
  kind: RequestPermissionRequest["toolCall"]["kind"],
): RequestPermissionRequest {
  return {
    sessionId,
    toolCall: {
      toolCallId: "call-1",
      title: "edit file",
      kind,
    },
    options: [
      {
        optionId: "allow",
        name: "Allow",
        kind: "allow_once",
      },
      {
        optionId: "reject",
        name: "Reject",
        kind: "reject_once",
      },
    ],
  };
}

// Claude session metadata reads ACPX_CLAUDE_INCLUDE_USER_SETTINGS when each request is built.
function pinClaudeUserSettingsOptOut(t: TestContext): void {
  const previous = process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
  delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
    } else {
      process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = previous;
    }
  });
}

async function withEnv(
  entries: Record<string, string | undefined>,
  run: () => Promise<void> | void,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, process.env[key]);
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    await run();
  } finally {
    for (const [key, value] of previous) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function withTty(
  stdinIsTty: boolean,
  stderrIsTty: boolean,
  run: () => Promise<void>,
): Promise<void> {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stderrDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");

  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    value: stdinIsTty,
  });
  Object.defineProperty(process.stderr, "isTTY", {
    configurable: true,
    value: stderrIsTty,
  });

  try {
    await run();
  } finally {
    restoreDescriptor(process.stdin, "isTTY", stdinDescriptor);
    restoreDescriptor(process.stderr, "isTTY", stderrDescriptor);
  }
}

function restoreDescriptor(
  target: object,
  key: "isTTY",
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<string, unknown>)[key];
  }
}

test("host permission decisions release their abort listeners after settlement", async () => {
  let signal: AbortSignal | undefined;
  const client = makeClient({
    onPermissionRequest: async (_request, context) => {
      signal = context.signal;
      return { outcome: "allow_once" };
    },
  });
  for (let index = 0; index < 3; index++) {
    await asInternals(client).handlePermissionRequest?.(
      makePermissionRequest("idle-permissions", "edit"),
    );
  }
  assert.ok(signal);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

const consoleOverlapScenarios = [
  {
    name: "start-order completion",
    completionOrder: [0, 1],
    rejectFirst: false,
    replaceLogger: false,
    secondSuppressed: true,
  },
  {
    name: "reverse-order completion",
    completionOrder: [1, 0],
    rejectFirst: false,
    replaceLogger: false,
    secondSuppressed: true,
  },
  {
    name: "a rejected first prompt",
    completionOrder: [0, 1],
    rejectFirst: true,
    replaceLogger: false,
    secondSuppressed: true,
  },
  {
    name: "host logger replacement beside an unsuppressed client",
    completionOrder: [0, 1],
    rejectFirst: false,
    replaceLogger: true,
    secondSuppressed: false,
  },
] as const;

for (const scenario of consoleOverlapScenarios) {
  test(
    `overlapping ACP prompts preserve host console ownership with ${scenario.name}`,
    { timeout: 5_000 },
    async (t) => {
      const originalLogger = console.error;
      const logged: Array<{ logger: string; args: unknown[] }> = [];
      const expectedLogs: Array<{ logger: string; args: unknown[] }> = [];
      const identities: Array<{
        phase: string;
        actual: typeof console.error;
        expected: typeof console.error;
      }> = [];
      const hostLogger = (...args: unknown[]) => {
        logged.push({ logger: "host", args });
      };
      const replacementLogger = (...args: unknown[]) => {
        logged.push({ logger: "replacement", args });
      };
      let expectedLogger = hostLogger;
      let loggerLabel = "host";
      const payload = { source: "embedding host" };
      const probeHostLogger = (phase: string) => {
        identities.push({ phase, actual: console.error, expected: expectedLogger });
        // This is a host diagnostic, even when its text resembles an old SDK message.
        const args = ["Error handling request", phase, payload];
        expectedLogs.push({ logger: loggerLabel, args });
        console.error(...args);
      };
      const fixtures = [
        createClientFixture(t, { client: { suppressSdkConsoleErrors: true } }),
        createClientFixture(t, {
          client: { suppressSdkConsoleErrors: scenario.secondSuppressed },
        }),
      ];
      const pending: Array<Promise<unknown>> = [];
      console.error = hostLogger;
      try {
        const outcomes = fixtures.map((fixture, index) => {
          const prompt = fixture.prompt(`console-session-${index}`, "synthetic overlap");
          pending.push(prompt);
          return prompt.then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        });
        const requests = await Promise.all(fixtures.map((fixture) => fixture.message(0)));
        probeHostLogger("both prompts active");
        if (scenario.replaceLogger) {
          console.error = replacementLogger;
          expectedLogger = replacementLogger;
          loggerLabel = "replacement";
          probeHostLogger("host replaced its logger");
        }
        for (const [position, index] of scenario.completionOrder.entries()) {
          const fixture = fixtures[index];
          const request = requests[index];
          assert(fixture && request && "id" in request);
          if (scenario.rejectFirst && index === 0) {
            await fixture.send({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32000, message: "synthetic prompt failure" },
            });
          } else {
            await fixture.reply(request);
          }
          await outcomes[index];
          probeHostLogger(position === 0 ? "one prompt remains" : "both prompts settled");
        }
        const results = await Promise.all(outcomes);
        for (const [index, result] of results.entries()) {
          if (scenario.rejectFirst && index === 0) {
            assert.equal(result.ok, false);
            if (!result.ok) {
              assert(result.error instanceof Error);
              assert.match(result.error.message, /synthetic prompt failure/u);
              assert.equal((result.error as Error & { code?: number }).code, -32000);
            }
          } else {
            assert.equal(result.ok, true);
            if (result.ok) {
              assert.equal(result.value.stopReason, "end_turn");
            }
          }
        }
        for (const identity of identities) {
          assert.equal(identity.actual, identity.expected, identity.phase);
        }
        assert.deepEqual(logged, expectedLogs);
        assert.equal(console.error, expectedLogger);
      } finally {
        // Settle prompt finalizers before restoring the test's host logger, even
        // when an assertion fails on the old overlapping-wrapper implementation.
        try {
          await Promise.allSettled(fixtures.map((fixture) => fixture.client.close()));
          await Promise.allSettled(pending);
        } finally {
          console.error = originalLogger;
        }
      }
    },
  );
}
