import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InvalidArgumentError, type Command } from "commander";
import type { ResolvedAcpxConfig } from "../cli/config.js";
import {
  hasExplicitPermissionModeFlag,
  resolveAgentInvocation,
  resolveGlobalFlags,
  resolveOutputPolicy,
  resolvePermissionMode,
  resolveSessionAgentInvocation,
  type GlobalFlags,
  type SessionConfigOptionAssignment,
} from "../cli/flags.js";
import { readCliInputFile } from "../cli/input-file.js";
import {
  agentProcessEnvironment,
  resolvePermissionPolicyFromFlags,
  sessionOptionsFromGlobalFlags,
} from "../cli/invocation-options.js";
import { type FlowDefinition, FlowRunner } from "../flows.js";
import { permissionModeSatisfies } from "../permissions.js";
import type { PermissionMode } from "../types.js";
import { isDefinedFlow } from "./authoring.js";
import { validateFlowDefinition } from "./graph.js";
import { installFlowRuntimeResolution } from "./module-resolution.js";
import type { FlowSessionBinding } from "./types.js";

type FlowRunFlags = {
  inputJson?: string;
  inputFile?: string;
  defaultAgent?: string;
  configOption?: SessionConfigOptionAssignment[];
};

export async function handleFlowRun(
  flowFile: string,
  flags: FlowRunFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const outputPolicy = resolveOutputPolicy(globalFlags.format, globalFlags.jsonStrict === true);
  const input = await readFlowInput(flags);
  const flowPath = path.resolve(flowFile);
  const flow = await loadFlowModule(flowPath);
  assertFlowPermissionRequirements(flow, permissionMode, globalFlags);
  // The runner resolves the default agent once while constructing, only for its
  // working directory. Later resolutions run ACP nodes; check environment
  // isolation there, for profiles that persistent nodes use.
  const persistentProfiles = flowAgentProfiles(flow);
  let constructing = true;

  const runner = new FlowRunner({
    resolveAgent: (profile?: string) => {
      const resolve =
        !constructing && persistentProfiles.has(profile)
          ? resolveSessionAgentInvocation
          : resolveAgentInvocation;
      const { agentEnv, ...agent } = resolve(profile ?? flags.defaultAgent, globalFlags, config);
      return { ...agent, agentProcessEnvironment: agentProcessEnvironment(agentEnv) };
    },
    permissionMode,
    mcpServers: config.mcpServers,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    permissionPolicy,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    fs: globalFlags.fs,
    timeoutMs: globalFlags.timeout,
    ttlMs: globalFlags.ttl,
    verbose: globalFlags.verbose,
    suppressSdkConsoleErrors: outputPolicy.suppressSdkConsoleErrors,
    sessionOptions: sessionOptionsFromGlobalFlags(globalFlags),
    configOptions: flags.configOption,
  });
  constructing = false;

  const result = await runner.run(flow, input, {
    flowPath,
  });

  printFlowRunResult(result, globalFlags);
}

/**
 * Distinct agent profiles of persistent ACP nodes; `undefined` stands for the
 * default agent. Isolated nodes run one-shot and share no session.
 */
function flowAgentProfiles(flow: FlowDefinition): Set<string | undefined> {
  return new Set(
    Object.values(flow.nodes).flatMap((node) =>
      node.nodeType === "acp" && node.session?.isolated !== true ? [node.profile] : [],
    ),
  );
}

function assertFlowPermissionRequirements(
  flow: FlowDefinition,
  permissionMode: PermissionMode,
  globalFlags: GlobalFlags,
): void {
  const permissions = flow.permissions;
  if (!permissions) {
    return;
  }

  if (permissions.requireExplicitGrant && !hasExplicitPermissionModeFlag(globalFlags)) {
    throw new InvalidArgumentError(
      buildFlowPermissionFailureMessage(flow, permissions.requiredMode, permissions.reason, true),
    );
  }

  if (!permissionModeSatisfies(permissionMode, permissions.requiredMode)) {
    throw new InvalidArgumentError(
      buildFlowPermissionFailureMessage(flow, permissions.requiredMode, permissions.reason, false),
    );
  }
}

function buildFlowPermissionFailureMessage(
  flow: FlowDefinition,
  requiredMode: PermissionMode,
  reason?: string,
  explicit = false,
): string {
  return [
    explicit
      ? `Flow "${flow.name}" requires an explicit ${requiredMode} grant.`
      : `Flow "${flow.name}" requires permission mode ${requiredMode}.`,
    `Rerun with --${requiredMode}.`,
    ...(reason ? [`Reason: ${reason}`] : []),
  ].join(" ");
}

async function readFlowInput(flags: FlowRunFlags): Promise<unknown> {
  if (flags.inputJson !== undefined && flags.inputFile !== undefined) {
    throw new InvalidArgumentError("Use only one of --input-json or --input-file");
  }

  if (flags.inputJson !== undefined) {
    return parseJsonInput(flags.inputJson, "--input-json");
  }

  if (flags.inputFile !== undefined) {
    const inputPath = path.resolve(flags.inputFile);
    const payload = await readCliInputFile(inputPath, "Flow input file");
    return parseJsonInput(payload, "--input-file");
  }

  return {};
}

