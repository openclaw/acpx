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

test("isRetryablePromptError returns true for transient upstream -32603 error", () => {
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error: upstream 503",
      data: { details: "upstream 503", authRequired: false },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { methodId: "session/prompt", details: "upstream 503" },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { methods: ["POST"] },
    }),
    true,
  );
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

test("isRetryablePromptError returns false for AuthPolicyError", () => {
  assert.equal(isRetryablePromptError(new AuthPolicyError("missing credentials")), false);
  assert.equal(
    isRetryablePromptError(
      new AuthPolicyError("missing credentials", {
        acp: { code: -32603, message: "Internal error" },
      }),
    ),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      detailCode: "AUTH_REQUIRED",
      acp: { code: -32603, message: "Internal error", data: { authRequired: false } },
    }),
    false,
  );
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
  assert.equal(isRetryablePromptError({ code: -32603, message: "auth required" }), false);
  assert.equal(isRetryablePromptError({ code: -32603, message: "Authentication required" }), false);
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-authentication required",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-auth required",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-authorization required",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-login required",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Authentication required: no credentials were supplied",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-authentication required: no credentials were supplied",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { details: "Authentication required: none of the provided tokens matched" },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { message: "Authentication required" },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { details: "Login required" },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: "Token required",
    }),
    false,
  );
  const wrapped = Object.assign(new Error("Authentication required"), {
    error: { code: -32603, message: "Internal error" },
  });
  assert.equal(isRetryablePromptError(wrapped), false);
});

test("isRetryablePromptError returns false for authRequired flag in -32603 error", () => {
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { authRequired: true },
    }),
    false,
  );
});

test("isRetryablePromptError returns false for missing-session errors in -32603", () => {
  assert.equal(isRetryablePromptError({ code: -32603, message: "Session not found" }), false);
  assert.equal(isRetryablePromptError({ code: -32603, message: "No such session" }), false);
  assert.equal(isRetryablePromptError({ code: -32603, message: "Session does not exist" }), false);
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: "Session not found",
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { message: 'Session "abc" not found' },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { details: "Session not found" },
    }),
    false,
  );
  const wrapped = Object.assign(new Error("prompt failed"), {
    error: { code: -32603, message: "Unknown session" },
  });
  assert.equal(isRetryablePromptError(wrapped), false);
  assert.equal(isRetryablePromptError(new SessionNotFoundError("abc")), false);
});

test("isRetryablePromptError returns false for SessionResolutionError wrapping -32603", () => {
  assert.equal(
    isRetryablePromptError(
      new SessionResolutionError('No named session "plain" for cwd /work and agent codex', {
        cause: { code: -32603, message: "Session not found" },
      }),
    ),
    false,
  );
  assert.equal(
    isRetryablePromptError(
      new SessionResolutionError('No named session "plain" for cwd /work and agent codex', {
        acp: { code: -32603, message: "Internal error" },
      }),
    ),
    false,
  );
});

test("isRetryablePromptError keeps transient -32603 retryable when auth is negated or false", () => {
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        authRequired: false,
        message: "No authentication required",
        details: "upstream HTTP 503",
      },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        message: "No authentication required",
        details: "upstream HTTP 503",
      },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No authentication required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        message: "No re-authentication required",
        details: "upstream HTTP 503",
      },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No re-authentication required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Re-authentication not required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No re-auth required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No re-authorization required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No re-login required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "No further re-authentication required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "re-authentication required: false",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "re-authentication required: no, upstream 503",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "re-auth required: false; upstream HTTP 503",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "no-re-authentication required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Authentication not required",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Authentication not required; upstream HTTP 503",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required: false",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required: no",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required: no, upstream 503",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required=0",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required: disabled",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "auth required: off",
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { details: "auth required: false; upstream HTTP 503" },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("No authentication required"), {
        error: { code: -32603, message: "Internal error" },
      }),
    ),
    true,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("Authentication required"), {
        acp: {
          code: -32603,
          message: "Internal error",
          data: { authRequired: false, details: "upstream HTTP 503" },
        },
      }),
    ),
    true,
  );
});

