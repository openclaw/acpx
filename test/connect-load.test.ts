import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk/unstable";
import { normalizeOutputError } from "../src/acp/error-normalization.js";
import type { SessionModelState } from "../src/acp/model-support.js";
import {
  connectAndLoadSession,
  type ConnectedSessionController,
} from "../src/runtime/engine/reconnect.js";
import { applyConfigOptionSelection, applyModelSelection } from "../src/session/config-options.js";
import {
  makeSessionRecord as makeSessionRecordFixture,
  withTempHome as withTempHomeFixture,
} from "./runtime-test-helpers.js";

type FakeClient = {
  hasReusableSession: (sessionId: string) => boolean;
  start: () => Promise<void>;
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
  supportsLoadSession: () => boolean;
  supportsResumeSession?: () => boolean;
  resumeSession?: (
    sessionId: string,
    cwd: string,
  ) => Promise<{
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
    configOptionsPresent?: boolean;
    legacyModelMetadataPresent?: boolean;
    currentModeId?: string;
  }>;
  loadSessionWithOptions: (
    sessionId: string,
    cwd: string,
    options: { suppressReplayUpdates: boolean },
  ) => Promise<{
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
    configOptionsPresent?: boolean;
    legacyModelMetadataPresent?: boolean;
    currentModeId?: string;
  }>;
  createSession: (cwd: string) => Promise<{
    sessionId: string;
    agentSessionId?: string;
    configOptions?: SetSessionConfigOptionResponse["configOptions"];
    models?: SessionModelState;
    configOptionsPresent?: boolean;
    legacyModelMetadataPresent?: boolean;
  }>;
  setSessionMode: (sessionId: string, modeId: string) => Promise<void>;
  setSessionModel: (
    sessionId: string,
    modelId: string,
    models?: SessionModelState,
  ) => Promise<void | SetSessionConfigOptionResponse>;
  setSessionConfigOption?: (
    sessionId: string,
    configId: string,
    value: string,
  ) => Promise<SetSessionConfigOptionResponse>;
};

const ACTIVE_CONTROLLER: ConnectedSessionController & {
  setSessionModel: (modelId: string) => Promise<void>;
} = {
  hasActivePrompt: () => false,
  requestCancelActivePrompt: async () => false,
  setSessionMode: async () => {},
  setSessionModel: async () => {},
  setSessionConfigOption: async () => ({
    configOptions: [],
  }),
};

function buildModelsState(currentModelId: string): SessionModelState {
  return {
    configId: "model",
    currentModelId,
    availableModels: [
      { modelId: "default-model", name: "default-model" },
      { modelId: "gpt-5.4", name: "gpt-5.4" },
    ],
  };
}

test("connectAndLoadSession prefers session/resume for resume-capable sessions", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "resume-record",
      acpSessionId: "resume-session",
      agentSessionId: "runtime-session",
      agentCommand: "agent",
      cwd,
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => false,
      supportsResumeSession: () => true,
      resumeSession: async (sessionId, resumeCwd) => {
        assert.equal(sessionId, "resume-session");
        assert.equal(resumeCwd, cwd);
        return {};
      },
      loadSessionWithOptions: async () => {
        throw new Error("loadSessionWithOptions should not be called");
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.deepEqual(result, {
      reusingLoadedSession: false,
      sessionId: "resume-session",
      agentSessionId: "runtime-session",
      resumed: true,
      loadError: undefined,
    });
    assert.equal(record.agentSessionId, "runtime-session");
  });
});

test("connectAndLoadSession resumes an existing load-capable session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "resume-record",
      acpSessionId: "resume-session",
      agentCommand: "agent",
      cwd,
      closed: true,
      closedAt: "2026-01-01T00:05:00.000Z",
    });

    let clientAvailableCalls = 0;
    let connectedRecordCalls = 0;
    let resolvedSessionId: string | undefined;
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        pid: 777,
        startedAt: "2026-01-01T00:00:00.000Z",
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async (sessionId, loadCwd, options) => {
        assert.equal(sessionId, "resume-session");
        assert.equal(loadCwd, cwd);
        assert.deepEqual(options, { suppressReplayUpdates: true });
        return { agentSessionId: "runtime-session" };
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
      onClientAvailable: (controller) => {
        clientAvailableCalls += 1;
        assert.equal(controller, ACTIVE_CONTROLLER);
      },
      onConnectedRecord: (connectedRecord) => {
        connectedRecordCalls += 1;
        assert.equal(connectedRecord.closed, false);
        assert.equal(connectedRecord.closedAt, undefined);
      },
      onSessionIdResolved: (sessionId) => {
        resolvedSessionId = sessionId;
      },
    });

    assert.deepEqual(result, {
      reusingLoadedSession: false,
      sessionId: "resume-session",
      agentSessionId: "runtime-session",
      resumed: true,
      loadError: undefined,
    });
    assert.equal(clientAvailableCalls, 1);
    assert.equal(connectedRecordCalls, 1);
    assert.equal(resolvedSessionId, "resume-session");
    assert.equal(record.pid, 777);
    assert.equal(record.agentStartedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(record.agentSessionId, "runtime-session");
  });
});

test("connectAndLoadSession retains legacy model state when load omits model metadata", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "legacy-model-record",
      acpSessionId: "legacy-model-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        current_model_id: "legacy-model",
        available_models: ["legacy-model"],
        model_control: "legacy_set_model",
        config_options: [],
      },
    });
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => ({
        configOptions: [
          {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            type: "select",
            currentValue: "medium",
            options: [{ value: "medium", name: "Medium" }],
          },
        ],
        configOptionsPresent: true,
        legacyModelMetadataPresent: false,
      }),
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(record.acpx?.current_model_id, "legacy-model");
    assert.deepEqual(record.acpx?.available_models, ["legacy-model"]);
    assert.equal(record.acpx?.model_control, "legacy_set_model");
  });
});

test("connectAndLoadSession lets explicit legacy metadata replace stale model config", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "legacy-replacement-record",
      acpSessionId: "legacy-replacement-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        current_model_id: "config-model",
        available_models: ["config-model"],
        model_control: "config_option",
        config_options: [
          {
            id: "llm",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "config-model",
            options: [{ value: "config-model", name: "Config Model" }],
          },
          {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            type: "select",
            currentValue: "medium",
            options: [{ value: "medium", name: "Medium" }],
          },
        ],
      },
    });
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => ({
        models: {
          currentModelId: "legacy-model",
          availableModels: [{ modelId: "legacy-model", name: "Legacy Model" }],
        },
        configOptionsPresent: false,
        legacyModelMetadataPresent: true,
      }),
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(record.acpx?.current_model_id, "legacy-model");
    assert.equal(record.acpx?.model_control, "legacy_set_model");
    assert.deepEqual(
      record.acpx?.config_options?.map((option) => option.id),
      ["reasoning_effort"],
    );
  });
});

