import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk/unstable";
import type { AcpClient, SessionCreateResult } from "../acp/client.js";
import {
  assertRequestedModelSupported,
  modelStateFromConfigOptions,
  resolveRequestedModelId,
} from "../acp/model-support.js";
import { withTimeout, type AcpControlAuthority } from "../async-control.js";

export function currentModelIdFromSetModelResponse(
  response: SetSessionConfigOptionResponse | undefined,
  fallbackModelId: string | undefined,
): string | undefined {
  return modelStateFromConfigOptions(response?.configOptions)?.currentModelId ?? fallbackModelId;
}

export async function applyRequestedModelIfAdvertised(params: {
  client: AcpClient;
  sessionId: string;
  requestedModel: string | undefined;
  models: SessionCreateResult["models"];
  agentCommand?: string;
  timeoutMs?: number;
  authority?: AcpControlAuthority;
  onWarning?: (message: string) => void;
}): Promise<
  | { applied: false; response?: undefined }
  | {
      applied: true;
      modelId: string;
      resolvedModelId: string;
      response?: SetSessionConfigOptionResponse;
    }
> {
  const requestedModel =
    typeof params.requestedModel === "string" ? params.requestedModel.trim() : "";
  if (!requestedModel) {
    return { applied: false };
  }
  const warning = assertRequestedModelSupported({
    requestedModel,
    models: params.models,
    agentCommand: params.agentCommand,
    context: "apply",
  });
  if (warning) {
    params.onWarning?.(warning);
  }
  if (!params.models) {
    return { applied: false };
  }
  const resolvedModelId = resolveRequestedModelId({ ...params, requestedModel });
  if (params.models.currentModelId === resolvedModelId) {
    return { applied: true, modelId: requestedModel, resolvedModelId };
  }

  const response = await withTimeout(
    params.client.setSessionModel(
      params.sessionId,
      requestedModel,
      params.models,
      params.authority,
    ),
    params.timeoutMs,
  );
  return { applied: true, modelId: requestedModel, resolvedModelId, response };
}
