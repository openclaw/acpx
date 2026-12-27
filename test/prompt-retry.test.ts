import assert from "node:assert/strict";
import test from "node:test";
import { isRetryablePromptError } from "../src/acp/error-normalization.js";
import {
  AuthPolicyError,
  PermissionDeniedError,
  PermissionPromptUnavailableError,
  SessionNotFoundError,
  SessionResolutionError,
} from "../src/errors.js";

// --- isRetryablePromptError ---

test("isRetryablePromptError returns true for ACP internal error (-32603)", () => {
  const error = { code: -32603, message: "Internal error" };
  assert.equal(isRetryablePromptError(error), true);
});

test("isRetryablePromptError returns true for ACP parse error (-32700)", () => {
  const error = { code: -32700, message: "Parse error" };
  assert.equal(isRetryablePromptError(error), true);
});

test("isRetryablePromptError returns true for wrapped ACP internal error", () => {
  const error = new Error("prompt failed");
  (error as Error & { error?: unknown }).error = {
    code: -32603,
    message: "Internal error",
    data: { details: "model returned HTTP 400" },
  };
  assert.equal(isRetryablePromptError(error), true);
});

test("isRetryablePromptError returns false for auth-required error (-32000)", () => {
  const error = { code: -32000, message: "Authentication required" };
  assert.equal(isRetryablePromptError(error), false);
});

test("isRetryablePromptError returns false for method-not-found error (-32601)", () => {
  const error = { code: -32601, message: "Method not found: session/prompt" };
  assert.equal(isRetryablePromptError(error), false);
});

test("isRetryablePromptError returns false for invalid-params error (-32602)", () => {
  const error = { code: -32602, message: "Invalid params" };
  assert.equal(isRetryablePromptError(error), false);
});

test("isRetryablePromptError returns false for resource-not-found error (-32002)", () => {
  const error = { code: -32002, message: "Resource not found: session" };
  assert.equal(isRetryablePromptError(error), false);
});

test("isRetryablePromptError returns false for PermissionDeniedError", () => {
  assert.equal(isRetryablePromptError(new PermissionDeniedError("denied")), false);
});

test("isRetryablePromptError returns false for PermissionPromptUnavailableError", () => {
  assert.equal(isRetryablePromptError(new PermissionPromptUnavailableError()), false);
});

test("isRetryablePromptError returns false for TimeoutError", () => {
  const error = new Error("timeout");
  error.name = "TimeoutError";
  assert.equal(isRetryablePromptError(error), false);
});

test("isRetryablePromptError returns false for non-ACP errors", () => {
  assert.equal(isRetryablePromptError(new Error("random failure")), false);
});

test("isRetryablePromptError returns false for null/undefined", () => {
  assert.equal(isRetryablePromptError(null), false);
  assert.equal(isRetryablePromptError(undefined), false);
});

test("isRetryablePromptError returns false for auth message in -32603 error", () => {
  const messages = [
    "auth required",
    "Authentication required",
    "Authorization required",
    "Credential required",
    "Credentials required",
    "Token required",
    "Login required",
    "OAuth required",
    "Re-authentication required",
    "Re\u2011authentication required",
    "Internal error: Authentication required",
    "Authentication required: no credentials were supplied",
    "Authentication required: none of the provided tokens matched",
    "Re-authentication required: no credentials were supplied",
    "Authentication required: no/expired credentials",
    "Authentication required: disabled account",
    "Authentication required: 0 valid credentials found",
    "Authentication required: no token",
    "Authentication required: no api key",
    "Authentication required: no oauth",
    "Authentication required: no valid credentials",
    "Authentication required: no auth",
    "Authentication required: no HTTP authorization header",
    "Authentication required: offline",
    "Authentication required: not logged in",
    "Token required: not set",
  ];
  for (const message of messages) {
    assert.equal(isRetryablePromptError({ code: -32603, message }), false, message);
  }

  const structuredCases = [
    { code: -32603, message: "Internal error", data: { authRequired: true } },
    { code: -32603, message: "Internal error", data: "Token required" },
    { code: -32603, message: "Internal error", data: { message: "Authentication required" } },
    { code: -32603, message: "Internal error", data: { details: "Login required" } },
    Object.assign(new Error("Authentication required"), {
      error: { code: -32603, message: "Internal error" },
    }),
  ];
  for (const error of structuredCases) {
    assert.equal(isRetryablePromptError(error), false);
  }
});