test("connectAndLoadSession falls back to createSession when load returns resource-not-found", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "fallback-record",
      acpSessionId: "old-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        current_model_id: "old-model",
        available_models: ["old-model"],
        model_control: "config_option",
        config_options: [
          {
            id: "old-model-selector",
            name: "Old Model",
            category: "model",
            type: "select",
            currentValue: "old-model",
            options: [{ value: "old-model", name: "Old Model" }],
          },
        ],
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async (createCwd) => {
        assert.equal(createCwd, cwd);
        return {
          sessionId: "new-session",
          agentSessionId: "new-runtime",
          configOptionsPresent: false,
          legacyModelMetadataPresent: false,
        };
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.resumed, false);
    assert.equal(result.sessionId, "new-session");
    assert.equal(result.agentSessionId, "new-runtime");
    assert.match(result.loadError ?? "", /session not found/);
    assert.equal(record.acpSessionId, "new-session");
    assert.equal(record.agentSessionId, "new-runtime");
    assert.equal(record.acpx?.config_options, undefined);
    assert.equal(record.acpx?.current_model_id, undefined);
    assert.equal(record.acpx?.model_control, undefined);
  });
});

test("connectAndLoadSession preserves the saved session when load is denied", async () => {
  await withTempHome(async (homeDir) => {
    const record = makeSessionRecord({
      acpxRecordId: "denied-record",
      acpSessionId: "saved-session",
      agentCommand: "agent",
      cwd: homeDir,
    });
    const denied = Object.assign(new Error("Permission denied"), { code: -32001 });
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw denied;
      },
      createSession: async () => {
        assert.fail("permission denial cannot create a replacement session");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      connectAndLoadSession({
        client: client as never,
        record,
        timeoutMs: 1_000,
        activeController: ACTIVE_CONTROLLER,
      }),
      (error) => error === denied,
    );
    assert.equal(record.acpSessionId, "saved-session");
  });
});

test("connectAndLoadSession fails instead of creating a fresh session when resume policy requires the same session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "strict-resume-record",
      acpSessionId: "strict-resume-session",
      agentCommand: "agent",
      cwd,
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          resumePolicy: "same-session-only",
          timeoutMs: 1_000,
          activeController: ACTIVE_CONTROLLER,
        }),
      /Persistent ACP session strict-resume-session could not be resumed: .*session not found/i,
    );

    assert.equal(record.acpSessionId, "strict-resume-session");
  });
});

test("connectAndLoadSession requires the same provider session for imported records", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "imported-record",
      acpSessionId: "imported-provider-session",
      agentCommand: "agent",
      cwd,
      importedFrom: {
        recordId: "source-record",
        cwdOriginal: "/source/workspace",
        exportedBy: "source-user",
        exportedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          timeoutMs: 1_000,
          activeController: ACTIVE_CONTROLLER,
        }),
      /Persistent ACP session imported-provider-session could not be resumed: .*session not found/i,
    );

    assert.equal(record.acpSessionId, "imported-provider-session");
  });
});

for (const history of ["prompt", "resume", "unknown-origin", "resumed-origin"] as const) {
  test(`connectAndLoadSession refuses a same-session prompt turn with prior ${history} history`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });

      const record = makeSessionRecord({
        acpxRecordId: "earlier-prompt-record",
        acpSessionId: "earlier-prompt-session",
        agentCommand: "agent",
        cwd,
        acpx:
          history === "unknown-origin"
            ? {}
            : { session_origin: history === "resumed-origin" ? "resume" : "new" },
        messages: [
          ...(history === "resume"
            ? (["Resume"] as const)
            : history === "prompt"
              ? [{ User: { id: "earlier-prompt", content: [{ Text: "earlier prompt" }] } }]
              : []),
          { User: { id: "current-prompt", content: [{ Text: "current prompt" }] } },
        ],
      });

      const client: FakeClient = {
        hasReusableSession: () => false,
        start: async () => {},
        getAgentLifecycleSnapshot: () => ({ running: true }),
        supportsLoadSession: () => true,
        supportsResumeSession: () => false,
        loadSessionWithOptions: async () => {
          throw {
            error: {
              code: -32603,
              message: "backend temporarily unavailable",
            },
          };
        },
        createSession: async () => {
          throw new Error("createSession should not be called");
        },
        setSessionMode: async () => {},
        setSessionModel: async () => {},
      };

      await assert.rejects(
        async () =>
          await connectAndLoadSession({
            client: client as never,
            record,
            resumePolicy: "same-session-only",
            promptRecorded: true,
            timeoutMs: 1_000,
            activeController: ACTIVE_CONTROLLER,
          }),
        /Persistent ACP session earlier-prompt-session could not be resumed: .*backend temporarily unavailable/i,
      );

      assert.equal(record.acpSessionId, "earlier-prompt-session");
    });
  });
}

test("connectAndLoadSession refuses a fresh session for an imported record without history", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "imported-no-history-record",
      acpx: { session_origin: "new" },
      acpSessionId: "imported-no-history-session",
      agentCommand: "agent",
      cwd,
      messages: [],
      importedFrom: {
        recordId: "source-record",
        cwdOriginal: "/source/workspace",
        exportedBy: "source-user",
        exportedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32603,
            message: "internal error",
          },
        };
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          timeoutMs: 1_000,
          activeController: ACTIVE_CONTROLLER,
        }),
      /Persistent ACP session imported-no-history-session could not be resumed: .*internal error/i,
    );

    assert.equal(record.acpSessionId, "imported-no-history-session");
  });
});

test("connectAndLoadSession recovers a control connection on a truly new session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "control-new-record",
      acpx: { session_origin: "new" },
      acpSessionId: "control-new-session",
      agentSessionId: "stale-control-runtime",
      agentCommand: "agent",
      cwd,
      messages: [],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32603,
            message: "internal error",
          },
        };
      },
      createSession: async () => ({
        sessionId: "control-created-session",
        agentSessionId: "control-created-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      resumePolicy: "same-session-only",
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "control-created-session");
    assert.equal(result.resumed, false);
    assert.equal(record.acpSessionId, "control-created-session");
    assert.equal(record.agentSessionId, "control-created-runtime");
  });
});

