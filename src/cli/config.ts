import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isAgentProcessEnvEntry } from "../acp/auth-env.js";
import { canonicalAgentCommand } from "../acp/builtin-command-migration.js";
import { renderArgvIdentity } from "../acp/client-process.js";
import { agentEnvironmentIdentity, isEnvName } from "../acp/inherited-env.js";
import { AGENT_ARGV_REGISTRY, DEFAULT_AGENT_NAME, normalizeAgentName } from "../agent-registry.js";
import { parseMcpServers } from "../mcp-servers.js";
import type {
  AuthPolicy,
  McpServer,
  NonInteractivePermissionPolicy,
  OutputFormat,
  PermissionMode,
} from "../types.js";
import { agentProcessEnvironment } from "./invocation-options.js";
import { toTimerMilliseconds } from "./timer-duration.js";

export type AgentEnvConfig = {
  envAllow?: string[];
  envBlock?: string[];
  env?: Record<string, string>;
};

export type ResolvedAgentConfig = {
  command: string;
  argv?: string[];
} & AgentEnvConfig;

type ConfigAgentEntry = { command: string } | { argv: string[] };

type ConfigFileShape = {
  defaultAgent?: unknown;
  defaultPermissions?: unknown;
  nonInteractivePermissions?: unknown;
  authPolicy?: unknown;
  ttl?: unknown;
  timeout?: unknown;
  queueMaxDepth?: unknown;
  format?: unknown;
  agents?: unknown;
  auth?: unknown;
  disableExec?: unknown;
  mcpServers?: unknown;
};

export type ResolvedAcpxConfig = {
  defaultAgent: string;
  defaultPermissions: PermissionMode;
  nonInteractivePermissions: NonInteractivePermissionPolicy;
  authPolicy: AuthPolicy;
  ttlMs: number;
  timeoutMs?: number;
  queueMaxDepth: number;
  format: OutputFormat;
  agents: Record<string, ResolvedAgentConfig>;
  auth: Record<string, string>;
  disableExec: boolean;
  mcpServers: McpServer[];
  globalPath: string;
  projectPath: string;
  mcpConfigPath?: string;
  mcpConfigFingerprint?: string;
  hasGlobalConfig: boolean;
  hasProjectConfig: boolean;
};

export type LoadResolvedConfigOptions = {
  mcpConfigPath?: string;
};

const DEFAULT_TIMEOUT_MS = undefined;
const DEFAULT_TTL_MS = 300_000;
const DEFAULT_PERMISSION_MODE: PermissionMode = "approve-reads";
const DEFAULT_NON_INTERACTIVE_PERMISSION_POLICY: NonInteractivePermissionPolicy = "deny";
const DEFAULT_AUTH_POLICY: AuthPolicy = "skip";
const DEFAULT_OUTPUT_FORMAT: OutputFormat = "text";
const DEFAULT_QUEUE_MAX_DEPTH = 16;
const DEFAULT_DISABLE_EXEC = false;
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "approve-all",
  "approve-reads",
  "deny-all",
]);
const VALID_NON_INTERACTIVE_PERMISSION_POLICIES = new Set<NonInteractivePermissionPolicy>([
  "deny",
  "fail",
]);
const VALID_AUTH_POLICIES = new Set<AuthPolicy>(["skip", "fail"]);
const VALID_OUTPUT_FORMATS = new Set<OutputFormat>(["text", "json", "quiet"]);

function defaultGlobalConfigPath(): string {
  return path.join(os.homedir(), ".acpx", "config.json");
}

function projectConfigPath(cwd: string): string {
  return path.join(path.resolve(cwd), ".acpxrc.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTtlMs(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid config ttl in ${sourcePath}: expected non-negative seconds`);
  }
  const milliseconds = toTimerMilliseconds(value, true);
  if (milliseconds === undefined) {
    throw new Error(`Invalid config ttl in ${sourcePath}: exceeds maximum supported timer delay`);
  }
  return milliseconds;
}

