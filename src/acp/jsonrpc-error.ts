import { isPreferenceReplayDetailCode } from "../errors.js";
import type { OutputErrorAcpPayload, OutputErrorCode, OutputErrorOrigin } from "../types.js";

export const OUTPUT_ERROR_JSONRPC_CODES: Record<OutputErrorCode, number> = {
  NO_SESSION: -32002,
  TIMEOUT: -32070,
  PERMISSION_DENIED: -32071,
  PERMISSION_PROMPT_UNAVAILABLE: -32072,
  EXEC_DISABLED: -32603,
  RUNTIME: -32603,
  USAGE: -32602,
};

type JsonRpcErrorObject = {
  code: number;
  message: string;
  data?: unknown;
};

export type BuildJsonRpcErrorParams = {
  id?: string | number | null;
  outputCode: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  message: string;
  retryable?: boolean;
  timestamp?: string;
  sessionId?: string;
  acp?: OutputErrorAcpPayload;
};

function hasValidAcpError(
  acp: OutputErrorAcpPayload | undefined,
): acp is { code: number; message: string; data?: unknown } {
  return Boolean(
    acp &&
    Number.isFinite(acp.code) &&
    typeof acp.message === "string" &&
    acp.message.trim().length > 0,
  );
}

function buildFallbackData(params: BuildJsonRpcErrorParams): Record<string, unknown> {
  const data: Record<string, unknown> = {
    acpxCode: params.outputCode,
    detailCode: params.detailCode,
    origin: params.origin,
    retryable: params.retryable,
    timestamp: params.timestamp,
    sessionId: params.sessionId,
  };

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) {
      delete data[key];
    }
  }

  return data;
}

function mergeAcpErrorData(acpData: unknown, fallbackData: Record<string, unknown>): unknown {
  if (Object.keys(fallbackData).length === 0) {
    return acpData;
  }
  if (acpData === undefined) {
    return fallbackData;
  }
  if (acpData && typeof acpData === "object" && !Array.isArray(acpData)) {
    return {
      ...fallbackData,
      ...acpData,
    };
  }
  return acpData;
}

// Consumers find a replay failure by its acpx codes, so adapter data must not hide them.
function mergeReplayErrorData(
  acpData: unknown,
  fallbackData: Record<string, unknown>,
): Record<string, unknown> {
  const adapterData =
    acpData && typeof acpData === "object" && !Array.isArray(acpData)
      ? acpData
      : { details: acpData };
  return {
    ...fallbackData,
    ...adapterData,
    acpxCode: fallbackData.acpxCode,
    detailCode: fallbackData.detailCode,
  };
}

function buildErrorObject(params: BuildJsonRpcErrorParams): JsonRpcErrorObject {
  const fallbackData = buildFallbackData(params);
  if (hasValidAcpError(params.acp)) {
    const mergeData = isPreferenceReplayDetailCode(params.detailCode)
      ? mergeReplayErrorData
      : mergeAcpErrorData;
    const data = mergeData(params.acp.data, fallbackData);
    return {
      code: params.acp.code,
      message: params.acp.message,
      ...(data !== undefined ? { data } : {}),
    };
  }

  const data = fallbackData;
  return {
    code: OUTPUT_ERROR_JSONRPC_CODES[params.outputCode] ?? -32603,
    message: params.message,
    ...(Object.keys(data).length > 0 ? { data } : {}),
  };
}

export function buildJsonRpcErrorResponse(params: BuildJsonRpcErrorParams): {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcErrorObject;
} {
  return {
    jsonrpc: "2.0",
    id: params.id ?? null,
    error: buildErrorObject(params),
  };
}