for (const { history, code } of [
  ...["prompt", "resume", "unknown-origin", "resumed-origin"].map((history) => ({
    history,
    code: -32603,
  })),
  ...["agent", "imported", "explicit-resume"].map((history) => ({ history, code: -32002 })),
  ...[undefined, -32601, -32602, -32000].map((code) => ({
    history: "unrecognized-error",
    code,
  })),
]) {
  const unrecognizedError = history === "unrecognized-error";
  const name = unrecognizedError
    ? `connectAndLoadSession refuses unprompted recovery for an unrecognized missing-session error (${code})`
    : `connectAndLoadSession refuses a same-session control with prior ${history} history (${code})`;
  test(name, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });

      const record = makeSessionRecord({
        acpxRecordId: "control-prior-prompt-record",
        acpSessionId: "control-prior-prompt-session",
        agentCommand: "agent",
        cwd,
        acpx:
          history === "unknown-origin"
            ? {}
            : { session_origin: history === "resumed-origin" ? "resume" : "new" },
        messages:
          history === "resume"
            ? ["Resume"]
            : history === "prompt"
              ? [{ User: { id: "prior-prompt", content: [{ Text: "prior prompt" }] } }]
              : history === "agent"
                ? [{ Agent: { content: [{ Text: "prior output" }], tool_results: {} } }]
                : [],
        ...(history === "imported"
          ? {
              importedFrom: {
                recordId: "source-record",
                cwdOriginal: "/source/workspace",
                exportedBy: "source-user",
                exportedAt: "2026-01-01T00:00:00.000Z",
              },
            }
          : {}),
      });

      const client: FakeClient = {
        hasReusableSession: () => false,
        start: async () => {},
        getAgentLifecycleSnapshot: () => ({ running: true }),
        supportsLoadSession: () => true,
        supportsResumeSession: () => false,
        loadSessionWithOptions: async () => {
          throw unrecognizedError
            ? { code, message: "Resource not found" }
            : { error: { code, message: "backend temporarily unavailable" } };
        },
        createSession: async () => {
          throw new Error("createSession should not be called");
        },
        setSessionMode: async () => {},
        setSessionModel: async () => {},
      };

      await assert.rejects(
        async () =>
          await connectAndLoadSession({
            client: client as never,
            record,
            resumePolicy: "same-session-only",
            strictResume: history === "explicit-resume",
            timeoutMs: 1_000,
            activeController: ACTIVE_CONTROLLER,
          }),
        unrecognizedError
          ? /Persistent ACP session control-prior-prompt-session could not be resumed/
          : /Persistent ACP session control-prior-prompt-session could not be resumed: .*backend temporarily unavailable/i,
      );

      assert.equal(record.acpSessionId, "control-prior-prompt-session");
    });
  });
}

test("connectAndLoadSession recovers a same-session prompt turn that recorded only its own prompt", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "prompt-recorded-record",
      acpx: { session_origin: "new" },
      acpSessionId: "prompt-recorded-session",
      agentCommand: "agent",
      cwd,
      messages: [{ User: { id: "current-prompt", content: [{ Text: "current prompt" }] } }],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32603,
            message: "internal error",
          },
        };
      },
      createSession: async () => ({
        sessionId: "prompt-recorded-created-session",
        agentSessionId: "prompt-recorded-created-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      resumePolicy: "same-session-only",
      promptRecorded: true,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "prompt-recorded-created-session");
    assert.equal(result.resumed, false);
    assert.equal(record.acpSessionId, "prompt-recorded-created-session");
    assert.equal(record.agentSessionId, "prompt-recorded-created-runtime");
  });
});

test("connectAndLoadSession falls back to createSession for empty sessions on adapter internal errors", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "empty-record",
      acpSessionId: "empty-session",
      agentCommand: "agent",
      cwd,
      messages: [],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32603,
            message: "internal error",
          },
        };
      },
      createSession: async () => ({
        sessionId: "created-for-empty",
        agentSessionId: "created-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "created-for-empty");
    assert.equal(result.resumed, false);
    assert.equal(record.acpSessionId, "created-for-empty");
    assert.equal(record.agentSessionId, "created-runtime");
  });
});

test("connectAndLoadSession fails clearly when same-session resume is required but session reuse is unsupported", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "unsupported-load-record",
      acpSessionId: "unsupported-load-session",
      agentCommand: "agent",
      cwd,
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => false,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw new Error("loadSession should not be called");
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          resumePolicy: "same-session-only",
          timeoutMs: 1_000,
          activeController: ACTIVE_CONTROLLER,
        }),
      /Persistent ACP session unsupported-load-session could not be resumed: agent does not support session\/resume or session\/load/i,
    );
  });
});

test("connectAndLoadSession falls back to session/new on -32602 Invalid params", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "invalid-params-record",
      acpSessionId: "invalid-params-session",
      agentCommand: "agent",
      cwd,
      messages: [
        {
          Agent: {
            content: [{ Text: "has history" }],
            tool_results: {},
          },
        },
      ],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32602,
            message: "Invalid params",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fallback-from-32602",
        agentSessionId: "fallback-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "fallback-from-32602");
    assert.equal(result.resumed, false);
    assert.equal(record.acpSessionId, "fallback-from-32602");
  });
});

test("connectAndLoadSession falls back to session/new on -32601 Method not found", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "method-not-found-record",
      acpSessionId: "method-not-found-session",
      agentCommand: "agent",
      cwd,
      messages: [
        {
          Agent: {
            content: [{ Text: "has history" }],
            tool_results: {},
          },
        },
      ],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32601,
            message: "Method not found",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fallback-from-32601",
        agentSessionId: "fallback-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "fallback-from-32601");
    assert.equal(result.resumed, false);
    assert.equal(record.acpSessionId, "fallback-from-32601");
  });
});

test("connectAndLoadSession rethrows load failures that should not create a new session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "agent-history-record",
      acpSessionId: "agent-history-session",
      agentCommand: "agent",
      cwd,
      messages: [
        {
          Agent: {
            content: [{ Text: "already responded" }],
            tool_results: {},
          },
        },
      ],
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32603,
            message: "still broken",
          },
        };
      },
      createSession: async () => ({
        sessionId: "unexpected",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
        }),
      (error: unknown) => {
        assert.deepEqual(error, {
          error: {
            code: -32603,
            message: "still broken",
          },
        });
        return true;
      },
    );
  });
});

test("connectAndLoadSession fails when desired mode replay cannot be restored on a fresh session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "mode-replay-record",
      acpSessionId: "stale-session",
      agentSessionId: "stale-runtime",
      agentCommand: "agent",
      cwd,
      acpx: {
        desired_mode_id: "plan",
        current_model_id: "old-model",
        available_models: ["old-model"],
        model_control: "legacy_set_model",
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fresh-session",
        agentSessionId: "fresh-runtime",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "fresh-model",
            options: [{ value: "fresh-model", name: "Fresh Model" }],
          },
        ],
        configOptionsPresent: true,
        legacyModelMetadataPresent: false,
        models: {
          configId: "model",
          currentModelId: "fresh-model",
          availableModels: [{ modelId: "fresh-model", name: "Fresh Model" }],
        },
      }),
      setSessionMode: async (sessionId, modeId) => {
        assert.equal(sessionId, "fresh-session");
        assert.equal(modeId, "plan");
        throw new Error("mode restore rejected");
      },
      setSessionModel: async () => {},
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
        }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.name, "SessionModeReplayError");
        assert.equal((error as Error & { retryable?: boolean }).retryable, true);
        assert.match(error.message, /Failed to replay saved session mode plan/);
        return true;
      },
    );
    assert.equal(record.acpSessionId, "stale-session");
    assert.equal(record.agentSessionId, "stale-runtime");
    assert.equal(record.acpx?.current_model_id, "old-model");
    assert.deepEqual(record.acpx?.available_models, ["old-model"]);
    assert.equal(record.acpx?.model_control, "legacy_set_model");
  });
});