test("isRetryablePromptError ignores incidental resource-not-found metadata in transient -32603", () => {
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        status: 503,
        details: "upstream unavailable",
        previousError: "Resource not found",
      },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        status: 503,
        details: "upstream unavailable",
        previousError: "Session not found",
      },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: {
        status: 503,
        details: "Resource not found",
      },
    }),
    true,
  );
});

test("isRetryablePromptError honors meta.acp precedence over nested error payload", () => {
  assert.equal(
    isRetryablePromptError({
      error: { code: -32603, message: "Internal error" },
      acp: { code: -32000, message: "Failed", data: { methodId: "token" } },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      error: { code: -32603, message: "Internal error" },
      acp: { code: -32603, message: "Internal error", data: { details: "Session not found" } },
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError({
      error: { code: -32002, message: "Resource not found" },
      acp: { code: -32603, message: "Internal error: upstream 503" },
    }),
    true,
  );
  assert.equal(
    isRetryablePromptError({
      error: { code: -32000, message: "Authentication required" },
      acp: { code: -32603, message: "Internal error: upstream 503" },
    }),
    true,
  );
});

test("isRetryablePromptError returns false when retryable metadata is false", () => {
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      retryable: false,
    }),
    false,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("prompt failed"), {
        retryable: false,
        acp: { code: -32603, message: "Internal error" },
      }),
    ),
    false,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("prompt failed"), {
        retryable: false,
        error: { code: -32603, message: "Internal error" },
      }),
    ),
    false,
  );
});

test("isRetryablePromptError treats affirmative auth messages across Unicode and explanations as non-retryable", () => {
  const messages = [
    "auth required",
    "authentication required",
    "authorization required",
    "credential required",
    "credentials required",
    "token required",
    "login required",
    "oauth required",
    "re-authentication required",
    "re-auth required",
    "re-authorization required",
    "re-login required",
    "re\u2011authentication required",
    "re\u2013authentication required",
    "re\u2014authentication required",
    "re\u00ADauthentication required",
    "Unauthorized\u2014Authentication required",
    "Unauthorized \u2013 Authentication required",
    "401\u2014Re-authentication required",
    "No credentials\u2014Authentication required",
    "No credentials/auth required",
    "No credentials / auth required",
    "Not authorized/login required",
    "No credentials -- authentication required",
    "Authentication required: no credentials were supplied",
    "Authentication required: no/expired credentials",
    "Login required: no/invalid token",
    "Authentication required: none of the provided tokens matched",
    "Login required (no active session)",
    "Authentication required (no/expired token)",
    "Authentication required: 0 valid credentials found",
    "Authentication required: disabled account",
    "Authentication required: disabled for this tenant",
    "Authentication required: off-network token rejected",
    "Authentication required: no-token",
    "Authentication required: not logged in",
    "Authentication required: not authenticated",
    "Token required: not set",
    "Credentials required: not set",
    "OAuth token required (not set)",
    "Token required: none",
    "Token required: null",
    "No credentials supplied: authentication required",
    "Not logged in - login required",
    "No active session (login required)",
    "Upstream check: no\nAuthentication required",
    "auth required: false; re-authentication required",
  ];

  for (const message of messages) {
    assert.equal(
      isRetryablePromptError({ code: -32603, message }),
      false,
      `expected non-retryable for auth message: ${JSON.stringify(message)}`,
    );
  }
});