function parseTimeoutMs(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid config timeout in ${sourcePath}: expected positive seconds or null`);
  }
  const milliseconds = toTimerMilliseconds(value, false);
  if (milliseconds === undefined) {
    throw new Error(
      `Invalid config timeout in ${sourcePath}: exceeds maximum supported timer delay`,
    );
  }
  return milliseconds;
}

function parseQueueMaxDepth(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new Error(`Invalid config queueMaxDepth in ${sourcePath}: expected positive integer`);
  }
  return value as number;
}

function parsePermissionMode(value: unknown, sourcePath: string): PermissionMode | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_PERMISSION_MODES.has(value as PermissionMode)) {
    throw new Error(
      `Invalid config defaultPermissions in ${sourcePath}: expected approve-all, approve-reads, or deny-all`,
    );
  }
  return value as PermissionMode;
}

function parseNonInteractivePermissionPolicy(
  value: unknown,
  sourcePath: string,
): NonInteractivePermissionPolicy | undefined {
  if (value == null) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    !VALID_NON_INTERACTIVE_PERMISSION_POLICIES.has(value as NonInteractivePermissionPolicy)
  ) {
    throw new Error(
      `Invalid config nonInteractivePermissions in ${sourcePath}: expected deny or fail`,
    );
  }
  return value as NonInteractivePermissionPolicy;
}

function parseAuthPolicy(value: unknown, sourcePath: string): AuthPolicy | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_AUTH_POLICIES.has(value as AuthPolicy)) {
    throw new Error(`Invalid config authPolicy in ${sourcePath}: expected skip or fail`);
  }
  return value as AuthPolicy;
}

function parseOutputFormat(value: unknown, sourcePath: string): OutputFormat | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_OUTPUT_FORMATS.has(value as OutputFormat)) {
    throw new Error(`Invalid config format in ${sourcePath}: expected text, json, or quiet`);
  }
  return value as OutputFormat;
}

function parseDefaultAgent(value: unknown, sourcePath: string): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config defaultAgent in ${sourcePath}: expected non-empty string`);
  }
  return normalizeAgentName(value);
}

function parseAgents(
  value: unknown,
  sourcePath: string,
): Record<string, ResolvedAgentConfig> | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error(`Invalid config agents in ${sourcePath}: expected object`);
  }

  return Object.fromEntries(
    Object.entries(value).map(([name, raw]) => [
      normalizeAgentName(name),
      parseAgentEntry(raw, name, sourcePath),
    ]),
  );
}

function parseAgentEntry(raw: unknown, name: string, sourcePath: string): ResolvedAgentConfig {
  if (!isObject(raw)) {
    throw new Error(`Invalid config agents.${name} in ${sourcePath}: expected object with command`);
  }
  const launch = Object.prototype.hasOwnProperty.call(raw, "argv")
    ? parseArgvAgentEntry(raw, name, sourcePath)
    : parseLegacyAgentEntry(raw, name, sourcePath);
  return { ...launch, ...parseAgentEnvConfig(raw, name, sourcePath) };
}

function parseAgentEnvConfig(
  raw: Record<string, unknown>,
  name: string,
  sourcePath: string,
): AgentEnvConfig {
  const config: AgentEnvConfig = {};
  for (const key of ["envAllow", "envBlock"] as const) {
    if (raw[key] !== undefined) {
      config[key] = parseEnvNames(raw[key], `agents.${name}.${key}`, sourcePath);
    }
  }
  if (raw.env !== undefined) {
    config.env = parseEnvOverlay(raw.env, `agents.${name}.env`, sourcePath);
  }
  return config;
}

/**
 * Overlay entries are counted in parsed object order, where integer-like names
 * such as `"2"` come first, so the position can differ from file order.
 */
function overlayEntry(index: number): string {
  return `entry ${index} (zero-based, in parsed object order)`;
}

