import type { AcpRuntimeTurnResult } from "./contract.js";

export type AntigravityNotice =
  | { kind: "individual_quota"; resetIn?: string; resetInSeconds?: number }
  | { kind: "verification_required" }
  | { kind: "generation_exhausted"; attempts: number }
  | { kind: "backend_error"; code: string; status: number; message: string };

const QUOTA =
  /^Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in ((?=\d)(?:(\d{1,4})d)?(?:(\d{1,4})h)?(?:(\d{1,4})m)?(?:(\d{1,4})s)?)\.)?$/;
const EXHAUSTED =
  /^agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after ([1-9]\d{0,3}) attempts$/;
const TRANSPORT =
  /^agent executor error: generating and executing: transport error \([A-Za-z]+, HTTP ([45]\d\d)\): [^\n]+: ([A-Z][A-Z_]* \(code \1\): .+)$/;
const BACKEND = /^([A-Z][A-Z_]*) \(code ([45]\d\d)\): (\S.*)$/;

function quotaNotice(match: RegExpExecArray): AntigravityNotice {
  const [, resetIn, days, hours, minutes, seconds] = match;
  if (!resetIn) {
    return { kind: "individual_quota" };
  }
  const resetInSeconds =
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return { kind: "individual_quota", resetIn, resetInSeconds };
}

/** Textual evidence only, not proof of provider origin. Pass the entire final assistant segment. */
export function recognizeAntigravityNotice(
  text: string,
  result: AcpRuntimeTurnResult,
): AntigravityNotice | undefined {
  if (result.status !== "completed" || result.stopReason !== "end_turn") {
    return undefined;
  }
  const segment = text.replaceAll("\r\n", "\n").replace(/^\n+/, "").trimEnd();
  if (!segment.startsWith("⚠")) {
    return undefined;
  }
  const body = segment
    .slice(1)
    .replace(/^ /, "")
    .replace(/\n<!-- GOAL_COMPLETE -->$/, "")
    .trimEnd();
  if (body === "Verification Required") {
    return { kind: "verification_required" };
  }
  const quota = QUOTA.exec(body);
  if (quota) {
    return quotaNotice(quota);
  }
  const exhausted = EXHAUSTED.exec(body);
  if (exhausted) {
    return { kind: "generation_exhausted", attempts: Number(exhausted[1]) };
  }
  return backendNotice(body);
}

function backendNotice(body: string): AntigravityNotice | undefined {
  const backend = BACKEND.exec(TRANSPORT.exec(body)?.[2] ?? body);
  if (!backend) {
    return undefined;
  }
  return {
    kind: "backend_error",
    code: backend[1],
    status: Number(backend[2]),
    message: backend[3],
  };
}