test("a generic mode config replacement still replays the saved legacy mode", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "generic-mode-replacement",
    acpSessionId: "previous-session",
    agentSessionId: "previous-native",
    agentCommand: "unused-agent",
    cwd: process.cwd(),
    acpx: { desired_mode_id: "plan" },
  });
  const calls: string[] = [];
  const client: FakeClient = {
    hasReusableSession: () => false,
    start: async () => {},
    getAgentLifecycleSnapshot: () => ({ running: false }),
    supportsLoadSession: () => false,
    supportsResumeSession: () => false,
    loadSessionWithOptions: async () => assert.fail("load is not advertised"),
    createSession: async () => ({ sessionId: "fresh-session", agentSessionId: "fresh-native" }),
    setSessionMode: async (sessionId, modeId) => {
      calls.push(`${sessionId}:${modeId}`);
      throw new Error("retired legacy mode");
    },
    setSessionModel: async () => assert.fail("model must not dispatch after replay rejection"),
    setSessionConfigOption: async () =>
      assert.fail("generic control must not dispatch after replay rejection"),
  };
  await assert.rejects(
    connectAndLoadSession({
      client: client as never,
      record,
      replacingConfigOption: { key: "mode" },
      activeController: ACTIVE_CONTROLLER,
    }),
    { name: "SessionModeReplayError" },
  );
  assert.deepEqual(calls, ["fresh-session:plan"]);
  assert.equal(record.acpSessionId, "previous-session");
  assert.equal(record.agentSessionId, "previous-native");
  assert.equal(record.acpx?.desired_mode_id, "plan");
});

test("connectAndLoadSession replays desired model on a fresh session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "model-replay-record",
      acpSessionId: "stale-session",
      agentSessionId: "stale-runtime",
      agentCommand: "agent",
      cwd,
      acpx: {
        session_options: {
          model: "gpt-5.4",
        },
      },
    });

    let setModelCalls = 0;
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fresh-session",
        models: buildModelsState("default-model"),
      }),
      setSessionMode: async () => {},
      setSessionModel: async (sessionId, modelId) => {
        setModelCalls += 1;
        assert.equal(sessionId, "fresh-session");
        assert.equal(modelId, "gpt-5.4");
        return {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gpt-5.4",
              options: [{ value: "gpt-5.4", name: "gpt-5.4" }],
            },
          ],
        };
      },
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(result.sessionId, "fresh-session");
    assert.equal(result.resumed, false);
    assert.equal(setModelCalls, 1);
    assert.equal(record.acpSessionId, "fresh-session");
    assert.equal(record.agentSessionId, undefined);
    assert.equal(result.agentSessionId, undefined);
    assert.equal(record.acpx?.current_model_id, "gpt-5.4");
    assert.deepEqual(record.acpx?.available_models, ["gpt-5.4"]);
  });
});

test("connectAndLoadSession fails clearly when saved model cannot be replayed generically", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "model-replay-unsupported-record",
      acpSessionId: "stale-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        session_options: {
          model: "gpt-5.4",
        },
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => false,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw new Error("loadSessionWithOptions should not be called");
      },
      createSession: async () => ({
        sessionId: "fresh-session",
        agentSessionId: "fresh-runtime",
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {
        throw new Error("setSessionModel should not be called");
      },
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
        }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.name, "SessionModelReplayError");
        assert.match(error.message, /did not advertise model support/);
        return true;
      },
    );

    assert.equal(record.acpSessionId, "stale-session");
  });
});

test("connectAndLoadSession restores the original session when desired model replay fails", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "model-replay-failure-record",
      acpSessionId: "stale-session",
      agentSessionId: "stale-runtime",
      agentCommand: "agent",
      cwd,
      acpx: {
        session_options: {
          model: "gpt-5.4",
        },
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fresh-session",
        agentSessionId: "fresh-runtime",
        models: buildModelsState("default-model"),
      }),
      setSessionMode: async () => {},
      setSessionModel: async (sessionId, modelId) => {
        assert.equal(sessionId, "fresh-session");
        assert.equal(modelId, "gpt-5.4");
        throw new Error("model restore rejected");
      },
    };

    await assert.rejects(
      async () =>
        await connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
        }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.name, "SessionModelReplayError");
        assert.equal((error as Error & { retryable?: boolean }).retryable, true);
        assert.match(error.message, /Failed to replay saved session model gpt-5\.4/);
        return true;
      },
    );

    assert.equal(record.acpSessionId, "stale-session");
    assert.equal(record.agentSessionId, "stale-runtime");
    assert.equal(record.acpx?.current_model_id, undefined);
  });
});