/**
 * Reject what the agent launch would reject, before any command can close a
 * session it means to replace. Errors give the position, never the entry.
 */
function parseEnvOverlay(value: unknown, key: string, sourcePath: string): Record<string, string> {
  if (!isObject(value)) {
    throw new Error(`Invalid config ${key} in ${sourcePath}: expected object of string values`);
  }
  const entries: [string, string][] = [];
  for (const [index, [name, entry]] of Object.entries(value).entries()) {
    if (typeof entry !== "string") {
      throw new Error(
        `Invalid config ${key} in ${sourcePath}: ${overlayEntry(index)} is not a string`,
      );
    }
    if (!isAgentProcessEnvEntry(name, entry)) {
      throw new Error(
        `Invalid config ${key} in ${sourcePath}: ${overlayEntry(index)} contains NUL or a name with '='`,
      );
    }
    entries.push([name, entry]);
  }
  // fromEntries keeps every name as an own property, including `__proto__`.
  return Object.fromEntries(entries);
}

/**
 * Session lookup files records of an earlier built-in default command under the
 * current one, so compare commands after that migration.
 */
function sessionCommand(command: string): string {
  return canonicalAgentCommand(command);
}

type SessionCommandEntry = {
  name: string;
  commands: ReadonlySet<string>;
  /** `agentEnvironmentIdentity` of the entry's envAllow, envBlock and env. */
  environment: string;
};

/** Identity of an agent with no environment settings: it inherits everything. */
const INHERITED_ENVIRONMENT = agentEnvironmentIdentity(undefined);

/** Compare the same environment options that launching this agent would use. */
function configuredEnvironment(agent: ResolvedAgentConfig): string {
  return agentEnvironmentIdentity(agentProcessEnvironment(agent));
}

/**
 * Configured agents, plus built-in agents that no configured entry replaces.
 * Only a configured entry under the built-in's own name replaces it; an alias
 * such as `factory-droid` is a separate agent next to the built-in `droid`.
 */
function sessionCommandEntries(
  agents: Record<string, ResolvedAgentConfig>,
  agentName: string,
): SessionCommandEntry[] {
  const configured = Object.entries(agents).map(([name, agent]) => ({
    name,
    commands: new Set([sessionCommand(agent.command)]),
    environment: configuredEnvironment(agent),
  }));
  const replaced = new Set(Object.keys(agents).map((name) => normalizeAgentName(name)));
  const builtIn = Object.entries(AGENT_ARGV_REGISTRY)
    .filter(([name]) => !replaced.has(name))
    // Existing aliases may already own Kit's command. Check the new preset
    // when invoked, but don't let its mere presence disable those aliases.
    .filter(([name]) => name !== "kit" || agentName === "kit")
    .map(([name, argv]) => ({
      name,
      commands: new Set([argv.join(" "), renderArgvIdentity(argv)].map(sessionCommand)),
      environment: INHERITED_ENVIRONMENT,
    }));
  return [...configured, ...builtIn];
}

function sharesCommand(a: SessionCommandEntry, b: SessionCommandEntry): boolean {
  return [...a.commands].some((command) => b.commands.has(command));
}

/**
 * Sessions and their queue owners are matched by agent command, not agent name.
 * Before an agent starts or joins a persistent session, reject it when another
 * agent uses the same command with a different environment policy (envAllow,
 * envBlock and env, compared as configured): one would otherwise run with the
 * other's environment. Agents whose policies are equivalent may share sessions.
 * `agentName` is the configured entry or built-in name the invocation resolved
 * to, and `agentCommand` the command it launches.
 */