test("isRetryablePromptError keeps transient -32603 retryable across Unicode and structured auth negations", () => {
  const messages = [
    "No authentication required",
    "No re-authentication required",
    "No re\u2011authentication required",
    "No re\u2013authentication required",
    "No re\u2014authentication required",
    "No re\u2012authentication required",
    "No re\u2010authentication required",
    "No re\u2212authentication required",
    "No re\uFF0Dauthentication required",
    "No re\u00ADauthentication required",
    "No re\u200Bauthentication required",
    "No\u00A0re\u2011authentication\u2009required",
    "No authentication required\u2014upstream HTTP 503",
    "No further re-authentication required",
    "No further user authentication required",
    "No auth or login required",
    "No OAuth/API token required",
    "No SSO/login required",
    "Neither auth nor login required",
    "Non-authentication required",
    "Non\u2011authentication required",
    "Non authentication required",
    "No-auth required",
    "No-re-authentication required",
    "Without authentication required",
    "Never authentication required",
    "Endpoint doesn't have authentication required",
    "Cannot confirm authentication required",
    "`no authentication required`",
    "No `re-authentication required`",
    "Authentication not required",
    "Re-authentication not required",
    "Re\u2011authentication not required",
    "Auth is not required",
    "Auth isn't required",
    "Login is no longer required",
    "Auth not needed / not required",
    "auth required: false",
    "auth required\uFF1Afalse",
    "auth required: false: upstream HTTP 503",
    "auth required: false / upstream HTTP 503",
    "auth required: N/A: HTTP 503",
    "`auth required`: false",
    "auth required: not true; HTTP 503",
    "auth required is not enabled; HTTP 503",
    "Auth required: not applicable for public endpoint (HTTP 503)",
    "Auth required is false for public routes (HTTP 503)",
    "auth required: no",
    "auth required: no, upstream 503",
    "auth required: no\nupstream 503",
    "auth required=0",
    "auth required: disabled",
    "auth required: off",
    "auth required: n/a",
    "auth required: not required",
    "auth required: false (upstream 503)",
    "auth required: false - upstream 503",
    "auth required: false -- upstream 503",
    "auth required=false status=503",
    '{"auth required": false, "status": 503}',
    'auth required: "false"',
    "auth required (false)",
    "auth required (no)",
    "auth required (no, retryable 503)",
    "auth required is false",
    "re-authentication required: false",
    "re\u2011authentication required: false",
    "No authentication required; re-authentication required: false",
  ];

  for (const message of messages) {
    assert.equal(
      isRetryablePromptError({ code: -32603, message }),
      true,
      `expected retryable for negated auth message: ${JSON.stringify(message)}`,
    );
  }
});

test("isRetryablePromptError treats canonical missing-session messages as non-retryable", () => {
  const messages = [
    "Session not found",
    "Session was not found",
    "Session: not found",
    "Session: sess-123 not found",
    'Session: "abc" not found',
    "Session id not found",
    "Session id: abc not found",
    "Session id: sess-123 not found",
    'Session id "abc" not found',
    'Session "abc" not found',
    'Session "abc": not found',
    "Session 'abc' not found",
    "Session \u201Cabc\u201D not found",
    "Session <sess-123> not found",
    "Session <abc> not found",
    "Session (sess-123) not found",
    "Session [sess-123] not found",
    "Session abc-123 not found",
    "Session abc\u2011123 not found",
    "Session sess\u2013123 not found",
    "Session 550e8400-e29b-41d4-a716-446655440000 not found",
    "Session sess_01 not found",
    "No such session",
    "No such session.",
    "No such session: sess-123",
    "No such session sess-123",
    "No such session <sess-123>",
    "No such session id sess-123",
    "No such session id: abc",
    "No such session exists",
    "No such session in store",
    "Session does not exist",
    "Session doesn't exist",
    "Session doesn\u2019t exist",
    'Session "abc" does not exist',
    "Session abc-123 does not exist",
    "Unknown session",
    "Unknown session.",
    "Unknown session: sess-123",
    "Unknown session: 0",
    "Unknown session: null",
    "Unknown session sess-123",
    "Unknown session (sess-123)",
    "Unknown session <sess-123>",
    'Unknown session "sess-123"',
    "Unknown session 'sess-123'",
    "Unknown session \u2014 sess-123",
    "Unknown session\u2014sess-123",
    "Unknown session \u2013 sess-123",
    "Unknown session id: sess-123",
    "Unknown session id: abc",
    "Unknown session id sess-123",
    "Unknown session in workspace",
    "Unknown session for prompt",
    "Unknown session on server",
    "Cannot prompt unknown session: sess-123",
    "Invalid session id",
    "Invalid session ID: sess-123",
    "Invalid session id: not set",
    "Invalid session id: null",
    "Invalid session identifier",
    "Invalid session identifier: sess-123",
  ];

  for (const message of messages) {
    assert.equal(
      isRetryablePromptError({ code: -32603, message }),
      false,
      `expected non-retryable for missing session message: ${JSON.stringify(message)}`,
    );
  }

  assert.equal(isRetryablePromptError({ code: -32001, message: "Internal error" }), false);
  assert.equal(isRetryablePromptError({ code: -32002, message: "Internal error" }), false);
});

