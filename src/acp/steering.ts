import type { InitializeResponse } from "@agentclientprotocol/sdk/unstable";

export const SESSION_STEERING_METHOD = "_session/steering";

export type AcpSteeringMethod = "session/prompt" | typeof SESSION_STEERING_METHOD;

export type AcpSteeringFacts = Partial<
  Pick<InitializeResponse, "agentInfo" | "agentCapabilities" | "_meta">
>;

const PROMPT_STEERING_RELEASE = [1, 5, 25] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAntigravityVersion(version: string | undefined): number[] | undefined {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function isAtLeast(version: number[], release: readonly number[]): boolean {
  const index = version.findIndex((part, position) => part !== release[position]);
  return index === -1 || version[index] > release[index];
}

function isAntigravityAgent(facts: AcpSteeringFacts): boolean {
  return (
    isRecord(facts.agentCapabilities?._meta?.antigravity) ||
    (facts.agentInfo?.version?.trim().startsWith("agy_acp_server_") ?? false)
  );
}

function advertisesSteeringRequest(facts: AcpSteeringFacts): boolean {
  const steering = facts._meta?.steering;
  return isRecord(steering) && steering.supported === true;
}

function steersWithPrompt(facts: AcpSteeringFacts): boolean {
  const version = parseAntigravityVersion(facts.agentInfo?.version);
  return (
    version !== undefined &&
    isAntigravityAgent(facts) &&
    isAtLeast(version, PROMPT_STEERING_RELEASE)
  );
}

export function resolveSteeringMethod(
  facts: AcpSteeringFacts | undefined,
): AcpSteeringMethod | undefined {
  if (!facts) {
    return undefined;
  }
  if (advertisesSteeringRequest(facts)) {
    return SESSION_STEERING_METHOD;
  }
  return steersWithPrompt(facts) ? "session/prompt" : undefined;
}
