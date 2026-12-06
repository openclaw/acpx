import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";

export function isLegacyZedCodexAcpInvocation(agentCommand: string): boolean {
  return /@zed-industries\/codex-acp\b/u.test(agentCommand);
}

export function codexPermissionNotice(
  response: RequestPermissionResponse,
  agentName: string | undefined,
): string | undefined {
  if (agentName !== "@agentclientprotocol/codex-acp") {
    return undefined;
  }
  return response.outcome.outcome === "cancelled"
    ? "No matching permission option was available. The request was safely cancelled; Codex may end the current turn."
    : undefined;
}
