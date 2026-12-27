import {
  AuthPolicyError,
  PermissionDeniedError,
  PermissionPromptUnavailableError,
  SessionNotFoundError,
  SessionResolutionError,
} from "../errors.js";
import {
  EXIT_CODES,
  OUTPUT_ERROR_CODES,
  OUTPUT_ERROR_ORIGINS,
  type ExitCode,
  type OutputErrorAcpPayload,
  type OutputErrorCode,
  type OutputErrorOrigin,
} from "../types.js";
import {
  extractAcpError,
  formatUnknownErrorMessage,
  isAcpResourceNotFoundError,
} from "./error-shapes.js";

const AUTH_REQUIRED_ACP_CODES = new Set([-32000]);

type ErrorMeta = {
  outputCode?: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
};

export type NormalizedOutputError = {
  code: OutputErrorCode;
  message: string;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
};

export type NormalizeOutputErrorOptions = {
  defaultCode?: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isAuthRequiredMessage(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.toLowerCase();
  return [
    "auth required",
    "authentication required",
    "authorization required",
    "credential required",
    "credentials required",
    "token required",
    "login required",
  ].some((needle) => normalized.includes(needle));
}

function isAcpAuthRequiredPayload(acp: OutputErrorAcpPayload | undefined): boolean {
  if (!acp) {
    return false;
  }
  if (!AUTH_REQUIRED_ACP_CODES.has(acp.code)) {
    return false;
  }
  if (isAuthRequiredMessage(acp.message)) {
    return true;
  }

  const data = asRecord(acp.data);
  if (!data) {
    return false;
  }

  return hasAuthRequiredData(data);
}

function hasAuthRequiredData(data: Record<string, unknown>): boolean {
  return (
    data.authRequired === true || hasNonEmptyString(data.methodId) || hasNonEmptyArray(data.methods)
  );
}

const AFFIRMATIVE_AUTH_REQUIRED_PATTERN =
  /(?<!\b(?:no|not|never|without)\s+(?:\w+\s+)?)(?<!\b(?:no|non)-)\b(?:(?:o|re-?)?auth|(?:re-?)?authentication|authorization|credentials?|token|login)\s+required\b(?!\s*[:=]\s*(?:false|no|none|0|disabled|off)[ \t]*(?:[,;.)\]}\r\n]|$))/i;

