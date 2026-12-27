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

const NEGATION_LOOKBACK_CHARS = 120;
const NEGATION_LOOKAHEAD_CHARS = 80;

const AUTH_REQUIRED_PHRASE_PATTERN =
  /(?<![a-z0-9_-])(?:re-?)?(?:auth|authentication|authorization|credentials?|token|login|oauth) required(?![a-z0-9_-])/g;

const AUTH_NEGATION_CLAUSE_SPLIT_PATTERN = /[.,;:!?()[\]{}\n|]| -+ | +\/ +/;

const AUTH_NEGATION_PREFIX_PATTERN =
  /(?:^|[\s"'`])(?:(?:no|not|never|without|neither|nor|non|isn't|doesn't|aren't|wasn't|weren't|won't|can't|cannot)(?: +(?!(?:and|but|so|yet|because|if|when|while|since|then)(?![a-z0-9_-]))[a-z0-9-]+(?:\/[a-z0-9-]+)?(?:'[a-z]+)?){0,2} +|(?:no|neither|without) +(?:sso|oauth|saml|oidc|mfa|2fa|auth|authentication|authorization|login)\/)["'`]?$/;

const AUTH_NEGATION_KEY_VALUE_SUFFIX_PATTERN =
  /^["'`]?(?: *[:=?] *| +-+ +| +is +)["'`]?(?:(?:false|n\/a|not +(?:required|needed|applicable|true|enabled))["'`]?(?= *(?:[,;:.)\]}|!?\n([]|$)| +-+(?: |$)| +\/ | +[a-z_][a-z0-9_.-]*=| +(?:for|on|in|to|when|if|and|but|so)(?![a-z0-9_-]))|(?:no|0|disabled|off)["'`]?(?= *(?:[,;:.)\]}|!?\n([]|$)| +-+(?: |$)| +\/ | +[a-z_][a-z0-9_.-]*=))/;

const AUTH_NEGATION_PAREN_SUFFIX_PATTERN =
  /^["'`]? *\( *["'`]?(?:(?:false|n\/a|not +(?:required|needed|applicable|true|enabled))["'`]?(?= *(?:[,;:.)\]}|!?\n]| +-+(?: |$)| +\/ | +(?:for|on|in|to|when|if|and|but|so)(?![a-z0-9_-])))|(?:no|0|disabled|off)["'`]?(?= *(?:[,;:.)\]}|!?\n]| +-+(?: |$)| +\/ )))/;

const MISSING_SESSION_NEGATION_PREFIX_PATTERN =
  /(?:^|[\s"'`])(?:not|isn't|is not|wasn't|was not|never)(?: +(?:a|an|the))? +["'`]?$/;

const MISSING_SESSION_NEGATION_KEY_VALUE_SUFFIX_PATTERN =
  /^["'`]?(?: *[:=?] *| +-+ +| +is +)["'`]?(?:(?:false|n\/a|not +(?:true|applicable|enabled))["'`]?(?= *(?:[,;:.)\]}|!?\n([]|$)| +-+(?: |$)| +\/ | +[a-z_][a-z0-9_.-]*=| +(?:for|on|in|to|when|if|and|but|so)(?![a-z0-9_-]))|(?:disabled|off)["'`]?(?= *(?:[,;:.)\]}|!?\n([]|$)| +-+(?: |$)| +\/ | +[a-z_][a-z0-9_.-]*=))/;

const MISSING_SESSION_NEGATION_PAREN_SUFFIX_PATTERN =
  /^["'`]? *\( *["'`]?(?:(?:false|n\/a|not +(?:true|applicable|enabled))["'`]?(?= *(?:[,;:.)\]}|!?\n]| +-+(?: |$)| +\/ | +(?:for|on|in|to|when|if|and|but|so)(?![a-z0-9_-])))|(?:disabled|off)["'`]?(?= *(?:[,;:.)\]}|!?\n]| +-+(?: |$)| +\/ )))/;