test("isRetryablePromptError returns false for local non-retryable types and metadata", () => {
  const nonRetryable = [
    new AuthPolicyError("missing credentials"),
    new AuthPolicyError("missing credentials", {
      acp: { code: -32603, message: "Internal error" },
    }),
    {
      detailCode: "AUTH_REQUIRED",
      acp: { code: -32603, message: "Internal error", data: { authRequired: false } },
    },
    { code: -32603, message: "Internal error", retryable: false },
    Object.assign(new Error("prompt failed"), {
      retryable: false,
      acp: { code: -32603, message: "Internal error" },
    }),
    new SessionNotFoundError("abc"),
    new SessionResolutionError('No named session "plain" for cwd /work and agent codex', {
      acp: { code: -32603, message: "Internal error" },
    }),
  ];
  for (const error of nonRetryable) {
    assert.equal(isRetryablePromptError(error), false);
  }
});

test("isRetryablePromptError keeps transient -32603 retryable on negated auth and incidental metadata", () => {
  const retryableErrors = [
    {
      code: -32603,
      message: "Internal error",
      data: { authRequired: false, message: "Authentication required", details: "upstream 503" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: {
        message: "No authentication, authorization, or login required",
        details: "upstream HTTP 503",
      },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { methodId: "session/prompt", methods: ["POST"], details: "upstream 503" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { status: 503, details: "upstream unavailable", previousError: "Resource not found" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { status: 503, details: "upstream unavailable", previousError: "Session not found" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { status: 503, details: "Resource not found" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: {
        message: "Auth required: off for public routes",
        details: "upstream HTTP 503",
      },
    },
    Object.assign(new Error("Authentication required"), {
      error: {
        code: -32603,
        message: "Internal error",
        data: { authRequired: false, details: "upstream HTTP 503" },
      },
    }),
  ];
  for (const error of retryableErrors) {
    assert.equal(isRetryablePromptError(error), true);
  }

  const negatedAuthMessages = [
    "No authentication required",
    "No re-authentication required",
    "No re\u2011authentication required",
    "No re\u2013authentication required",
    "No authentication, authorization, or login required",
    "No auth or login required",
    "Authentication not required",
    "Re-authentication not required",
    "Auth is not required",
    "auth required: false",
    "auth required\uFF1Afalse",
    "auth required: false / upstream HTTP 503",
    "auth required: no",
    "auth required: no, upstream 503",
    "auth required: 0",
    "auth required: off",
    "auth required: disabled",
    "auth required: none; HTTP 503",
    "auth required: N/A: HTTP 503",
    "Auth required: not applicable for public endpoint (HTTP 503)",
    "Auth required is false for public routes (HTTP 503)",
    "auth required=false status=503",
    "auth required (false)",
    "auth required: no\nupstream 503",
    "Auth required: off for public routes",
    "Auth required: 'off' for public routes",
    "Internal error: Auth required: off for public routes",
    "Auth required: false for public routes",
    "Auth required: disabled on healthcheck",
    "Auth required: not required for public routes",
    "Auth required: not needed for public routes",
    "Auth required: not enabled on healthcheck",
    "Auth required: not true for public routes",
    "Auth required: optional for read-only calls",
    "Auth required: n/a for public routes",
    "Auth required: unnecessary for public routes",
    "Auth required: 0 for public routes",
    "Auth required: no for public routes",
    "Auth required: none for public routes",
  ];
  for (const message of negatedAuthMessages) {
    assert.equal(isRetryablePromptError({ code: -32603, message }), true, message);
  }
});

test("isRetryablePromptError returns false for missing-session errors in -32603", () => {
  const messages = [
    "Session not found",
    "Unknown session",
    "No such session",
    "Session does not exist",
    "Session doesn't exist",
    "Session expired",
    "Invalid session id",
    "Invalid session identifier",
    "Internal error: Session not found",
    'Session "nonexistent-session-id" not found',
    "Session 'abc' not found",
    "Session \u201Cabc\u201D not found",
    "Session <sess-123> not found",
    'Session "abc" does not exist',
    "Unknown session: sess-123",
    "Unknown session: 550e8400-e29b-41d4-a716-446655440000",
    'Unknown session: "sess-123"',
    "Session not found: sess-123",
    "No such session: sess-123",
    "Unknown session: SESS-123",
    "Invalid session id: sess-123",
    "Invalid session identifier: sess-123",
    'Invalid session identifier "2f8f4712-1234-4a00-8000-000000000001"',
    'Invalid session id "2f8f4712-1234-4a00-8000-000000000001"',
    'Invalid session identifier: "2f8f4712-1234-4a00-8000-000000000001"',
    "Invalid session id '2f8f4712-1234-4a00-8000-000000000001'",
    "Invalid session id <2f8f4712-1234-4a00-8000-000000000001>",
    "Invalid session identifier \u201C2f8f4712-1234-4a00-8000-000000000001\u201D",
    'Internal error: Invalid session identifier "2f8f4712-1234-4a00-8000-000000000001"',
  ];
  for (const message of messages) {
    assert.equal(isRetryablePromptError({ code: -32603, message }), false, message);
  }

  const payloads = [
    { code: -32001, message: "Internal error" },
    { code: -32603, message: "Internal error", data: "Session not found" },
    { code: -32603, message: "Internal error", data: { details: "Session not found" } },
    {
      code: -32603,
      message: "Internal error",
      data: { details: 'Invalid session identifier "2f8f4712-1234-4a00-8000-000000000001"' },
    },
    { code: -32603, message: "Unknown session: false", data: { sessionId: "false" } },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "FALSE", details: "Session not found: FALSE" },
    },
    { code: -32603, message: "Unknown session: null", data: { sessionId: "null" } },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "false", message: "Session false not found" },
    },
    { code: -32603, message: "Session not found: false.", data: { sessionId: "false" } },
    Object.assign(new Error("Unknown session: false"), {
      error: { code: -32603, message: "Internal error", data: { sessionId: "false" } },
    }),
  ];
  for (const error of payloads) {
    assert.equal(isRetryablePromptError(error), false);
  }
});

test("isRetryablePromptError keeps transient -32603 retryable for subsystem and negated session errors", () => {
  const messages = [
    "Session store-v2 not found: HTTP 503",
    "Session store-v2 not found",
    "Session id: header not found: HTTP 503",
    "Session id: header not found",
    "Unknown session state: HTTP 503 from session store",
    "Session state not found in cache: HTTP 503",
    "Invalid session id cache: HTTP 503",
    "No such session store: HTTP 503",
    "Not a session not found error: HTTP 503",
    "Session not found: false / upstream HTTP 503",
    "Session not found: false; upstream HTTP 503",
    "Unknown session: false; upstream HTTP 503",
    "Unknown session: false",
    "Session not found: false",
    "Session not found: none",
    "Session not found: null",
    "Session not found: n/a",
    "Invalid session id: false; HTTP 503",
    'Invalid session identifier "2f8f4712-1234-4a00-8000-000000000001": HTTP 503',
    'Invalid session identifier "2f8f4712-1234-4a00-8000-000000000001" while contacting backend',
    'Invalid session identifier "false"',
    "Session not found: FALSE",
    "Resource not found",
  ];
  for (const message of messages) {
    assert.equal(isRetryablePromptError({ code: -32603, message }), true, message);
    assert.equal(
      isRetryablePromptError({
        code: -32603,
        message: "Internal error",
        data: { details: message },
      }),
      true,
      `details: ${message}`,
    );
  }

  const withSessionId = [
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "sess-123", details: "Session store-v2 not found: HTTP 503" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "sess-123", details: "Session id: header not found: HTTP 503" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "false", details: "Session not found: false / upstream HTTP 503" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "sess-123", details: "Session not found: false" },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "FALSE", details: "Session not found: false", status: 503 },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "FALSE", details: 'Session not found: "false"', status: 503 },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "FALSE", details: "Session false not found", status: 503 },
    },
    {
      code: -32603,
      message: "Internal error",
      data: { sessionId: "FALSE", details: 'Session "false" not found', status: 503 },
    },
  ];
  for (const error of withSessionId) {
    assert.equal(isRetryablePromptError(error), true);
  }
});

test("isRetryablePromptError honors meta.acp precedence over nested error and outer message", () => {
  const nonRetryable = [
    {
      error: { code: -32603, message: "Internal error" },
      acp: { code: -32000, message: "Failed", data: { methodId: "token" } },
    },
    {
      error: { code: -32603, message: "Internal error" },
      acp: { code: -32603, message: "Internal error", data: { details: "Session not found" } },
    },
  ];
  for (const error of nonRetryable) {
    assert.equal(isRetryablePromptError(error), false);
  }

  const retryable = [
    {
      error: { code: -32002, message: "Resource not found" },
      acp: { code: -32603, message: "Internal error: upstream 503" },
    },
    {
      error: { code: -32000, message: "Authentication required" },
      acp: { code: -32603, message: "Internal error: upstream 503" },
    },
    Object.assign(new Error("Authentication required"), {
      acp: { code: -32603, message: "Internal error: upstream 503" },
    }),
    Object.assign(new Error("Session not found"), {
      acp: { code: -32603, message: "Internal error: upstream 503" },
    }),
  ];
  for (const error of retryable) {
    assert.equal(isRetryablePromptError(error), true);
  }
});
