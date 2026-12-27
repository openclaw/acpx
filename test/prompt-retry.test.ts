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
      message: "auth required: none; upstream 503",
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