for (const [connection, modelMetadata, replacingConfig, savedEffort, siblingChange] of [
  ["fresh", "different"],
  ["load", "different"],
  ["resume", "different"],
  ["load", "same"],
  ["resume", "same"],
  ["load", "omitted"],
  ["resume", "omitted"],
  ["load", "removes-option"],
  ["resume", "removes-option"],
  ["load", "different", "thinking"],
  ["resume", "different", "thinking"],
  ["load", "different", undefined, "ultra"],
  ["resume", "same", undefined, "ultra"],
  ["load", "different", undefined, "low"],
  ["fresh", "different", undefined, undefined, "removed"],
  ["load", "omitted", undefined, undefined, "removed"],
  ["resume", "omitted", undefined, undefined, "adjusted"],
  ["resume", "same", undefined, undefined, "adjusted"],
] as const) {
  test(`connectAndLoadSession replays saved selections after ${connection} with ${modelMetadata} model metadata${replacingConfig ? " while replacing effort" : ""}${savedEffort ? ` with ${savedEffort === "ultra" ? "stale" : "unlisted current"} saved effort` : ""}${siblingChange ? ` with later ${siblingChange} control` : ""}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });

      const record = makeSessionRecord({
        acpxRecordId: "config-replay-record",
        acpSessionId: "stale-session",
        agentCommand: "agent",
        cwd,
        acpx: {
          desired_mode_id: "plan",
          session_options: { model: "gpt-5.4" },
          desired_config_options: {
            reasoning_effort: savedEffort ?? "high",
            approval: "manual",
          },
        },
      });

      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
      const expectedSessionId = connection === "fresh" ? "fresh-session" : "stale-session";
      const shouldSetModel = modelMetadata !== "omitted";
      const removesApproval = modelMetadata === "removes-option";
      const configOptions = (
        effort: string,
        approval: string,
        modelId = "gpt-5.4",
      ): SetSessionConfigOptionResponse["configOptions"] => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: modelId,
          options: buildModelsState(modelId).availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })),
        },
        {
          id: "reasoning_effort",
          name: "Effort",
          type: "select",
          currentValue: effort,
          options: [
            {
              group: "supported",
              name: "Supported",
              options: (savedEffort === "low" ? ["high"] : ["low", "medium", "high"]).map(
                (value) => ({ value, name: value }),
              ),
            },
          ],
        },
        {
          id: "approval",
          name: "Approval",
          type: "select",
          currentValue: approval,
          options: ["ask", "manual"].map((value) => ({ value, name: value })),
        },
      ];
      const restoredOptions =
        modelMetadata === "omitted"
          ? {}
          : {
              configOptions: configOptions(
                "low",
                "ask",
                modelMetadata === "same" ? "gpt-5.4" : "default-model",
              ),
              models: buildModelsState(modelMetadata === "same" ? "gpt-5.4" : "default-model"),
            };
      const acceptedOptions = (effort: string, approval: string) =>
        configOptions(effort, approval).filter(
          (option) => !removesApproval || option.id !== "approval",
        );
      const client: FakeClient = {
        hasReusableSession: () => false,
        start: async () => {},
        getAgentLifecycleSnapshot: () => ({
          running: true,
        }),
        supportsLoadSession: () => true,
        supportsResumeSession: () => connection === "resume",
        resumeSession: async () => ({
          agentSessionId: "restored-runtime",
          ...restoredOptions,
        }),
        loadSessionWithOptions: async () => {
          if (connection === "load") {
            return {
              agentSessionId: "restored-runtime",
              ...restoredOptions,
            };
          }
          throw {
            error: {
              code: -32002,
              message: "session not found",
            },
          };
        },
        createSession: async () => ({
          sessionId: "fresh-session",
          agentSessionId: "fresh-runtime",
          configOptions: configOptions("low", "ask", "default-model"),
          configOptionsPresent: true,
          models: buildModelsState("default-model"),
          legacyModelMetadataPresent: false,
        }),
        setSessionMode: async (sessionId, value) => {
          assert.equal(connection, "fresh", "legacy mode must remain fresh-only");
          configCalls.push({ sessionId, configId: "mode", value });
        },
        setSessionModel: async (sessionId, value) => {
          configCalls.push({ sessionId, configId: "model", value });
          return { configOptions: acceptedOptions("low", "ask") };
        },
        setSessionConfigOption: async (sessionId, configId, value) => {
          configCalls.push({ sessionId, configId, value });
          if (configId === "approval") {
            assert.equal(
              siblingChange,
              undefined,
              "the previous acknowledgement retired manual approval",
            );
          }
          assert.notEqual(
            value,
            "ultra",
            "a model acknowledgement must retire the old unsupported effort",
          );
          return {
            configOptions: acceptedOptions("medium", configId === "approval" ? value : "ask")
              .filter((option) => siblingChange !== "removed" || option.id !== "approval")
              .map((option) =>
                siblingChange === "adjusted" && option.id === "approval" && "options" in option
                  ? Object.assign(option, { options: [{ value: "ask", name: "Ask" }] })
                  : option,
              ),
          };
        },
      };

      const result = await connectAndLoadSession({
        client: client as never,
        record,
        activeController: ACTIVE_CONTROLLER,
        replacingConfigOption: replacingConfig
          ? {
              key: replacingConfig,
              resolve: (connectedRecord) => {
                assert.equal(connectedRecord.acpx?.current_model_id, "gpt-5.4");
                return "reasoning_effort";
              },
            }
          : undefined,
      });

      assert.equal(result.sessionId, expectedSessionId);
      assert.equal(result.resumed, connection !== "fresh");
      assert.deepEqual(configCalls, [
        ...(connection === "fresh"
          ? [{ sessionId: expectedSessionId, configId: "mode", value: "plan" }]
          : []),
        ...(shouldSetModel
          ? [{ sessionId: expectedSessionId, configId: "model", value: "gpt-5.4" }]
          : []),
        ...(replacingConfig || savedEffort === "ultra"
          ? []
          : [
              {
                sessionId: expectedSessionId,
                configId: "reasoning_effort",
                value: savedEffort ?? "high",
              },
            ]),
        ...(removesApproval || siblingChange
          ? []
          : [{ sessionId: expectedSessionId, configId: "approval", value: "manual" }]),
      ]);
      assert.deepEqual(record.acpx?.desired_config_options, {
        reasoning_effort: "medium",
        ...(removesApproval || siblingChange === "removed"
          ? {}
          : { approval: siblingChange === "adjusted" ? "ask" : "manual" }),
      });
      assert.equal(record.acpx?.current_model_id, "gpt-5.4");
      assert.equal(record.acpx?.model_control, "config_option");
      assert.deepEqual(
        record.acpx?.config_options?.map((option) => option.id),
        [
          "model",
          "reasoning_effort",
          ...(removesApproval || siblingChange === "removed" ? [] : ["approval"]),
        ],
      );
    });
  });
}

test("connectAndLoadSession restores the provider before validating a saved model", async () => {
  await withTempHome(async (homeDir) => {
    const record = makeSessionRecord({
      acpxRecordId: "provider-replay-record",
      acpSessionId: "provider-replay-session",
      agentCommand: "agent",
      cwd: homeDir,
      acpx: {
        session_options: { model: "second-model" },
        desired_config_options: { provider: "second" },
      },
    });
    let secondProviderAvailable = true;
    function catalog(
      provider: "first" | "second",
    ): SetSessionConfigOptionResponse["configOptions"] {
      return [
        {
          id: "provider",
          name: "Provider",
          category: "_provider",
          type: "select",
          currentValue: provider,
          options: [
            { value: "first", name: "First" },
            ...(secondProviderAvailable ? [{ value: "second", name: "Second" }] : []),
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: `${provider}-model`,
          options: [{ value: `${provider}-model`, name: "Model" }],
        },
      ];
    }

    const calls: string[] = [];
    let loadedProvider: "first" | "second" = "first";
    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => ({
        configOptions: catalog(loadedProvider),
        configOptionsPresent: true,
        models: {
          configId: "model",
          currentModelId: `${loadedProvider}-model`,
          availableModels: [{ modelId: `${loadedProvider}-model`, name: "Model" }],
        },
      }),
      createSession: async () => assert.fail("reconnect must reuse the existing session"),
      setSessionMode: async () => {},
      setSessionConfigOption: async (_sessionId, key, value) => {
        calls.push(`${key}=${value}`);
        return { configOptions: catalog("second") };
      },
      setSessionModel: async (_sessionId, modelId, models) => {
        calls.push(`model=${modelId}`);
        assert.deepEqual(
          models?.availableModels.map((model) => model.modelId),
          ["second-model"],
        );
        return { configOptions: catalog("second") };
      },
    };

    for (const value of [undefined, "second"]) {
      calls.length = 0;
      const result = await connectAndLoadSession({
        client: client as never,
        record,
        timeoutMs: 1_000,
        activeController: ACTIVE_CONTROLLER,
        replacingConfigOption: value === undefined ? undefined : { key: "provider", value },
      });

      assert.equal(result.sessionId, "provider-replay-session");
      assert.deepEqual(calls, ["provider=second", "model=second-model"]);
      assert.equal(record.acpx?.current_model_id, "second-model");
      assert.deepEqual(record.acpx?.desired_config_options, { provider: "second" });
    }

    calls.length = 0;
    await connectAndLoadSession({
      client: client as never,
      record,
      timeoutMs: 1_000,
      activeController: ACTIVE_CONTROLLER,
      replacingConfigOption: { key: "provider", value: "first" },
    });
    assert.deepEqual(calls, []);

    await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
      replacingConfigOption: { key: "model", value: "first-model" },
    });
    assert.deepEqual(calls, []);
    assert.equal(record.acpx?.current_model_id, "first-model");
    const acceptedLiveModel = applyModelSelection(record.acpx, "first-model", {
      configOptions: catalog("first"),
    });
    assert.deepEqual(acceptedLiveModel.desired_config_options, { provider: "first" });

    await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
      replacingConfigOption: { key: "model", value: "second-model" },
    });
    assert.deepEqual(calls, ["provider=second"]);
    assert.equal(record.acpx?.current_model_id, "second-model");

    const switched = applyConfigOptionSelection(record.acpx, "provider", "first", {
      configOptions: catalog("first"),
    });
    assert.equal(switched.current_model_id, "first-model");
    assert.equal(switched.session_options?.model, undefined);
    assert.deepEqual(switched.desired_config_options, { provider: "first" });

    loadedProvider = "second";
    for (const value of [undefined, "second"]) {
      if (value !== undefined) {
        delete record.acpx?.desired_config_options;
      }
      calls.length = 0;
      await connectAndLoadSession({
        client: client as never,
        record,
        activeController: ACTIVE_CONTROLLER,
        replacingConfigOption: value === undefined ? undefined : { key: "provider", value },
      });
      assert.deepEqual(calls, ["model=second-model"]);
      assert.equal(record.acpx?.session_options?.model, "second-model");
    }

    for (loadedProvider of ["first", "second"] as const) {
      record.acpx = { desired_config_options: { provider: "second", organization: "retired" } };
      calls.length = 0;
      await connectAndLoadSession({
        client: client as never,
        record,
        activeController: ACTIVE_CONTROLLER,
      });
      assert.deepEqual(calls, ["provider=second"]);
      assert.deepEqual(record.acpx.desired_config_options, { provider: "second" });
    }

    loadedProvider = "first";
    secondProviderAvailable = false;
    calls.length = 0;
    const reconnect = {
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    };
    await assert.rejects(
      connectAndLoadSession(reconnect),
      /Failed to replay saved session config option provider = "second".*no longer offers this provider/,
    );
    assert.deepEqual(calls, []);

    await connectAndLoadSession({
      ...reconnect,
      replacingConfigOption: { key: "provider", value: "first" },
    });
    assert.deepEqual(calls, []);
    assert.equal(record.acpx?.current_model_id, "first-model");

    const explicitlyResumed = await connectAndLoadSession({
      ...reconnect,
      strictResume: true,
      requestedModel: { id: "first-model" },
    });
    assert.deepEqual(calls, []);
    assert.equal(explicitlyResumed.replayedModel, true);
    assert.equal(record.acpx?.session_options?.model, "first-model");
    assert.equal(record.acpx?.desired_config_options?.provider, undefined);
    assert.equal(record.acpSessionId, "provider-replay-session");

    loadedProvider = "second";
    secondProviderAvailable = true;
    record.acpx = {
      session_options: { model: "second-model" },
      desired_config_options: { provider: "second" },
    };
    await connectAndLoadSession({
      ...reconnect,
      strictResume: true,
      requestedModel: { id: "second-model" },
    });
    assert.deepEqual(calls, []);
    assert.equal(record.acpx?.desired_config_options?.provider, "second");

    const emptyLiveModelCatalog: FakeClient = {
      ...client,
      loadSessionWithOptions: async () => ({
        configOptions: catalog("first").slice(0, 1),
        configOptionsPresent: true,
      }),
    };
    await connectAndLoadSession({
      ...reconnect,
      client: emptyLiveModelCatalog as never,
      strictResume: true,
      requestedModel: { id: "second-model" },
    });
    assert.deepEqual(calls, ["provider=second"]);
    assert.equal(record.acpx?.current_model_id, "second-model");
    calls.length = 0;

    const noModelMetadata: FakeClient = {
      ...client,
      loadSessionWithOptions: async () => ({}),
    };
    await assert.rejects(
      connectAndLoadSession({
        ...reconnect,
        client: noModelMetadata as never,
        strictResume: true,
        requestedModel: { id: "first-model" },
      }),
      /Cannot apply --model "first-model": the ACP agent did not advertise model support/,
    );

    const authRequired: FakeClient = {
      ...client,
      loadSessionWithOptions: async () => {
        throw Object.assign(new Error("Authentication required"), { code: -32000 });
      },
    };
    await assert.rejects(
      connectAndLoadSession({ ...reconnect, client: authRequired as never, strictResume: true }),
      (error: unknown) => normalizeOutputError(error).detailCode === "AUTH_REQUIRED",
    );
    assert.deepEqual(calls, []);
  });
});

test("connectAndLoadSession preserves legacy models after config option replay", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "legacy-model-config-replay-record",
      acpSessionId: "stale-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        current_model_id: "legacy-model",
        available_models: ["legacy-model"],
        model_control: "legacy_set_model",
        desired_config_options: {
          reasoning_effort: "high",
        },
      },
    });

    const client: FakeClient = {
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        throw {
          error: {
            code: -32002,
            message: "session not found",
          },
        };
      },
      createSession: async () => ({
        sessionId: "fresh-session",
        models: {
          currentModelId: "legacy-model",
          availableModels: [{ modelId: "legacy-model", name: "Legacy Model" }],
        },
        configOptionsPresent: false,
        legacyModelMetadataPresent: true,
      }),
      setSessionMode: async () => {},
      setSessionModel: async () => {},
      setSessionConfigOption: async () => ({
        configOptions: [
          {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
        ],
      }),
    };

    await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(record.acpx?.current_model_id, "legacy-model");
    assert.deepEqual(record.acpx?.available_models, ["legacy-model"]);
    assert.equal(record.acpx?.model_control, "legacy_set_model");
    assert.deepEqual(
      record.acpx?.config_options?.map((option) => option.id),
      ["reasoning_effort"],
    );
  });
});

for (const connection of ["fresh", "load", "resume"] as const) {
  test(`connectAndLoadSession restores the original session when desired config replay fails after ${connection}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });

      const record = makeSessionRecord({
        acpxRecordId: "config-replay-failure-record",
        acpSessionId: "stale-session",
        agentSessionId: "stale-runtime",
        agentCommand: "agent",
        cwd,
        acpx: {
          desired_config_options: {
            reasoning_effort: "xhigh",
          },
        },
      });

      const client: FakeClient = {
        hasReusableSession: () => false,
        start: async () => {},
        getAgentLifecycleSnapshot: () => ({
          running: true,
        }),
        supportsLoadSession: () => true,
        supportsResumeSession: () => connection === "resume",
        resumeSession: async () => ({ agentSessionId: "resumed-runtime" }),
        loadSessionWithOptions: async () => {
          if (connection === "load") {
            return { agentSessionId: "resumed-runtime" };
          }
          throw {
            error: {
              code: -32002,
              message: "session not found",
            },
          };
        },
        createSession: async () => ({
          sessionId: "fresh-session",
          agentSessionId: "fresh-runtime",
        }),
        setSessionMode: async () => {},
        setSessionModel: async () => {},
        setSessionConfigOption: async (sessionId, configId, value) => {
          assert.equal(sessionId, connection === "fresh" ? "fresh-session" : "stale-session");
          assert.equal(configId, "reasoning_effort");
          assert.equal(value, "xhigh");
          throw new Error("config restore rejected.");
        },
      };

      await assert.rejects(
        async () =>
          await connectAndLoadSession({
            client: client as never,
            record,
            activeController: ACTIVE_CONTROLLER,
          }),
        (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.name, "SessionConfigOptionReplayError");
          assert.equal((error as Error & { retryable?: boolean }).retryable, true);
          assert.equal(
            error.message,
            `Failed to replay saved session config option reasoning_effort = "xhigh" on ACP session ${connection === "fresh" ? "fresh-session" : "stale-session"}: config restore rejected. If the agent no longer accepts this saved value, every reconnect fails the same way until you replace it: set reasoning_effort to a value the agent advertises, or start a new session.`,
          );
          return true;
        },
      );

      assert.equal(record.acpSessionId, "stale-session");
      assert.equal(record.agentSessionId, "stale-runtime");
      assert.deepEqual(record.acpx?.desired_config_options, { reasoning_effort: "xhigh" });
    });
  });
}