export function assertSessionEnvironmentIsolated(
  agents: Record<string, ResolvedAgentConfig>,
  agentName: string,
  agentCommand: string,
): void {
  const entries = sessionCommandEntries(agents, agentName);
  // A positional name that is neither configured nor built in runs as a raw
  // command, which inherits the whole environment.
  const self = entries.find((entry) => entry.name === agentName) ?? {
    name: agentName,
    commands: new Set([sessionCommand(agentCommand)]),
    environment: INHERITED_ENVIRONMENT,
  };
  const other = entries.find(
    (entry) =>
      entry.name !== self.name &&
      entry.environment !== self.environment &&
      sharesCommand(self, entry),
  );
  if (!other) {
    return;
  }
  const owner = self.environment === INHERITED_ENVIRONMENT ? other : self;
  const peer = owner === self ? other : self;
  throw new Error(
    `Agents "${owner.name}" and "${peer.name}" use the same command with different environments: agents.${owner.name} sets envAllow, envBlock or env. Agents with the same command share sessions and their environment; give them equivalent settings or give agents.${owner.name} a command that no other agent uses.`,
  );
}

function parseEnvNames(value: unknown, key: string, sourcePath: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid config ${key} in ${sourcePath}: expected array of strings`);
  }
  const entries: readonly unknown[] = value;
  // The same names the agent launch accepts; errors give the index, never the entry.
  return entries.map((entry, index) => {
    if (typeof entry !== "string") {
      throw new Error(`Invalid config ${key}[${index}] in ${sourcePath}: expected a string`);
    }
    if (!isEnvName(entry)) {
      throw new Error(
        `Invalid config ${key}[${index}] in ${sourcePath}: expected a non-empty name without NUL or '='`,
      );
    }
    return entry;
  });
}

function parseArgvAgentEntry(
  raw: Record<string, unknown>,
  name: string,
  sourcePath: string,
): ResolvedAgentConfig {
  if (
    Object.prototype.hasOwnProperty.call(raw, "command") ||
    Object.prototype.hasOwnProperty.call(raw, "args")
  ) {
    throw new Error(
      `Invalid config agents.${name} in ${sourcePath}: use argv alone, not command or args`,
    );
  }
  const argv = parseAgentArgv(raw.argv, name, sourcePath);
  return { command: renderArgvIdentity(argv), argv };
}

function parseLegacyAgentEntry(
  raw: Record<string, unknown>,
  name: string,
  sourcePath: string,
): ResolvedAgentConfig {
  const command = raw.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error(
      `Invalid config agents.${name}.command in ${sourcePath}: expected non-empty string`,
    );
  }
  const trimmedCommand = command.trim();
  if (!Object.prototype.hasOwnProperty.call(raw, "args")) {
    return { command: trimmedCommand };
  }
  if (/[\s'"]/u.test(trimmedCommand)) {
    throw new Error(
      `Invalid config agents.${name}.command in ${sourcePath}: command must be an unquoted executable with no whitespace when args is present; migrate the complete launch to argv`,
    );
  }
  const args = parseAgentArgs(raw.args, name, sourcePath);
  return {
    command:
      args.length > 0 ? `${trimmedCommand} ${args.map(quoteCommandArg).join(" ")}` : trimmedCommand,
    argv: [trimmedCommand, ...args],
  };
}

function parseAgentArgv(value: unknown, agentName: string, sourcePath: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `Invalid config agents.${agentName}.argv in ${sourcePath}: expected non-empty array of strings`,
    );
  }
  const argv = value.map((arg, index) => {
    if (typeof arg !== "string") {
      throw new Error(
        `Invalid config agents.${agentName}.argv[${index}] in ${sourcePath}: expected string`,
      );
    }
    return arg;
  });
  if (argv[0]?.length === 0) {
    throw new Error(
      `Invalid config agents.${agentName}.argv[0] in ${sourcePath}: expected non-empty executable`,
    );
  }
  return argv;
}

function parseAgentArgs(value: unknown, agentName: string, sourcePath: string): string[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(
      `Invalid config agents.${agentName}.args in ${sourcePath}: expected array of strings`,
    );
  }
  return value.map((arg, index) => {
    if (typeof arg !== "string") {
      throw new Error(
        `Invalid config agents.${agentName}.args[${index}] in ${sourcePath}: expected string`,
      );
    }
    return arg;
  });
}

function quoteCommandArg(value: string): string {
  return JSON.stringify(value);
}

function parseAuth(value: unknown, sourcePath: string): Record<string, string> | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error(`Invalid config auth in ${sourcePath}: expected object`);
  }

  const parsed: Record<string, string> = {};
  for (const [methodId, rawCredential] of Object.entries(value)) {
    if (typeof rawCredential !== "string" || rawCredential.trim().length === 0) {
      throw new Error(
        `Invalid config auth.${methodId} in ${sourcePath}: expected non-empty string`,
      );
    }
    parsed[methodId] = rawCredential;
  }
  return parsed;
}

function parseDisableExec(value: unknown, sourcePath: string): boolean | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`Invalid config disableExec in ${sourcePath}: expected boolean`);
  }
  return value;
}

async function readConfigFile(filePath: string): Promise<ConfigFileShape | undefined> {
  try {
    const payload = await fs.readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON in ${filePath}: ${reason}`, {
        cause: error,
      });
    }

    if (!isObject(parsed)) {
      throw new Error(`Invalid config in ${filePath}: expected top-level JSON object`);
    }
    return parsed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

