import type {
  SessionConnectionOptions,
  SessionCreateOptions,
} from "../session/execution/contracts.js";
import type { ResolvedAcpxConfig } from "./config.js";
import type { GlobalFlags } from "./flags.js";

export function sessionOptionsFromGlobalFlags(
  globalFlags: GlobalFlags,
): NonNullable<SessionCreateOptions["sessionOptions"]> {
  return {
    model: globalFlags.model,
    allowedTools: globalFlags.allowedTools,
    maxTurns: globalFlags.maxTurns,
    systemPrompt: globalFlags.systemPrompt,
  };
}

export function sessionConnectionOptions(
  globalFlags: GlobalFlags,
  config: ResolvedAcpxConfig,
): SessionConnectionOptions {
  return {
    mcpServers: config.mcpServers,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    fs: globalFlags.fs,
    terminal: globalFlags.terminal,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
  };
}
