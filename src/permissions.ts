import {
  type PermissionOption,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";

type PermissionDecision = "approved" | "denied" | "cancelled";

function selected(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}

function cancelled(): RequestPermissionResponse {
  return { outcome: { outcome: "cancelled" } };
}

export function withPermissionMetadata(
  response: RequestPermissionResponse,
  metadata: Record<string, unknown>,
): RequestPermissionResponse {
  return {
    ...response,
    _meta: {
      ...response._meta,
      acpx: {
        ...(response._meta?.acpx &&
        typeof response._meta.acpx === "object" &&
        !Array.isArray(response._meta.acpx)
          ? response._meta.acpx
          : {}),
        ...metadata,
      },
    },
  };
}

function pickOption(
  options: PermissionOption[],
  kinds: PermissionOption["kind"][],
): PermissionOption | undefined {
  for (const kind of kinds) {
    const match = options.find((option) => option.kind === kind);
    if (match) {
      return match;
    }
  }
  return undefined;
}

export function resolvePermissionRequest(
  params: RequestPermissionRequest,
): RequestPermissionResponse {
  const options = params.options ?? [];
  const allowOption = pickOption(options, ["allow_once", "allow_always"]);
  return allowOption ? selected(allowOption.optionId) : cancelled();
}

export function classifyPermissionDecision(
  params: RequestPermissionRequest,
  response: RequestPermissionResponse,
): PermissionDecision {
  if (response.outcome.outcome !== "selected") {
    return "cancelled";
  }

  const selectedOptionId = response.outcome.optionId;
  const selectedOption = params.options.find((option) => option.optionId === selectedOptionId);

  if (!selectedOption) {
    return "cancelled";
  }

  if (selectedOption.kind === "allow_once" || selectedOption.kind === "allow_always") {
    return "approved";
  }

  return "denied";
}