test("connectAndLoadSession reuses an already loaded client session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const record = makeSessionRecord({
      acpxRecordId: "reused-record",
      acpSessionId: "reused-session",
      agentCommand: "agent",
      cwd,
      acpx: {
        session_options: { model: "gpt-5.4" },
        desired_mode_id: "plan",
        desired_config_options: { reasoning_effort: "high" },
      },
    });

    let started = false;
    let loaded = false;
    const client: FakeClient = {
      hasReusableSession: (sessionId) => sessionId === "reused-session",
      start: async () => {
        started = true;
      },
      getAgentLifecycleSnapshot: () => ({
        pid: 888,
        startedAt: "2026-01-01T00:00:00.000Z",
        running: true,
      }),
      supportsLoadSession: () => true,
      supportsResumeSession: () => false,
      loadSessionWithOptions: async () => {
        loaded = true;
        return {};
      },
      createSession: async () => {
        throw new Error("createSession should not be called");
      },
      setSessionMode: async () => {
        throw new Error("a reused session must not replay mode");
      },
      setSessionModel: async () => {
        throw new Error("a reused session must not replay model");
      },
      setSessionConfigOption: async () => {
        throw new Error("a reused session must not replay config");
      },
    };

    const result = await connectAndLoadSession({
      client: client as never,
      record,
      activeController: ACTIVE_CONTROLLER,
    });

    assert.equal(started, false);
    assert.equal(loaded, false);
    assert.equal(result.reusingLoadedSession, true);
    assert.equal(result.resumed, true);
    assert.equal(result.sessionId, "reused-session");
    assert.equal(record.pid, 888);
  });
});