async function assertFlowFile(flowPath: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(flowPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Flow file not found: ${flowPath}`, { cause: error });
    }
    throw error;
  }
  if (!stats.isFile()) {
    throw new Error(`Flow file is not a file: ${flowPath}`);
  }
}

async function loadFlowModule(flowPath: string): Promise<FlowDefinition> {
  // The module loaders report a missing path as an unresolved import with their own require stack.
  await assertFlowFile(flowPath);
  const extension = path.extname(flowPath).toLowerCase();
  installFlowRuntimeResolution(pathToFileURL(resolveFlowRuntimeImportSpecifier()).href);
  const module = await loadFlowRuntimeModule(pathToFileURL(flowPath).href, extension);
  const candidate = findFlowDefinition(module);
  if (!candidate) {
    throw new Error(
      `Flow module must export default defineFlow({...}) from "acpx/flows": ${flowPath}`,
    );
  }
  validateFlowDefinition(candidate);
  return candidate;
}

function resolveFlowRuntimeImportSpecifier(): string {
  const selfPath = fileURLToPath(import.meta.url);
  let runtimePath: string;

  if (selfPath.endsWith(`${path.sep}src${path.sep}flows${path.sep}cli.ts`)) {
    runtimePath = fileURLToPath(new URL("../flows.ts", import.meta.url));
  } else if (selfPath.endsWith(`${path.sep}src${path.sep}flows${path.sep}cli.js`)) {
    runtimePath = fileURLToPath(new URL("../flows.js", import.meta.url));
  } else {
    runtimePath = fileURLToPath(new URL("./flows.js", import.meta.url));
  }
  return runtimePath.replaceAll(path.sep, "/");
}

type FlowModule = {
  default?: unknown;
  "module.exports"?: unknown;
};

async function loadFlowRuntimeModule(flowUrl: string, extension: string): Promise<FlowModule> {
  if (extension === ".ts" || extension === ".tsx" || extension === ".cts") {
    const { register } = await import("tsx/cjs/api");
    const loader = register({ namespace: randomUUID() });
    try {
      return loader.require(flowUrl, import.meta.url) as FlowModule;
    } finally {
      loader.unregister();
    }
  }

  if (extension === ".mts") {
    const { register } = await import("tsx/esm/api");
    const loader = register({ namespace: randomUUID() });
    try {
      return (await loader.import(flowUrl, import.meta.url)) as FlowModule;
    } finally {
      await loader.unregister();
    }
  }

  return (await import(flowUrl)) as FlowModule;
}

function findFlowDefinition(module: FlowModule): FlowDefinition | null {
  const candidates = [
    module,
    module.default,
    module["module.exports"],
    getNestedDefault(module.default),
    getNestedDefault(module["module.exports"]),
  ];

  for (const candidate of candidates) {
    if (isDefinedFlow(candidate)) {
      return candidate;
    }
  }

  return null;
}

function getNestedDefault(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("default" in value)) {
    return null;
  }
  return (value as { default?: unknown }).default ?? null;
}

function parseJsonInput(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new InvalidArgumentError(
      `${label} must contain valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// Settings evidence carries option values; it stays in the run bundle, not stdout.
function omitSessionSettings(
  bindings: Record<string, FlowSessionBinding>,
): Record<string, Omit<FlowSessionBinding, "requestedSettings" | "acceptedSettings">> {
  const output: Record<
    string,
    Omit<FlowSessionBinding, "requestedSettings" | "acceptedSettings">
  > = {};
  for (const [key, binding] of Object.entries(bindings)) {
    const { requestedSettings: _requested, acceptedSettings: _accepted, ...rest } = binding;
    output[key] = rest;
  }
  return output;
}

function printFlowRunResult(
  result: Awaited<ReturnType<FlowRunner["run"]>>,
  globalFlags: GlobalFlags,
): void {
  const payload = {
    action: "flow_run_result",
    runId: result.state.runId,
    flowName: result.state.flowName,
    runTitle: result.state.runTitle,
    flowPath: result.state.flowPath,
    status: result.state.status,
    currentNode: result.state.currentNode,
    currentNodeType: result.state.currentNodeType,
    currentNodeStartedAt: result.state.currentNodeStartedAt,
    lastHeartbeatAt: result.state.lastHeartbeatAt,
    statusDetail: result.state.statusDetail,
    waitingOn: result.state.waitingOn,
    runDir: result.runDir,
    outputs: result.state.outputs,
    sessionBindings: omitSessionSettings(result.state.sessionBindings),
  };

  if (globalFlags.format === "json") {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }

  if (globalFlags.format === "quiet") {
    process.stdout.write(`${result.state.runId}\n`);
    return;
  }

  process.stdout.write(`runId: ${payload.runId}\n`);
  process.stdout.write(`flow: ${payload.flowName}\n`);
  if (payload.runTitle) {
    process.stdout.write(`title: ${payload.runTitle}\n`);
  }
  process.stdout.write(`status: ${payload.status}\n`);
  process.stdout.write(`runDir: ${payload.runDir}\n`);
  if (payload.currentNode) {
    process.stdout.write(`currentNode: ${payload.currentNode}\n`);
  }
  if (payload.statusDetail) {
    process.stdout.write(`statusDetail: ${payload.statusDetail}\n`);
  }
  if (payload.waitingOn) {
    process.stdout.write(`waitingOn: ${payload.waitingOn}\n`);
  }
  process.stdout.write(`${JSON.stringify(payload.outputs, null, 2)}\n`);
}
