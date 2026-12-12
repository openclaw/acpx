import type { AcpClientOptions } from "../types.js";
import { inheritParentEnvironment, type InheritedEnvPolicy } from "./inherited-env.js";

const AUTH_ENV_PREFIX = "ACPX_AUTH_";

function toEnvToken(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function buildAuthEnvKey(methodId: string): string | undefined {
  const token = toEnvToken(methodId);
  return token.length > 0 ? `${AUTH_ENV_PREFIX}${token}` : undefined;
}

const authEnvKeyCache = new Map<string, string | undefined>();

function authEnvKey(methodId: string): string | undefined {
  const cached = authEnvKeyCache.get(methodId);
  if (cached !== undefined) {
    return cached;
  }
  const key = buildAuthEnvKey(methodId);
  authEnvKeyCache.set(methodId, key);
  return key;
}

export function readEnvCredential(methodId: string): string | undefined {
  const key = authEnvKey(methodId);
  if (!key) {
    return undefined;
  }
  const value = process.env[key];
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function protectedEnvKey(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

function isAuthEnvKey(key: string): boolean {
  return protectedEnvKey(key).startsWith(AUTH_ENV_PREFIX);
}

function authEnvSuffix(key: string): string {
  return key.slice(AUTH_ENV_PREFIX.length);
}

function protectEnvKey(protectedKeys: Set<string>, key: string): void {
  protectedKeys.add(protectedEnvKey(key));
}

function promotePrefixedAuthEnvironment(env: NodeJS.ProcessEnv): Set<string> {
  const protectedKeys = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!isAuthEnvKey(key)) {
      continue;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      continue;
    }

    const normalized = toEnvToken(authEnvSuffix(key));
    if (!normalized) {
      continue;
    }

    protectEnvKey(protectedKeys, key);
    protectEnvKey(protectedKeys, normalized);
    assignIfMissing(env, normalized, value);
  }
  return protectedKeys;
}

/** Whether an overlay entry is accepted: a string value, no NUL anywhere, no '=' in the name. */
export function isAgentProcessEnvEntry(key: string, value: unknown): boolean {
  return (
    typeof value === "string" &&
    !key.includes("=") &&
    !key.includes("\u0000") &&
    !value.includes("\u0000")
  );
}

function validateAgentProcessEnv(agentProcessEnv: Record<string, string> | undefined): void {
  for (const [key, value] of Object.entries(agentProcessEnv ?? {})) {
    if (!isAgentProcessEnvEntry(key, value)) {
      throw new Error(
        "Invalid agentProcessEnv: environment entries cannot contain NUL or names with '='",
      );
    }
  }
}

function buildAgentEnvironment(
  authCredentials: Record<string, string> | undefined,
  sessionEnv: Record<string, string> | undefined,
  agentProcessEnv: Record<string, string> | undefined,
  inheritedEnv: InheritedEnvPolicy | undefined,
): NodeJS.ProcessEnv {
  validateAgentProcessEnv(agentProcessEnv);
  // Allow and block shape inheritance only; explicit grants and overlays below still apply.
  const env = inheritParentEnvironment(inheritedEnv);
  const protectedAuthEnvKeys = promotePrefixedAuthEnvironment(env);
  if (authCredentials) {
    for (const [methodId, credential] of Object.entries(authCredentials)) {
      addAuthCredentialEnvKeys(protectedAuthEnvKeys, methodId, credential);
      assignAuthCredentialEnv(env, methodId, credential);
    }
  }

  for (const overlay of [sessionEnv, agentProcessEnv]) {
    for (const [key, value] of Object.entries(overlay ?? {})) {
      if (typeof value !== "string" || protectedAuthEnvKeys.has(protectedEnvKey(key))) {
        continue;
      }
      assignSessionEnv(env, key, value);
    }
  }

  return env;
}

function assignSessionEnv(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const normalizedKey = protectedEnvKey(key);
  for (const existingKey of Object.keys(env)) {
    if (protectedEnvKey(existingKey) === normalizedKey) {
      delete env[existingKey];
    }
  }
  Object.defineProperty(env, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function addAuthCredentialEnvKeys(
  protectedKeys: Set<string>,
  methodId: string,
  credential: string,
): void {
  if (typeof credential !== "string" || credential.trim().length === 0) {
    return;
  }

  if (!methodId.includes("=") && !methodId.includes("\u0000")) {
    protectEnvKey(protectedKeys, methodId);
  }

  const normalized = toEnvToken(methodId);
  if (normalized) {
    protectEnvKey(protectedKeys, `${AUTH_ENV_PREFIX}${normalized}`);
    protectEnvKey(protectedKeys, normalized);
  }
}

function assignAuthCredentialEnv(
  env: NodeJS.ProcessEnv,
  methodId: string,
  credential: string,
): void {
  if (typeof credential !== "string" || credential.trim().length === 0) {
    return;
  }

  if (!methodId.includes("=") && !methodId.includes("\u0000")) {
    assignIfMissing(env, methodId, credential);
  }

  const normalized = toEnvToken(methodId);
  if (normalized) {
    assignIfMissing(env, `${AUTH_ENV_PREFIX}${normalized}`, credential);
    assignIfMissing(env, normalized, credential);
  }
}

function assignIfMissing(env: NodeJS.ProcessEnv, key: string, value: string): void {
  if (env[key] != null) {
    return;
  }

  const normalizedKey = protectedEnvKey(key);
  if (
    process.platform === "win32" &&
    Object.entries(env).some(
      ([existingKey, existingValue]) =>
        existingValue != null && protectedEnvKey(existingKey) === normalizedKey,
    )
  ) {
    return;
  }
  env[key] = value;
}

export function resolveConfiguredAuthCredential(
  methodId: string,
  authCredentials: AcpClientOptions["authCredentials"],
): string | undefined {
  const configCredentials = authCredentials ?? {};
  return configCredentials[methodId] ?? configCredentials[toEnvToken(methodId)];
}

export function buildAgentSpawnOptions(
  cwd: string,
  authCredentials: Record<string, string> | undefined,
  sessionEnv?: Record<string, string>,
  agentProcessEnv?: Record<string, string>,
  inheritedEnv?: InheritedEnvPolicy,
): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["pipe", "pipe", "pipe"];
  windowsHide: true;
} {
  return {
    cwd,
    env: buildAgentEnvironment(authCredentials, sessionEnv, agentProcessEnv, inheritedEnv),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  };
}