function makeSessionRecord(
  overrides: Parameters<typeof makeSessionRecordFixture>[0],
): ReturnType<typeof makeSessionRecordFixture> {
  return makeSessionRecordFixture(overrides, { defaultName: false, defaultAcpx: false });
}

async function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  await withTempHomeFixture("acpx-connect-load-home-", run);
}

for (const connection of ["load", "resume"] as const) {
  for (const scenario of [
    { name: "restores a dropped explicit mode", reported: "auto", replays: true },
    {
      name: "restores a dropped mode last seen as the explicit mode",
      reported: "auto",
      observed: "plan",
      replays: true,
    },
    { name: "keeps an explicit mode the session still reports", reported: "plan", replays: false },
    { name: "sends no mode when the session reports none", reported: undefined, replays: false },
    {
      name: "keeps a mode the agent switched to on its own",
      reported: "auto",
      observed: "auto",
      replays: false,
    },
    {
      name: "leaves the mode to an explicit replacement",
      reported: "auto",
      replacingMode: true as const,
      replays: false,
    },
  ]) {
    test(`connectAndLoadSession after ${connection} ${scenario.name}`, async () => {
      await withTempHome(async (homeDir) => {
        const cwd = path.join(homeDir, "workspace");
        await fs.mkdir(cwd, { recursive: true });
        const record = makeSessionRecord({
          acpxRecordId: "mode-reconnect-record",
          acpSessionId: "loaded-session",
          agentCommand: "agent",
          cwd,
          acpx: {
            desired_mode_id: "plan",
            ...(scenario.observed ? { current_mode_id: scenario.observed } : {}),
            session_options: { model: "gpt-5.4" },
          },
        });
        const calls: string[] = [];
        const loaded = async () => ({
          models: buildModelsState("default-model"),
          ...(scenario.reported ? { currentModeId: scenario.reported } : {}),
        });
        const client: FakeClient = {
          hasReusableSession: () => false,
          start: async () => {},
          getAgentLifecycleSnapshot: () => ({ running: true }),
          supportsLoadSession: () => connection === "load",
          supportsResumeSession: () => connection === "resume",
          resumeSession: loaded,
          loadSessionWithOptions: loaded,
          createSession: async () => assert.fail("the saved session must be reconnected"),
          setSessionMode: async (sessionId, modeId) => {
            calls.push(`${sessionId}:mode:${modeId}`);
          },
          setSessionModel: async (sessionId, modelId) => {
            calls.push(`${sessionId}:model:${modelId}`);
          },
        };

        await connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
          ...(scenario.replacingMode ? { replacingMode: scenario.replacingMode } : {}),
        });

        assert.deepEqual(calls, [
          ...(scenario.replays ? ["loaded-session:mode:plan"] : []),
          "loaded-session:model:gpt-5.4",
        ]);
        assert.equal(record.acpx?.desired_mode_id, "plan");
        assert.equal(record.acpx?.current_mode_id, scenario.replays ? "plan" : scenario.observed);
      });
    });
  }
}

