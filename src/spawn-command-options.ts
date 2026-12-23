import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function readWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const matchedKey = Object.keys(env).find((entry) => entry.toUpperCase() === key);
  return matchedKey ? env[matchedKey] : undefined;
}

function windowsExecutableExtensions(env: NodeJS.ProcessEnv): string[] {
  return (readWindowsEnvValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
}

function commandCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  const commandExtension = path.extname(command);
  if (commandExtension.length > 0) {
    return [command];
  }
  return windowsExecutableExtensions(env).map((extension) => `${command}${extension}`);
}

function commandHasPath(command: string): boolean {
  return command.includes("/") || command.includes("\\") || path.isAbsolute(command);
}

function resolveWindowsPathCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): string | undefined {
  const candidates = commandCandidates(command, env);
  const pathValue = readWindowsEnvValue(env, "PATH");
  if (!pathValue) {
    return undefined;
  }

  for (const directory of pathValue.split(";")) {
    const resolved = findExistingCommandInDirectory(directory, candidates, cwd);
    if (resolved) {
      return resolved;
    }
  }

  return undefined;
}

function findExistingCommandInDirectory(
  directory: string,
  candidates: string[],
  cwd?: string,
): string | undefined {
  const trimmedDirectory = directory.trim();
  if (trimmedDirectory.length === 0) {
    return undefined;
  }

  return candidates
    .map((candidate) => fromWorkingDirectory(path.join(trimmedDirectory, candidate), cwd))
    .find((resolved) => fs.existsSync(resolved));
}

function fromWorkingDirectory(value: string, cwd?: string): string {
  return cwd !== undefined && !path.isAbsolute(value) ? path.resolve(cwd, value) : value;
}

function resolveWindowsWrapperToken(token: string, wrapperPath: string): string | undefined {
  const relative = token.match(/%~?dp0%?\s*[\\/]*(.*)$/i)?.[1]?.trim();
  if (!relative) {
    return undefined;
  }
  const candidate = path.resolve(
    path.dirname(wrapperPath),
    relative.replace(/[\\/]+/g, path.sep).replace(/^[\\/]+/, ""),
  );
  return path.extname(candidate).toLowerCase() === ".exe" && fs.existsSync(candidate)
    ? candidate
    : undefined;
}

function resolveWindowsWrapperExecutable(wrapperPath: string): string | undefined {
  if (!fs.existsSync(wrapperPath)) {
    return undefined;
  }

  try {
    const content = fs.readFileSync(wrapperPath, "utf8");
    return [...content.matchAll(/"([^"\r\n]*)"/g)]
      .map((match) => resolveWindowsWrapperToken(match[1] ?? "", wrapperPath))
      .find((candidate): candidate is string => candidate !== undefined);
  } catch {
    // Ignore unreadable wrapper scripts and let callers use their fallback.
    return undefined;
  }
}

export function resolveWindowsCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string | undefined {
  const candidates = commandCandidates(command, env);

  if (commandHasPath(command)) {
    return candidates
      .map((candidate) => fromWorkingDirectory(candidate, cwd))
      .find((candidate) => fs.existsSync(candidate));
  }

  return resolveWindowsPathCommand(command, env, cwd);
}

/**
 * Resolve a Windows command to a native executable suitable for direct spawn.
 *
 * Batch and PowerShell shims are intentionally rejected unless they point at a
 * real `.exe` entrypoint. Callers that need shell execution should use the
 * command-specific shell policy instead.
 */
export function resolveWindowsExecutablePath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string | undefined {
  const resolved = resolveWindowsCommand(command, env, cwd);
  if (!resolved) {
    return undefined;
  }

  const absolute = path.resolve(resolved);
  const extension = path.extname(absolute).toLowerCase();
  if (extension === ".exe") {
    return absolute;
  }
  if (extension !== ".cmd" && extension !== ".bat" && extension !== ".ps1") {
    return undefined;
  }

  const siblingExecutable = `${absolute.slice(0, -extension.length)}.exe`;
  return fs.existsSync(siblingExecutable)
    ? siblingExecutable
    : resolveWindowsWrapperExecutable(absolute);
}

function shouldUseWindowsBatchShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): boolean {
  if (platform !== "win32") {
    return false;
  }
  const resolvedCommand = resolveWindowsCommand(command, env, cwd) ?? command;
  const ext = path.extname(resolvedCommand).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

export type AgentSpawnCommand = {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
};

const CMD_META_CHAR_RE = /([()\][%!^"`<>&|;, *?])/gu;
const CMD_SHIM_RE = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/iu;

function escapeCmdCommand(value: string): string {
  return value.replace(CMD_META_CHAR_RE, "^$1");
}

function escapeCmdArgument(value: string, doubleEscapeMeta: boolean): string {
  const quoted = `"${escapeBackslashesForQuoting(value)}"`;
  const escaped = quoted.replace(CMD_META_CHAR_RE, "^$1");
  return doubleEscapeMeta ? escaped.replace(CMD_META_CHAR_RE, "^$1") : escaped;
}

function escapeBackslashesForQuoting(value: string): string {
  let result = "";
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    result += "\\".repeat(char === '"' ? backslashes * 2 + 1 : backslashes) + char;
    backslashes = 0;
  }
  return result + "\\".repeat(backslashes * 2);
}

export function buildAgentSpawnCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): AgentSpawnCommand {
  if (!shouldUseWindowsBatchShell(command, platform, env, cwd)) {
    return { command, args: [...args] };
  }
  const resolvedCommand = path.win32.normalize(resolveWindowsCommand(command, env, cwd) ?? command);
  const doubleEscapeMeta = CMD_SHIM_RE.test(resolvedCommand);
  const shellCommand = [
    escapeCmdCommand(resolvedCommand),
    ...args.map((arg) => escapeCmdArgument(arg, doubleEscapeMeta)),
  ].join(" ");
  return {
    command: readWindowsEnvValue(env, "COMSPEC") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${shellCommand}"`],
    windowsVerbatimArguments: true,
  };
}

export function buildSpawnCommandOptions(
  command: string,
  options: Parameters<typeof spawn>[2],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Parameters<typeof spawn>[2] {
  if (!shouldUseWindowsBatchShell(command, platform, env, cwd)) {
    return options;
  }
  return {
    ...options,
    shell: true,
  };
}

export type TerminalSpawnCommand = {
  command: string;
  args: string[];
  killProcessGroup: boolean;
};

export function buildTerminalSpawnCommand(
  command: string,
  args: string[] | undefined,
): TerminalSpawnCommand {
  return { command, args: args ?? [], killProcessGroup: false };
}

export function buildTerminalShellSpawnCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): TerminalSpawnCommand {
  if (platform === "win32") {
    return { command: "cmd.exe", args: ["/d", "/s", "/c", command], killProcessGroup: true };
  }
  return { command: "/bin/sh", args: ["-c", command], killProcessGroup: true };
}

/**
 * Directories named by a PATH value. Empty segments are omitted: a shell would
 * treat them as the working directory, and this lookup must not.
 */
function searchPathDirectories(pathValue: string, separator = path.delimiter): string[] {
  return pathValue
    .split(separator)
    .map((directory) => directory.trim())
    .filter((directory) => directory.length > 0);
}

/** Whether PATH names at least one directory. A value of only separators does not. */
export function hasSearchDirectory(
  pathValue: string | undefined,
  separator = path.delimiter,
): boolean {
  return pathValue !== undefined && searchPathDirectories(pathValue, separator).length > 0;
}

/** Finds an installed entrypoint without executing it. */
export function resolveInstalledExecutable(
  command: string,
  { env, cwd }: { env: NodeJS.ProcessEnv; cwd: string } = {
    env: process.env,
    cwd: process.cwd(),
  },
): string | undefined {
  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand(command, env, cwd);
    return resolved && fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
      ? path.resolve(resolved)
      : undefined;
  }
  const candidates = command.includes("/")
    ? [path.resolve(cwd, command)]
    : searchPathDirectories(env.PATH ?? "").map((directory) =>
        path.resolve(cwd, directory, command),
      );
  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}
