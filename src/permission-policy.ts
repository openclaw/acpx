import fs from "node:fs/promises";
import path from "node:path";
import { fileReadError } from "./errors.js";
import {
  PERMISSION_POLICY_ACTIONS,
  type PermissionPolicy,
  type PermissionPolicyAction,
} from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function parseRuleList(value: unknown, key: string, source: string): string[] | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${source}: permission policy ${key} must be an array of strings`);
  }

  const parsed = value.map((entry) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`${source}: permission policy ${key} must contain only non-empty strings`);
    }
    return entry.trim();
  });

  return parsed;
}

function isPermissionPolicyAction(value: unknown): value is PermissionPolicyAction {
  return (
    typeof value === "string" && PERMISSION_POLICY_ACTIONS.includes(value as PermissionPolicyAction)
  );
}

function parseDefaultAction(
  value: unknown,
  source: string,
): PermissionPolicy["defaultAction"] | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isPermissionPolicyAction(value)) {
    throw new Error(
      `${source}: permission policy defaultAction must be one of ${PERMISSION_POLICY_ACTIONS.join(", ")}`,
    );
  }
  return value;
}

function assignRuleList(
  policy: PermissionPolicy,
  key: "autoApprove" | "autoDeny" | "escalate",
  value: string[] | undefined,
): void {
  if (value) {
    policy[key] = value;
  }
}

export function parsePermissionPolicy(
  value: unknown,
  source = "permission policy",
): PermissionPolicy {
  const record = asRecord(value);
  if (!record) {
    throw new Error(`${source}: permission policy must be a JSON object`);
  }

  const policy: PermissionPolicy = {};
  assignRuleList(policy, "autoApprove", parseRuleList(record.autoApprove, "autoApprove", source));
  assignRuleList(policy, "autoDeny", parseRuleList(record.autoDeny, "autoDeny", source));
  assignRuleList(policy, "escalate", parseRuleList(record.escalate, "escalate", source));

  const defaultAction = parseDefaultAction(record.defaultAction, source);
  if (defaultAction) {
    policy.defaultAction = defaultAction;
  }

  return policy;
}

function parsePermissionPolicyJson(text: string, source: string): PermissionPolicy {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SyntaxError(`${source}: permission policy is not valid JSON: ${reason}`, {
      cause: error,
    });
  }
  return parsePermissionPolicy(value, source);
}

export async function loadPermissionPolicySpec(
  spec: string | undefined,
  cwd: string,
): Promise<PermissionPolicy | undefined> {
  const trimmed = spec?.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith("{")) {
    return parsePermissionPolicyJson(trimmed, "--permission-policy");
  }

  const policyPath = path.resolve(cwd, trimmed);
  let raw: string;
  try {
    raw = await fs.readFile(policyPath, "utf8");
  } catch (error) {
    throw fileReadError(error, "Permission policy file", policyPath);
  }
  return parsePermissionPolicyJson(raw, policyPath);
}