for (const connection of ["load", "resume"] as const) {
  test(`connectAndLoadSession after ${connection} fails before other controls when the dropped mode is rejected`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });
      const record = makeSessionRecord({
        acpxRecordId: "mode-reconnect-rejected",
        acpSessionId: "loaded-session",
        agentSessionId: "loaded-native",
        agentCommand: "agent",
        cwd,
        acpx: {
          desired_mode_id: "plan",
          session_options: { model: "gpt-5.4" },
          desired_config_options: { reasoning_effort: "high" },
        },
      });
      const before = structuredClone(record.acpx);
      const loaded = async () => ({
        agentSessionId: "reloaded-native",
        models: buildModelsState("default-model"),
        currentModeId: "auto",
      });
      const client: FakeClient = {
        hasReusableSession: () => false,
        start: async () => {},
        getAgentLifecycleSnapshot: () => ({ running: true }),
        supportsLoadSession: () => connection === "load",
        supportsResumeSession: () => connection === "resume",
        resumeSession: loaded,
        loadSessionWithOptions: loaded,
        createSession: async () => assert.fail("the saved session must be reconnected"),
        setSessionMode: async () => {
          throw new Error("plan mode is unavailable");
        },
        setSessionModel: async () => assert.fail("model must not replay after mode rejection"),
        setSessionConfigOption: async () =>
          assert.fail("config must not replay after mode rejection"),
      };

      await assert.rejects(
        connectAndLoadSession({
          client: client as never,
          record,
          activeController: ACTIVE_CONTROLLER,
        }),
        (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.name, "SessionModeReplayError");
          assert.equal((error as Error & { retryable?: boolean }).retryable, true);
          assert.match(
            error.message,
            /Failed to replay saved session mode plan on ACP session loaded-session/,
          );
          return true;
        },
      );
      assert.equal(record.agentSessionId, "loaded-native");
      assert.deepEqual(JSON.parse(JSON.stringify(record.acpx)), before);
    });
  });
}

function replacementForSpeedTest(scenario: string | boolean) {
  if (scenario === "model-first") {
    return { key: "model" };
  }
  if (scenario === "replace-first") {
    return { key: "fast-mode" };
  }
  return undefined;
}

test("Codex reconnect migrates the old speed toggles only for a live Speed selector", async () => {
  const codex = "@agentclientprotocol/codex-acp";
  const speed = (currentValue: string) => ({
    id: "fast-mode",
    category: "speed",
    name: "Speed",
    type: "select" as const,
    currentValue,
    options: ["off", "fast", "ultrafast"].map((value) => ({ name: value, value })),
  });
  for (const [agent, advertised, saved, expected] of [
    [codex, true, { "fast-mode": "on" }, "fast"],
    [codex, true, { "fast-mode": "off", "ultrafast-mode": "on" }, "ultrafast"],
    [codex, true, { "ultrafast-mode": "off", "fast-mode": "on" }, "fast"],
    [codex, true, { "ultrafast-mode": "off" }, undefined],
    [codex, "active-first", { "ultrafast-mode": "off" }, undefined],
    [codex, "replace-first", { "fast-mode": "off" }, undefined],
    [codex, "model-first", { "fast-mode": "off" }, undefined],
    [codex, "no-speed-first", { "fast-mode": "off" }, undefined],
    [codex, true, { "fast-mode": "off" }, undefined],
    ["other", true, { "fast-mode": "on" }, "on"],
    [codex, false, { "fast-mode": "on" }, "on"],
  ] as const) {
    const calls: string[] = [];
    const prior = {
      ...speed("off"),
      options: ["off", "on"].map((value) => ({ name: value, value })),
    };
    const live = speed(
      expected === undefined ? ("fast-mode" in saved ? "ultrafast" : "fast") : "off",
    );
    let loads = 0;
    const record = makeSessionRecord({
      acpxRecordId: "speed",
      acpSessionId: "same",
      agentCommand: "fixture",
      cwd: process.cwd(),
      acpx: { desired_config_options: { ...saved }, config_options: [prior] },
    });
    const client = {
      initializeResult: { agentInfo: { name: agent } },
      hasReusableSession: () => false,
      start: async () => {},
      getAgentLifecycleSnapshot: () => ({ running: true }),
      supportsResumeSession: () => false,
      supportsLoadSession: () => true,
      loadSessionWithOptions: async () => {
        if (!advertised) {
          return {};
        }
        loads++;
        let configOptions = [live];
        if (loads === 1 && advertised === "no-speed-first") {
          configOptions = [];
        }
        if (loads === 1 && advertised === "active-first") {
          configOptions = [speed("ultrafast")];
        }
        return { configOptions, configOptionsPresent: true };
      },
      setSessionConfigOption: async (id: string, key: string, value: string) => {
        assert.equal(id, "same");
        assert.equal(key, "fast-mode");
        assert.equal(value, advertised === "active-first" ? "off" : expected);
        calls.push(value);
        return { configOptions: [speed(value)] };
      },
    };
    for (const attempt of [1, 2]) {
      await connectAndLoadSession({
        client: client as never,
        record,
        activeController: ACTIVE_CONTROLLER,
        replacingConfigOption: attempt === 1 ? replacementForSpeedTest(advertised) : undefined,
      });
      assert.equal(
        calls.length,
        advertised === "active-first" ? 1 : expected === undefined || !advertised ? 0 : attempt,
      );
      if (!advertised) {
        assert.equal(calls.length, 0);
        assert.deepEqual(record.acpx?.desired_config_options, saved);
        continue;
      }
      if (
        (advertised === "no-speed-first" ||
          advertised === "model-first" ||
          advertised === "replace-first") &&
        attempt === 1
      ) {
        assert.deepEqual(record.acpx?.desired_config_options, saved);
        assert.equal(record.acpx?.pending_codex_speed, "fast-mode");
      } else {
        assert.equal(record.acpx?.pending_codex_speed, undefined);
        assert.deepEqual(
          record.acpx?.desired_config_options,
          expected === undefined ? undefined : { "fast-mode": expected },
        );
      }
    }
  }
});
