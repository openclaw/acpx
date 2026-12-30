import assert from "node:assert/strict";
import test from "node:test";
import {
  exitCodeForOutputErrorCode,
  normalizeOutputError,
  isAcpResourceNotFoundError,
} from "../src/acp/error-normalization.js";
import {
  AgentSpawnError,
  PermissionPromptUnavailableError,
  QueueConnectionError,
  AuthPolicyError,
  SessionNotFoundError,
  SessionResolutionError,
} from "../src/errors.js";

test("normalizeOutputError preserves spawn ENOENT as an additive detail", () => {
  const cause = Object.assign(new Error("spawn custom-agent ENOENT"), {
    code: "ENOENT",
  });
  const normalized = normalizeOutputError(new AgentSpawnError("custom-agent", cause), {
    origin: "cli",
  });

  assert.equal(normalized.code, "RUNTIME");
  assert.equal(normalized.detailCode, "AGENT_SPAWN_ENOENT");
  assert.equal(normalized.origin, "cli");
  assert.match(normalized.message, /^Failed to spawn agent command: custom-agent\./);
  assert.match(normalized.message, /required executable, interpreter, working directory/i);
  assert.match(normalized.message, /effective PATH/i);
  assert.match(normalized.message, /configured argv/i);
});

test("normalizeOutputError keeps non-ENOENT spawn failures generic", () => {
  const cause = Object.assign(new Error("spawn custom-agent EACCES"), {
    code: "EACCES",
  });
  const normalized = normalizeOutputError(new AgentSpawnError("custom-agent", cause), {
    origin: "cli",
  });

  assert.equal(normalized.code, "RUNTIME");
  assert.equal(normalized.detailCode, undefined);
  assert.equal(normalized.message, "Failed to spawn agent command: custom-agent");
});

test("normalizeOutputError maps permission prompt unavailable errors", () => {
  const normalized = normalizeOutputError(new PermissionPromptUnavailableError(), {
    origin: "runtime",
  });

  assert.equal(normalized.code, "PERMISSION_PROMPT_UNAVAILABLE");
  assert.equal(normalized.origin, "runtime");
  assert.match(normalized.message, /Permission prompt unavailable/i);
});

test("normalizeOutputError maps ACP resource not found errors to NO_SESSION", () => {
  const error = {
    code: -32002,
    message: "Resource not found: session",
    data: {
      sessionId: "abc",
    },
  };

  const normalized = normalizeOutputError(error, {
    origin: "acp",
  });

  assert.equal(normalized.code, "NO_SESSION");
  assert.equal(normalized.origin, "acp");
  assert.deepEqual(normalized.acp, {
    code: -32002,
    message: "Resource not found: session",
    data: {
      sessionId: "abc",
    },
  });
  assert.equal(isAcpResourceNotFoundError(error), true);
});

test("normalizeOutputError preserves adapter-specific errors without assuming the session is missing", () => {
  const acp = { code: -32001, message: "Permission denied" };
  const normalized = normalizeOutputError({ error: acp }, { origin: "acp" });

  assert.equal(normalized.code, "RUNTIME");
  assert.deepEqual(normalized.acp, { ...acp, data: undefined });
  assert.equal(isAcpResourceNotFoundError(acp), false);
  assert.equal(isAcpResourceNotFoundError({ ...acp, message: "Session not found" }), true);
});

test("local session lookup errors keep their code whatever the user-chosen name says", () => {
  for (const name of ["plain", "unknown session", "session abc not found", "resource not found"]) {
    const normalized = normalizeOutputError(
      new SessionResolutionError(`No named session "${name}" for cwd /work and agent codex`),
      { origin: "cli" },
    );
    assert.equal(normalized.code, "RUNTIME", name);
  }
  assert.equal(normalizeOutputError(new SessionNotFoundError("abc")).code, "NO_SESSION");
});

