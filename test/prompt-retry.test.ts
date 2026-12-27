import assert from "node:assert/strict";
import test from "node:test";
import { isRetryablePromptError } from "../src/acp/error-normalization.js";
import {
  AuthPolicyError,
  PermissionDeniedError,
  PermissionPromptUnavailableError,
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
      acp: { code: -32603, message: "Internal error" },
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
  assert.equal(
    isRetryablePromptError({
      code: -32603,
      message: "Internal error",
      data: { message: 'Session "abc" not found' },
    }),
    false,
  );
  const wrapped = Object.assign(new Error("prompt failed"), {
    error: { code: -32603, message: "Unknown session" },
  });
  assert.equal(isRetryablePromptError(wrapped), false);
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
