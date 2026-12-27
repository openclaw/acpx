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
  if (!acp || (acp.code !== -32603 && acp.code !== -32700)) {
    // Non-ACP errors and non-retryable ACP codes are not retried at the prompt level.
    return false;
  }

  return !isNonRetryableAcpPayload(acp, meta.acp ? undefined : asRecord(error)?.message);
}

const LEGACY_AUTH_REQUIRED_PATTERN =
  /^(?:internal error:\s*)?(?:(?:re-?)?(?:o?auth(?:entication|orization)?|login)|credentials?|token) required(?:\.?|:\s*(.+))$/;
const UNCONDITIONAL_NEGATED_AUTH_VALUE_PATTERN =
  /^["'`]?(?:false|off|n\/a|optional|unneeded|unnecessary|not (?:required|needed|applicable|true|enabled))["'`]?(?![a-z0-9_/-])/;
const CONTEXTUAL_NEGATED_AUTH_VALUE_PATTERN =
  /^["'`]?(?:no|none|0|disabled|unknown|skipped)["'`]?(?:$|[,;:.!?)\]}]| +[/|\-([]|[([]| +(?:(?:for|on|in|at|by|per|due|when|if|while|where|unless|during|under|because|since|across|outside|here|everywhere)(?![a-z0-9_-])|[a-z_][a-z0-9_.-]*=))/;
const MISSING_SESSION_HEAD_PATTERN =
  /^(?:internal error:\s*)?(?:unknown session(?: id(?:entifier)?)?|session not found|no such session|session does(?: not|n't) exist|session expired|invalid session id(?:entifier)?)(?:\.?|(:\s*|\s+)(.+))$/i;
const INFIX_MISSING_SESSION_PATTERN =
  /^(?:internal error:\s*)?session(?: id)?:?\s+(.+?)\s+(?:not found|does(?: not|n't) exist|expired)\.?$/i;
const WRAPPED_TOKEN_PATTERN = /^("[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|<[^<>\r\n]+>)$/;
const UNQUOTED_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/i;
const NEGATED_SESSION_TOKEN_PATTERN = /^(?:false|no|0|off|disabled|none|null|n\/a|unknown)$/i;

function normalizeDiagnosticText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\S\r\n]+/g, " ")
    .trim()
    .toLowerCase();
  return text.length > 0 ? text : undefined;
}

function normalizeCasePreservingDiagnosticText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\S\r\n]+/g, " ")
    .trim();
  return text.length > 0 ? text : undefined;
}

function readSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isNegatedAuthDetail(detail: string): boolean {
  return (
    UNCONDITIONAL_NEGATED_AUTH_VALUE_PATTERN.test(detail) ||
    CONTEXTUAL_NEGATED_AUTH_VALUE_PATTERN.test(detail)
  );
}

function isLegacyAuthRequiredMessage(value: unknown): boolean {
  const text = normalizeDiagnosticText(value);
  const match = text ? LEGACY_AUTH_REQUIRED_PATTERN.exec(text) : null;
  return Boolean(match && (!match[1] || !isNegatedAuthDetail(match[1])));
}

function matchesEchoedSessionId(raw: string, sessionId: string | undefined): boolean {
  if (!sessionId) {
    return false;
  }
  const candidate = raw.endsWith(".") && raw !== sessionId ? raw.slice(0, -1) : raw;
  const unquoted = WRAPPED_TOKEN_PATTERN.test(candidate) ? candidate.slice(1, -1) : candidate;
  return candidate === sessionId || unquoted === sessionId;
}

function isWrappedSessionToken(raw: string): boolean {
  const token = raw.replace(/\.$/, "");
  if (!WRAPPED_TOKEN_PATTERN.test(token)) {
    return false;
  }
  const unwrapped = token.slice(1, -1);
  return !/\s/.test(unwrapped) && !NEGATED_SESSION_TOKEN_PATTERN.test(unwrapped);
}

function isUnconfirmedSessionToken(raw: string): boolean {
  if (isWrappedSessionToken(raw)) {
    return true;
  }
  const token = raw.replace(/\.$/, "");
  return UNQUOTED_SESSION_ID_PATTERN.test(token) && !NEGATED_SESSION_TOKEN_PATTERN.test(token);
}

function isMissingSessionHeadMatch(text: string, sessionId: string | undefined): boolean {
  const match = MISSING_SESSION_HEAD_PATTERN.exec(text);
  if (!match) {
    return false;
  }
  if (!match[2]) {
    return true;
  }
  return (
    matchesEchoedSessionId(match[2], sessionId) ||
    (match[1].startsWith(":")
      ? isUnconfirmedSessionToken(match[2])
      : isWrappedSessionToken(match[2]))
  );
}

function isLegacyMissingSessionMessage(value: unknown, sessionId: string | undefined): boolean {
  const text = normalizeCasePreservingDiagnosticText(value);
  if (!text) {
    return false;
  }
  if (isMissingSessionHeadMatch(text, sessionId)) {
    return true;
  }
  const infix = INFIX_MISSING_SESSION_PATTERN.exec(text);
  return Boolean(
    infix && (matchesEchoedSessionId(infix[1], sessionId) || isWrappedSessionToken(infix[1])),
  );
}

function isNonRetryableAcpPayload(acp: OutputErrorAcpPayload, outerMessage?: unknown): boolean {
  const data = asRecord(acp.data);
  const fields = [acp.message, acp.data, data?.message, data?.details, outerMessage];
  const authRequired =
    data && typeof data.authRequired === "boolean"
      ? data.authRequired
      : fields.some((value) => isLegacyAuthRequiredMessage(value));
  if (authRequired) {
    return true;
  }
  const sessionId = readSessionId(data?.sessionId);
  return fields.some((value) => isLegacyMissingSessionMessage(value, sessionId));
}

function isNonRetryablePromptError(error: unknown, meta: ErrorMeta): boolean {
  return (
    meta.retryable === false ||
    error instanceof AuthPolicyError ||
    meta.detailCode === "AUTH_REQUIRED" ||
    isNonRetryableErrorKind(error)
  );
}

function isNonRetryableErrorKind(error: unknown): boolean {
  return (
    error instanceof PermissionDeniedError ||
    error instanceof PermissionPromptUnavailableError ||
    error instanceof SessionNotFoundError ||
    error instanceof SessionResolutionError ||
    isTimeoutLike(error) ||
    isNoSessionLike(error) ||
    isUsageLike(error)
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