async function loadExplicitMcpConfig(
  configuredPath: string | undefined,
): Promise<ConfigFileShape | undefined> {
  if (!configuredPath) {
    return undefined;
  }

  const config = await readConfigFile(configuredPath);
  if (config === undefined) {
    throw new Error(`MCP config file not found: ${configuredPath}`);
  }
  return config;
}

export async function loadResolvedConfig(
  cwd: string,
  options: LoadResolvedConfigOptions = {},
): Promise<ResolvedAcpxConfig> {
  const globalPath = defaultGlobalConfigPath();
  const projectPath = projectConfigPath(cwd);
  const mcpConfigPath = options.mcpConfigPath
    ? path.resolve(cwd, options.mcpConfigPath)
    : undefined;

  const [globalConfig, projectConfig, mcpConfig] = await Promise.all([
    readConfigFile(globalPath),
    readConfigFile(projectPath),
    loadExplicitMcpConfig(mcpConfigPath),
  ]);

  function resolveScalar<T>(
    key: keyof ConfigFileShape,
    parse: (value: unknown, sourcePath: string) => T | undefined,
    fallback: T,
  ): T {
    return (
      parse(projectConfig?.[key], projectPath) ?? parse(globalConfig?.[key], globalPath) ?? fallback
    );
  }

  const scalar = {
    defaultAgent: resolveScalar("defaultAgent", parseDefaultAgent, DEFAULT_AGENT_NAME),
    defaultPermissions: resolveScalar(
      "defaultPermissions",
      parsePermissionMode,
      DEFAULT_PERMISSION_MODE,
    ),
    nonInteractivePermissions: resolveScalar(
      "nonInteractivePermissions",
      parseNonInteractivePermissionPolicy,
      DEFAULT_NON_INTERACTIVE_PERMISSION_POLICY,
    ),
    authPolicy: resolveScalar("authPolicy", parseAuthPolicy, DEFAULT_AUTH_POLICY),
    ttlMs: resolveScalar("ttl", parseTtlMs, DEFAULT_TTL_MS),
    timeoutMs: resolveTimeoutMs(projectConfig, projectPath, globalConfig, globalPath),
    queueMaxDepth: resolveScalar("queueMaxDepth", parseQueueMaxDepth, DEFAULT_QUEUE_MAX_DEPTH),
    format: resolveScalar("format", parseOutputFormat, DEFAULT_OUTPUT_FORMAT),
  };

  const agents = {
    ...parseAgents(globalConfig?.agents, globalPath),
    ...parseAgents(projectConfig?.agents, projectPath),
  };
  const auth = {
    ...parseAuth(globalConfig?.auth, globalPath),
    ...parseAuth(projectConfig?.auth, projectPath),
  };

  const mcpServers = resolveMcpServers(
    projectConfig,
    projectPath,
    globalConfig,
    globalPath,
    mcpConfig,
    mcpConfigPath,
  );
  const disableExec = resolveScalar("disableExec", parseDisableExec, DEFAULT_DISABLE_EXEC);

  return {
    ...scalar,
    agents,
    auth,
    disableExec,
    mcpServers,
    globalPath,
    projectPath,
    mcpConfigPath,
    mcpConfigFingerprint: mcpConfigPath
      ? createHash("sha256").update(JSON.stringify(mcpServers)).digest("hex")
      : undefined,
    hasGlobalConfig: globalConfig !== undefined,
    hasProjectConfig: projectConfig !== undefined,
  };
}