const MISSING_SESSION_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9_-])session(?: id(?:entifier)?)?:?(?: (?:"[^"\n\s]+"|'[^'\n\s]+'|`[^`\n\s]+`|<[^<>\n\s]+>|\([^()\n\s]*[0-9][^()\n\s]*\)|\[[^[\]\n\s]*[0-9][^[\]\n\s]*\]|(?=[a-z0-9#_.:-]*[0-9])[a-z0-9#][a-z0-9_.:-]*):?)? (?:(?:(?:was|is) )?not found|(?:does not|doesn't) exist)(?![a-z0-9_-])/g,
  /(?<![a-z0-9_-])session id(?:entifier)?: [a-z0-9#][a-z0-9_.:-]* (?:(?:(?:was|is) )?not found|(?:does not|doesn't) exist)(?![a-z0-9_-])/g,
  /(?<![a-z0-9_-])unknown session(?: id(?:entifier)?)?(?=$|\n| +(?:in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}=]|["'`]| +-+(?: |$)| +(?:"[^"\n\s]+"|'[^'\n\s]+'|`[^`\n\s]+`|<[^<>\n\s]+>|\([^()\n\s]*[0-9][^()\n\s]*\)|\[[^[\]\n\s]*[0-9][^[\]\n\s]*\]|(?=[a-z0-9#_.:-]*[0-9])[a-z0-9#][a-z0-9_.:-]*)(?=$|\n| +(?:in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}]|["'`]| +-+(?: |$)))/g,
  /(?<![a-z0-9_-])no such session(?: id(?:entifier)?)?(?=$|\n| +(?:exists|found|available|was|is|in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}=]|["'`]| +-+(?: |$)| +(?:"[^"\n\s]+"|'[^'\n\s]+'|`[^`\n\s]+`|<[^<>\n\s]+>|\([^()\n\s]*[0-9][^()\n\s]*\)|\[[^[\]\n\s]*[0-9][^[\]\n\s]*\]|(?=[a-z0-9#_.:-]*[0-9])[a-z0-9#][a-z0-9_.:-]*)(?=$|\n| +(?:exists|found|available|was|is|in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}]|["'`]| +-+(?: |$)))/g,
  /(?<![a-z0-9_-])invalid session id(?:entifier)?(?=$|\n| +(?:in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}=]|["'`]| +-+(?: |$)| +(?:"[^"\n\s]+"|'[^'\n\s]+'|`[^`\n\s]+`|<[^<>\n\s]+>|\([^()\n\s]*[0-9][^()\n\s]*\)|\[[^[\]\n\s]*[0-9][^[\]\n\s]*\]|(?=[a-z0-9#_.:-]*[0-9])[a-z0-9#][a-z0-9_.:-]*)(?=$|\n| +(?:in|on|for)(?![a-z0-9_-])| *[.,;:!?)\]}=]|["'`]| +-+(?: |$)))/g,
];

function normalizeDiagnosticText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(/[\u00AD\u200B-\u200D\u2060]/g, "")
    .replace(/(?<![a-z0-9_-])re[\u2013-\u2015](?=(?:auth|login|token|credential|oauth))/g, "re-")
    .replace(/[\u2014\u2015]/g, " - ")
    .replace(/[\p{Pd}\u2212]/gu, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

function readBoundedClauseBefore(normalized: string, matchStart: number): string {
  const windowStart = Math.max(0, matchStart - NEGATION_LOOKBACK_CHARS);
  const raw = normalized.slice(windowStart, matchStart);
  const safe = windowStart > 0 ? raw.replace(/^[^\s.,;:!?()[\]{}\n|]+/, "") : raw;
  return safe.split(AUTH_NEGATION_CLAUSE_SPLIT_PATTERN).at(-1) ?? "";
}

type NegationRules = {
  readonly prefix: RegExp;
  readonly keyValueSuffix: RegExp;
  readonly parenSuffix: RegExp;
};

const AUTH_NEGATION_RULES: NegationRules = {
  prefix: AUTH_NEGATION_PREFIX_PATTERN,
  keyValueSuffix: AUTH_NEGATION_KEY_VALUE_SUFFIX_PATTERN,
  parenSuffix: AUTH_NEGATION_PAREN_SUFFIX_PATTERN,
};

const MISSING_SESSION_NEGATION_RULES: NegationRules = {
  prefix: MISSING_SESSION_NEGATION_PREFIX_PATTERN,
  keyValueSuffix: MISSING_SESSION_NEGATION_KEY_VALUE_SUFFIX_PATTERN,
  parenSuffix: MISSING_SESSION_NEGATION_PAREN_SUFFIX_PATTERN,
};

function isNegatedMatch(
  normalized: string,
  matchStart: number,
  matchEnd: number,
  rules: NegationRules,
): boolean {
  if (rules.prefix.test(readBoundedClauseBefore(normalized, matchStart))) {
    return true;
  }
  const after = normalized.slice(matchEnd, matchEnd + NEGATION_LOOKAHEAD_CHARS);
  return rules.keyValueSuffix.test(after) || rules.parenSuffix.test(after);
}

function hasAffirmativePatternMatch(
  normalized: string,
  pattern: RegExp,
  rules: NegationRules,
): boolean {
  for (const match of normalized.matchAll(pattern)) {
    if (!isNegatedMatch(normalized, match.index, match.index + match[0].length, rules)) {
      return true;
    }
  }
  return false;
}

function isAffirmativeAuthRequiredMessage(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  return hasAffirmativePatternMatch(
    normalizeDiagnosticText(value),
    AUTH_REQUIRED_PHRASE_PATTERN,
    AUTH_NEGATION_RULES,
  );
}

function isMissingSessionMessage(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  const normalized = normalizeDiagnosticText(value);
  return MISSING_SESSION_PATTERNS.some((pattern) =>
    hasAffirmativePatternMatch(normalized, pattern, MISSING_SESSION_NEGATION_RULES),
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

function isMissingSessionAcpPayload(acp: OutputErrorAcpPayload, outerMessage?: unknown): boolean {
  if (acp.code === -32001 || acp.code === -32002) {
    return true;
  }

  return (
    readAcpPrimaryTextFields(acp).some((value) => isMissingSessionMessage(value)) ||
    isMissingSessionMessage(outerMessage)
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
  if (!acp || isNonRetryableAcpPayload(acp, readFallbackOuterMessage(error, meta))) {
    // Non-ACP errors (e.g. process crash) and non-recoverable ACP payloads
    // are not retried at the prompt level.
    return false;
  }

  // ACP internal errors (-32603) typically wrap model-API failures → retryable.
  // Parse errors (-32700) can also be transient.
  return acp.code === -32603 || acp.code === -32700;
}

function readFallbackOuterMessage(error: unknown, meta: ErrorMeta): unknown {
  return meta.acp ? undefined : asRecord(error)?.message;
}

function isNonRetryableAcpPayload(acp: OutputErrorAcpPayload, outerMessage?: unknown): boolean {
  return (
    isAuthRequiredAcpContent(acp, outerMessage) || isMissingSessionAcpPayload(acp, outerMessage)
  );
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