test("isRetryablePromptError keeps transient -32603 retryable for non-missing and negated session diagnostics", () => {
  const messages = [
    "Unknown session state: HTTP 503 from session store",
    "Unknown session status: upstream 503",
    "Unknown session mode: upstream 503",
    "Unknown session error: upstream 503",
    "Unknown session response: gateway timeout",
    "Unknown session-state: HTTP 503",
    "Unknown session\u2011state: HTTP 503",
    "Unknown session in-memory state: HTTP 503",
    "Unknown session on-disk store: HTTP 503",
    "Unknown session (v2) state: HTTP 503",
    "Unknown session [cached] state: HTTP 503",
    "Unknown session id lookup: HTTP 503",
    "Unknown session id backend: HTTP 503",
    "Unknown session id format: HTTP 503",
    "Unknown session id error: HTTP 503",
    "Session state not found in cache: HTTP 503",
    "Session: state not found: HTTP 503",
    "Session (cached) not found: HTTP 503",
    "Session [cache] not found: HTTP 503",
    "Session store not found: HTTP 503",
    "Session cache not found: HTTP 503",
    "Session state does not exist in cache: HTTP 503",
    "Session state-store not found: HTTP 503",
    "Session state_cache not found: HTTP 503",
    "Session config.json not found: HTTP 503",
    "Session id lookup not found: HTTP 503",
    "Session id header not found: HTTP 503",
    "No such session state: HTTP 503",
    "No such session mode: upstream 503",
    "No such session store: HTTP 503",
    "No such session in-memory cache: HTTP 503",
    "Invalid session id state: HTTP 503",
    "Invalid session id response: HTTP 503",
    "Invalid session id cache: HTTP 503",
    "Invalid session id-cache: HTTP 503",
    "Not a session not found error: HTTP 503",
    "Not an unknown session error: HTTP 503",
    "Not an invalid session id error: HTTP 503",
    "Session not found: false; upstream HTTP 503",
    "Session not found: false / upstream HTTP 503",
    "Unknown session: false; upstream HTTP 503",
    "Invalid session id: false; HTTP 503",
    "Resource not found",
  ];

  for (const message of messages) {
    assert.equal(
      isRetryablePromptError({ code: -32603, message }),
      true,
      `expected retryable for non-missing session message: ${JSON.stringify(message)}`,
    );
  }
});

test("isRetryablePromptError applies outerMessage symmetrically and prefers explicit meta.acp", () => {
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("Session not found"), {
        error: { code: -32603, message: "Internal error" },
      }),
    ),
    false,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("Unknown session state: HTTP 503"), {
        error: { code: -32603, message: "Internal error" },
      }),
    ),
    true,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("Authentication required"), {
        acp: { code: -32603, message: "Internal error: upstream 503" },
      }),
    ),
    true,
  );
  assert.equal(
    isRetryablePromptError(
      Object.assign(new Error("Session not found"), {
        acp: { code: -32603, message: "Internal error: upstream 503" },
      }),
    ),
    true,
  );
});

test("isRetryablePromptError handles repeated negated auth clauses in linear time", () => {
  const repeated = "no auth required; ".repeat(2000);
  const startMs = Date.now();
  assert.equal(isRetryablePromptError({ code: -32603, message: repeated }), true);
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: `${repeated}authentication required`,
    }),
    false,
  );
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 100, `expected linear-time evaluation (<100ms), took ${elapsedMs}ms`);
});