function hasConfigKey(config: ConfigFileShape | undefined, key: keyof ConfigFileShape): boolean {
  return config != null && Object.prototype.hasOwnProperty.call(config, key);
}

function resolveTimeoutMs(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): number | undefined {
  if (hasConfigKey(projectConfig, "timeout")) {
    return parseTimeoutMs(projectConfig?.timeout, projectPath);
  }
  if (hasConfigKey(globalConfig, "timeout")) {
    return parseTimeoutMs(globalConfig?.timeout, globalPath);
  }
  return DEFAULT_TIMEOUT_MS;
}

function resolveMcpServers(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
  mcpConfig: ConfigFileShape | undefined,
  mcpConfigPath: string | undefined,
): McpServer[] {
  if (mcpConfigPath) {
    return parseMcpServers(mcpConfig?.mcpServers, mcpConfigPath);
  }
  if (hasConfigKey(projectConfig, "mcpServers")) {
    return parseMcpServers(projectConfig?.mcpServers, projectPath);
  }
  if (hasConfigKey(globalConfig, "mcpServers")) {
    return parseMcpServers(globalConfig?.mcpServers, globalPath);
  }
  return [];
}

export function toConfigDisplay(config: ResolvedAcpxConfig): {
  defaultAgent: string;
  defaultPermissions: PermissionMode;
  nonInteractivePermissions: NonInteractivePermissionPolicy;
  authPolicy: AuthPolicy;
  ttl: number;
  timeout: number | null;
  queueMaxDepth: number;
  format: OutputFormat;
  agents: Record<string, ConfigAgentEntry>;
  authMethods: string[];
  disableExec: boolean;
} {
  const agents = Object.fromEntries(
    Object.entries(config.agents).map(([name, agent]) => [
      name,
      agent.argv ? { argv: [...agent.argv] } : { command: agent.command },
    ]),
  );

  return {
    defaultAgent: config.defaultAgent,
    defaultPermissions: config.defaultPermissions,
    nonInteractivePermissions: config.nonInteractivePermissions,
    authPolicy: config.authPolicy,
    ttl: config.ttlMs / 1_000,
    timeout: config.timeoutMs == null ? null : config.timeoutMs / 1_000,
    queueMaxDepth: config.queueMaxDepth,
    format: config.format,
    agents,
    authMethods: Object.keys(config.auth).toSorted(),
    disableExec: config.disableExec,
  };
}

export async function initGlobalConfigFile(): Promise<{
  path: string;
  created: boolean;
}> {
  const configPath = defaultGlobalConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });

  try {
    await fs.access(configPath);
    return {
      path: configPath,
      created: false,
    };
  } catch {
    // file does not exist yet
  }

  const payload = {
    defaultAgent: DEFAULT_AGENT_NAME,
    defaultPermissions: "approve-all",
    nonInteractivePermissions: "deny",
    authPolicy: "skip",
    ttl: 300,
    timeout: null,
    queueMaxDepth: DEFAULT_QUEUE_MAX_DEPTH,
    format: "text",
    agents: {},
    auth: {},
  };

  try {
    await fs.writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return {
        path: configPath,
        created: false,
      };
    }
    throw error;
  }
  return {
    path: configPath,
    created: true,
  };
}