const MISSING_SESSION_MESSAGE_PATTERN =
  /\b(?:session\s+(?:not\s+found|does\s+not\s+exist|["'a-z0-9_.:-]+\s+(?:not\s+found|does\s+not\s+exist))|unknown\s+session|no\s+such\s+session|invalid\s+session\s+identifier)\b/i;

function isAffirmativeAuthRequiredMessage(value: unknown): boolean {
  return (
    typeof value === "string" && value.length > 0 && AFFIRMATIVE_AUTH_REQUIRED_PATTERN.test(value)
  );
}

function isMissingSessionMessage(value: unknown): boolean {
  return (
    typeof value === "string" && value.length > 0 && MISSING_SESSION_MESSAGE_PATTERN.test(value)
  );
}

function readAcpPrimaryTextFields(acp: OutputErrorAcpPayload): readonly unknown[] {
  const data = asRecord(acp.data);
  return [acp.message, acp.data, data?.message, data?.details];
}

function isAuthRequiredAcpContent(acp: OutputErrorAcpPayload, outerMessage?: unknown): boolean {
  const data = asRecord(acp.data);
  if (data && typeof data.authRequired === "boolean") {
    return data.authRequired;
  }

  return (
    readAcpPrimaryTextFields(acp).some((value) => isAffirmativeAuthRequiredMessage(value)) ||
    isAffirmativeAuthRequiredMessage(outerMessage)
  );
}

function isMissingSessionAcpPayload(acp: OutputErrorAcpPayload): boolean {
  if (acp.code === -32001 || acp.code === -32002) {
    return true;
  }

  return readAcpPrimaryTextFields(acp).some((value) => isMissingSessionMessage(value));
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasNonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}

function isOutputErrorCode(value: unknown): value is OutputErrorCode {
  return typeof value === "string" && OUTPUT_ERROR_CODES.includes(value as OutputErrorCode);
}

function isOutputErrorOrigin(value: unknown): value is OutputErrorOrigin {
  return typeof value === "string" && OUTPUT_ERROR_ORIGINS.includes(value as OutputErrorOrigin);
}

function readOutputErrorMeta(error: unknown): ErrorMeta {
  const record = asRecord(error);
  if (!record) {
    return {};
  }

  const outputCode = isOutputErrorCode(record.outputCode) ? record.outputCode : undefined;
  const detailCode =
    typeof record.detailCode === "string" && record.detailCode.trim().length > 0
      ? record.detailCode
      : undefined;
  const origin = isOutputErrorOrigin(record.origin) ? record.origin : undefined;
  const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;

  const acp = extractAcpError(record.acp);
  return {
    outputCode,
    detailCode,
    origin,
    retryable,
    acp,
  };
}

function isTimeoutLike(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function isNoSessionLike(error: unknown): boolean {
  return error instanceof Error && error.name === "NoSessionError";
}

// Local lookup messages echo user-chosen session names and ids, so their text must not
// decide the exit code.
function isSessionNotFoundLike(error: unknown): boolean {
  return !(error instanceof SessionResolutionError) && isAcpResourceNotFoundError(error);
}

function isUsageLike(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === "CommanderError" ||
    error.name === "InvalidArgumentError" ||
    asRecord(error)?.code === "commander.invalidArgument"
  );
}

export function formatErrorMessage(error: unknown): string {
  return formatUnknownErrorMessage(error);
}

export { extractAcpError, isAcpResourceNotFoundError };

function mapErrorCode(error: unknown): OutputErrorCode | undefined {
  if (error instanceof PermissionPromptUnavailableError) {
    return "PERMISSION_PROMPT_UNAVAILABLE";
  }
  if (error instanceof PermissionDeniedError) {
    return "PERMISSION_DENIED";
  }
  if (isTimeoutLike(error)) {
    return "TIMEOUT";
  }
  if (isNoSessionLike(error) || isSessionNotFoundLike(error)) {
    return "NO_SESSION";
  }
  if (isUsageLike(error)) {
    return "USAGE";
  }
  return undefined;
}

export function normalizeOutputError(
  error: unknown,
  options: NormalizeOutputErrorOptions = {},
): NormalizedOutputError {
  const meta = readOutputErrorMeta(error);
  const code = resolveOutputErrorCode(error, options, meta);
  const acp = options.acp ?? meta.acp ?? extractAcpError(error);
  return {
    code,
    message: formatErrorMessage(error),
    detailCode: resolveDetailCode(error, acp, options, meta),
    origin: meta.origin ?? options.origin,
    retryable: meta.retryable ?? options.retryable,
    acp,
  };
}

function resolveOutputErrorCode(
  error: unknown,
  options: NormalizeOutputErrorOptions,
  meta: ErrorMeta,
): OutputErrorCode {
  const code = meta.outputCode ?? mapErrorCode(error) ?? options.defaultCode ?? "RUNTIME";
  if (code === "RUNTIME" && isSessionNotFoundLike(error)) {
    return "NO_SESSION";
  }
  return code;
}

function resolveDetailCode(
  error: unknown,
  acp: OutputErrorAcpPayload | undefined,
  options: NormalizeOutputErrorOptions,
  meta: ErrorMeta,
): string | undefined {
  return (
    meta.detailCode ??
    options.detailCode ??
    (error instanceof AuthPolicyError || isAcpAuthRequiredPayload(acp)
      ? "AUTH_REQUIRED"
      : undefined)
  );
}

/**
 * Returns true when an error from `client.prompt()` looks transient and
 * can reasonably be retried (e.g. model-API 400/500, network hiccups that
 * surface as ACP internal errors).
 *
 * Errors that are definitively non-recoverable (auth, missing session,
 * invalid params, timeout, permission) return false.
 */
export function isRetryablePromptError(error: unknown): boolean {
  const meta = readOutputErrorMeta(error);
  if (isNonRetryablePromptError(error, meta)) {
    return false;
  }

  const acp = meta.acp ?? extractAcpError(error);
  if (!acp || isNonRetryableAcpPayload(error, acp)) {
    // Non-ACP errors (e.g. process crash) and non-recoverable ACP payloads
    // are not retried at the prompt level.
    return false;
  }

  // ACP internal errors (-32603) typically wrap model-API failures → retryable.
  // Parse errors (-32700) can also be transient.
  return acp.code === -32603 || acp.code === -32700;
}

function isNonRetryableAcpPayload(error: unknown, acp: OutputErrorAcpPayload): boolean {
  return isAuthRequiredAcpContent(acp, asRecord(error)?.message) || isMissingSessionAcpPayload(acp);
}

function isAuthRequiredError(error: unknown, meta: ErrorMeta): boolean {
  return error instanceof AuthPolicyError || meta.detailCode === "AUTH_REQUIRED";
}

function isNonRetryableSessionError(error: unknown): boolean {
  return (
    error instanceof SessionNotFoundError ||
    error instanceof SessionResolutionError ||
    isNoSessionLike(error)
  );
}

function isNonRetryableErrorKind(error: unknown): boolean {
  return (
    error instanceof PermissionDeniedError ||
    error instanceof PermissionPromptUnavailableError ||
    isTimeoutLike(error) ||
    isNonRetryableSessionError(error) ||
    isUsageLike(error)
  );
}

function isNonRetryablePromptError(error: unknown, meta: ErrorMeta): boolean {
  return (
    meta.retryable === false || isAuthRequiredError(error, meta) || isNonRetryableErrorKind(error)
  );
}

export function exitCodeForOutputErrorCode(code: OutputErrorCode): ExitCode {
  switch (code) {
    case "USAGE":
      return EXIT_CODES.USAGE;
    case "TIMEOUT":
      return EXIT_CODES.TIMEOUT;
    case "NO_SESSION":
      return EXIT_CODES.NO_SESSION;
    case "PERMISSION_DENIED":
    case "PERMISSION_PROMPT_UNAVAILABLE":
      return EXIT_CODES.PERMISSION_DENIED;
    case "RUNTIME":
    default:
      return EXIT_CODES.ERROR;
  }
}