test("isAcpResourceNotFoundError recognizes session-not-found hints in nested errors", () => {
  assert.equal(
    isAcpResourceNotFoundError({
      cause: {
        message: "session not found while reconnecting",
      },
    }),
    true,
  );
});

test("isAcpResourceNotFoundError recognizes Cursor session-not-found format", () => {
  // Cursor returns: {"code":-32602,"message":"Invalid params","data":{"message":"Session \"xxx\" not found"}}
  const cursorError = {
    code: -32602,
    message: "Invalid params",
    data: {
      message: 'Session "nonexistent-session-id" not found',
    },
  };

  assert.equal(isAcpResourceNotFoundError(cursorError), true);
});
test("normalizeOutputError preserves queue metadata from typed queue errors", () => {
  const error = new QueueConnectionError("Queue denied control request", {
    outputCode: "PERMISSION_DENIED",
    detailCode: "QUEUE_CONTROL_REQUEST_FAILED",
    origin: "queue",
    retryable: false,
  });

  const normalized = normalizeOutputError(error);
  assert.equal(normalized.code, "PERMISSION_DENIED");
  assert.equal(normalized.detailCode, "QUEUE_CONTROL_REQUEST_FAILED");
  assert.equal(normalized.origin, "queue");
  assert.equal(normalized.retryable, false);
});

test("normalizeOutputError maps AuthPolicyError to AUTH_REQUIRED detail", () => {
  const normalized = normalizeOutputError(
    new AuthPolicyError("missing credentials for auth method token"),
  );

  assert.equal(normalized.code, "RUNTIME");
  assert.equal(normalized.detailCode, "AUTH_REQUIRED");
  assert.equal(normalized.origin, "acp");
});

test("normalizeOutputError infers AUTH_REQUIRED detail from ACP payload", () => {
  const normalized = normalizeOutputError({
    error: {
      code: -32000,
      message: "Authentication required",
      data: {
        methodId: "token",
      },
    },
  });

  assert.equal(normalized.code, "RUNTIME");
  assert.equal(normalized.detailCode, "AUTH_REQUIRED");
  assert.equal(normalized.acp?.code, -32000);
});

test("normalizeOutputError extracts ACP payload from wrapped errors", () => {
  const wrapped = new Error("Agent rejected session/set_mode");
  (
    wrapped as Error & {
      acp?: { code: number; message: string; data?: unknown };
    }
  ).acp = {
    code: -32602,
    message: "Invalid params",
    data: {
      method: "session/set_mode",
      modeId: "plan",
    },
  };

  const normalized = normalizeOutputError(wrapped);

  assert.equal(normalized.code, "RUNTIME");
  assert.equal(normalized.acp?.code, -32602);
  assert.deepEqual(normalized.acp?.data, {
    method: "session/set_mode",
    modeId: "plan",
  });
});

test("disabled exec keeps its public code and exit through shared normalization", () => {
  const message = "exec subcommand is disabled by configuration (disableExec: true)";
  const error = Object.assign(new Error(message), {
    outputCode: "EXEC_DISABLED",
    origin: "cli",
  });
  const normalized = normalizeOutputError(error);
  assert.equal(normalized.code, "EXEC_DISABLED");
  assert.equal(normalized.origin, "cli");
  assert.equal(normalized.message, message);
  assert.equal(exitCodeForOutputErrorCode(normalized.code), 1);
});

test("exitCodeForOutputErrorCode maps machine codes to stable exits", () => {
  assert.equal(exitCodeForOutputErrorCode("USAGE"), 2);
  assert.equal(exitCodeForOutputErrorCode("TIMEOUT"), 3);
  assert.equal(exitCodeForOutputErrorCode("NO_SESSION"), 4);
  assert.equal(exitCodeForOutputErrorCode("PERMISSION_DENIED"), 5);
  assert.equal(exitCodeForOutputErrorCode("PERMISSION_PROMPT_UNAVAILABLE"), 5);
  assert.equal(exitCodeForOutputErrorCode("RUNTIME"), 1);
});
