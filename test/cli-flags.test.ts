import assert from "node:assert/strict";
import test from "node:test";
import type { ListSessionsRequest } from "@agentclientprotocol/sdk/unstable";
import { Command, InvalidArgumentError } from "commander";
import { AcpClient } from "../src/acp/client.js";
import { registerSessionsCommand } from "../src/cli/command-registration.js";
import { scanCompareArgs } from "../src/cli/compare-args.js";
import type { ResolvedAcpxConfig } from "../src/cli/config.js";
import {
  addExecConfigOption,
  addGlobalFlags,
  addPromptInputOption,
  addSessionNameOption,
  addSessionOption,
  parseAllowedTools,
  parseAuthPolicy,
  parseDaysOlderThan,
  parseHistoryLimit,
  parseMaxTurns,
  parseNonInteractivePermissionPolicy,
  parseNonBlankValue,
  parseNonEmptyValue,
  parseOutputFormat,
  parsePruneBeforeDate,
  parsePromptRetries,
  parseSessionConfigOptionAssignment,
  parseSessionName,
  parseTimeoutSeconds,
  parseTtlSeconds,
  hasExplicitPermissionModeFlag,
  resolveAgentInvocation,
  resolveGlobalFlags,
  resolveOutputPolicy,
  resolvePermissionMode,
  resolvePromptFlags,
  resolveSessionNameFromFlags,
  resolveSessionsListFlags,
  resolveSystemPromptFlag,
} from "../src/cli/flags.js";

function config(overrides: Partial<ResolvedAcpxConfig> = {}): ResolvedAcpxConfig {
  return {
    defaultAgent: "codex",
    defaultPermissions: "approve-reads",
    nonInteractivePermissions: "deny",
    authPolicy: "skip",
    ttlMs: 300_000,
    queueMaxDepth: 16,
    format: "text",
    agents: {},
    auth: {},
    disableExec: false,
    mcpServers: [],
    globalPath: "/tmp/global-config.json",
    projectPath: "/tmp/project-config.json",
    hasGlobalConfig: false,
    hasProjectConfig: false,
    ...overrides,
  };
}

function commandWithOptions(options: Record<string, unknown>): Command {
  const command = new Command();
  for (const [key, value] of Object.entries(options)) {
    command.setOptionValue(key, value);
  }
  return command;
}

function parseCommand(command: Command, argv: string[]): Command {
  command.exitOverride();
  command.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  return command.parse(["node", "acpx", ...argv], { from: "node" });
}

test("resolvePermissionMode honors explicit approve-reads overrides", () => {
  assert.equal(resolvePermissionMode({}, "approve-reads"), "approve-reads");
  assert.equal(resolvePermissionMode({ approveReads: true }, "approve-all"), "approve-reads");
  assert.equal(resolvePermissionMode({ approveAll: true }, "approve-reads"), "approve-all");
  assert.equal(resolvePermissionMode({ denyAll: true }, "approve-all"), "deny-all");
});

test("hasExplicitPermissionModeFlag detects explicit permission grants", () => {
  assert.equal(hasExplicitPermissionModeFlag({}), false);
  assert.equal(hasExplicitPermissionModeFlag({ approveReads: true }), true);
  assert.equal(hasExplicitPermissionModeFlag({ approveAll: true }), true);
  assert.equal(hasExplicitPermissionModeFlag({ denyAll: true }), true);
});

test("resolveSystemPromptFlag returns undefined when neither flag is set", () => {
  assert.equal(resolveSystemPromptFlag({}), undefined);
  assert.equal(resolveSystemPromptFlag({ systemPrompt: "" }), undefined);
  assert.equal(resolveSystemPromptFlag({ appendSystemPrompt: "" }), undefined);
});

test("resolveSystemPromptFlag returns string for --system-prompt", () => {
  assert.equal(
    resolveSystemPromptFlag({ systemPrompt: "you are an obsidian assistant" }),
    "you are an obsidian assistant",
  );
});

test("resolveSystemPromptFlag returns append object for --append-system-prompt", () => {
  assert.deepEqual(resolveSystemPromptFlag({ appendSystemPrompt: "always speak in spanish" }), {
    append: "always speak in spanish",
  });
});

test("resolveSystemPromptFlag rejects combining --system-prompt and --append-system-prompt", () => {
  assert.throws(
    () => resolveSystemPromptFlag({ systemPrompt: "a", appendSystemPrompt: "b" }),
    /Use only one of --system-prompt or --append-system-prompt/,
  );
});

test("flag parsers reject invalid enum values with actionable messages", () => {
  assert.equal(parseOutputFormat("json"), "json");
  assert.throws(() => parseOutputFormat("xml"), /Invalid format "xml".*text, json, quiet/);

  assert.equal(parseAuthPolicy("fail"), "fail");
  assert.throws(() => parseAuthPolicy("prompt"), /Invalid auth policy "prompt".*skip, fail/);

  assert.equal(parseNonInteractivePermissionPolicy("deny"), "deny");
  assert.throws(
    () => parseNonInteractivePermissionPolicy("ask"),
    /Invalid non-interactive permission policy "ask".*deny, fail/,
  );
});

test("numeric flag parsers reject non-finite and out-of-range values", () => {
  assert.equal(parseTimeoutSeconds("1.5"), 1500);
  assert.equal(parseTimeoutSeconds("0.0001"), 1);
  assert.throws(() => parseTimeoutSeconds("0"), /positive number/);
  assert.throws(() => parseTimeoutSeconds("abc"), /positive number/);
  assert.throws(() => parseTimeoutSeconds("2147483.648"), /maximum supported timer delay/);

  assert.equal(parseTtlSeconds("0"), 0);
  assert.equal(parseTtlSeconds("0.0001"), 1);
  assert.equal(parseTtlSeconds("2.25"), 2250);
  assert.throws(() => parseTtlSeconds("-1"), /non-negative/);
  assert.throws(() => parseTtlSeconds("2147483.648"), /maximum supported timer delay/);

  assert.equal(parseMaxTurns("2"), 2);
  assert.throws(() => parseMaxTurns("0"), /positive integer/);
  assert.throws(() => parseMaxTurns("1.5"), /positive integer/);

  assert.equal(parsePromptRetries("0"), 0);
  assert.equal(parsePromptRetries("3"), 3);
  assert.throws(() => parsePromptRetries("-1"), /non-negative integer/);
  assert.throws(() => parsePromptRetries("1.5"), /non-negative integer/);
});

test("string list flag parsers normalize valid values and reject empty entries", () => {
  assert.equal(parseSessionName(" docs "), "docs");
  assert.throws(() => parseSessionName(" "), /must not be empty/);

  assert.equal(parseNonEmptyValue("Model", " sonnet "), "sonnet");
  assert.throws(() => parseNonEmptyValue("Model", " "), /Model must not be empty/);
  assert.throws(() => parseNonBlankValue("Config option value", " \t "), /must not be empty/);
  assert.equal(parseNonBlankValue("Config option value", " compact "), " compact ");
  assert.equal(parseNonBlankValue("Config option value", "compact"), "compact");

  assert.deepEqual(parseAllowedTools(""), []);
  assert.deepEqual(parseAllowedTools("   "), []);
  assert.deepEqual(parseAllowedTools("Read, Edit , Bash"), ["Read", "Edit", "Bash"]);
  assert.throws(() => parseAllowedTools("Read,,Edit"), /without empty entries/);
});

test("session config option assignments preserve values and reject incomplete pairs", () => {
  assert.deepEqual(parseSessionConfigOptionAssignment(" reasoning_effort = xhigh "), {
    configId: "reasoning_effort",
    value: "xhigh",
  });
  assert.deepEqual(parseSessionConfigOptionAssignment("endpoint=https://example.com?a=b"), {
    configId: "endpoint",
    value: "https://example.com?a=b",
  });
  assert.throws(() => parseSessionConfigOptionAssignment("reasoning_effort"), /<key>=<value>/);
  assert.throws(() => parseSessionConfigOptionAssignment("=xhigh"), /<key>=<value>/);
  assert.throws(() => parseSessionConfigOptionAssignment("reasoning_effort="), /<key>=<value>/);
  assert.throws(() => parseSessionConfigOptionAssignment("  =xhigh"), /<key>=<value>/);
  assert.throws(() => parseSessionConfigOptionAssignment("reasoning_effort=   "), /<key>=<value>/);
});

test("history and prune parsers validate positive numbers and dates", () => {
  assert.equal(parseHistoryLimit("3"), 3);
  assert.throws(() => parseHistoryLimit("0"), /positive integer/);
  assert.throws(() => parseHistoryLimit("2.5"), /positive integer/);

  assert.equal(parseDaysOlderThan("14"), 14);
  assert.throws(() => parseDaysOlderThan("0"), /positive integer number of days/);
  assert.throws(() => parseDaysOlderThan("tomorrow"), /positive integer number of days/);

  assert.equal(parsePruneBeforeDate("2026-01-01").toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(parsePruneBeforeDate("2024-02-29").toISOString(), "2024-02-29T00:00:00.000Z");
  assert.equal(parsePruneBeforeDate("0099-01-01T00:00:00Z").getUTCFullYear(), 99);
  assert.equal(
    parsePruneBeforeDate("2024-02-29T23:59:00-05:00").toISOString(),
    "2024-03-01T04:59:00.000Z",
  );
  assert.equal(
    parsePruneBeforeDate("2026-03-01T01:00:00+02:00").toISOString(),
    "2026-02-28T23:00:00.000Z",
  );
  for (const value of [
    "2026-1-1",
    "2024/2/29",
    "2/29/2024",
    "2-29-2024",
    "2/28/2026, 12:00:00 AM",
    "2026-03-01T10:30:10.123Z",
    " February 28, 2026 ",
    "Thu, 29 Feb 2024 23:59:00 GMT",
    "Fri Dec 18 12:00:00 UTC 2026",
    "2026-12-18 12:00:00+00",
    "2026-02-28T23:30:31Z",
    "2026-03-31T23:30:29-11:00",
    "2026-01-01 12:30:00",
    new Date("2026-01-01T00:00:00Z").toString(),
  ]) {
    assert.equal(parsePruneBeforeDate(value).getTime(), Date.parse(value), value);
  }
  assert.throws(() => parsePruneBeforeDate("not-a-date"), /valid date/);
});

test("parsePruneBeforeDate rejects impossible calendar dates instead of rolling over", () => {
  for (const value of [
    "2026-02-30",
    "2026-02-030",
    " 2026-02-30",
    "2026-02-30 ",
    "2026-2-30",
    "2026/2/30",
    "2026/02/30",
    "02/30/2026",
    "2-30-2026",
    "February 30, 2026",
    "2/30/2026, 12:00:00 AM",
    "January 31 2026 00:00 February",
    "Sun Feb 29 12:00:00 UTC 2026",
    "2026-02-30T00:00:00+14:00",
    "Mon Feb 30 2026 00:00:00 GMT+0000 (Coordinated Universal Time)",
    "30 Feb 2026",
    "Sun, 29 Feb 2026 04:00:00 GMT",
    "2026-04-31",
    "2025-02-29",
    "2026-02-30T12:00:00Z",
    "2026-02-30T12:00:00+02:00",
    "0099-02-29T00:00:00Z",
  ]) {
    assert.throws(() => parsePruneBeforeDate(value), /valid date/, value);
  }
});

test("resolvePermissionMode rejects conflicting permission flags", () => {
  assert.throws(
    () => resolvePermissionMode({ approveAll: true, denyAll: true }, "approve-reads"),
    /Use only one permission mode/,
  );
});

test("resolveGlobalFlags validates and normalizes dynamic Commander options", () => {
  const flags = resolveGlobalFlags(
    commandWithOptions({
      agent: "claude",
      cwd: "/repo",
      authPolicy: "fail",
      nonInteractivePermissions: "fail",
      permissionPolicy: '{"defaultAction":"deny"}',
      jsonStrict: true,
      suppressReads: true,
      fs: false,
      terminal: false,
      timeout: 12_000,
      ttl: 34_000,
      verbose: false,
      format: "json",
      model: " opus ",
      allowedTools: ["Read", "Edit"],
      maxTurns: 3,
      systemPrompt: "replace",
      promptRetries: 2,
      approveReads: true,
    }),
    config({ authPolicy: "skip", nonInteractivePermissions: "deny", format: "text" }),
  );

  assert.deepEqual(flags, {
    agent: "claude",
    cwd: "/repo",
    authPolicy: "fail",
    nonInteractivePermissions: "fail",
    permissionPolicy: '{"defaultAction":"deny"}',
    jsonStrict: true,
    suppressReads: true,
    fs: false,
    terminal: false,
    timeout: 12_000,
    ttl: 34_000,
    verbose: false,
    format: "json",
    model: "opus",
    allowedTools: ["Read", "Edit"],
    maxTurns: 3,
    systemPrompt: "replace",
    promptRetries: 2,
    approveAll: undefined,
    approveReads: true,
    denyAll: undefined,
  });
});

test("resolveGlobalFlags ignores malformed dynamic options and keeps typed config defaults", () => {
  const flags = resolveGlobalFlags(
    commandWithOptions({
      agent: 42,
      cwd: false,
      timeout: "12000",
      ttl: "34000",
      format: undefined,
      allowedTools: ["Read", 7],
      maxTurns: "3",
      promptRetries: "2",
    }),
    config({
      authPolicy: "skip",
      nonInteractivePermissions: "deny",
      format: "quiet",
      timeoutMs: 5000,
      ttlMs: 6000,
    }),
  );

  assert.equal(flags.agent, undefined);
  assert.equal(flags.cwd, process.cwd());
  assert.equal(flags.authPolicy, "skip");
  assert.equal(flags.nonInteractivePermissions, "deny");
  assert.equal(flags.timeout, 5000);
  assert.equal(flags.ttl, 6000);
  assert.equal(flags.format, "quiet");
  assert.equal(flags.allowedTools, undefined);
  assert.equal(flags.maxTurns, undefined);
  assert.equal(flags.promptRetries, undefined);
});

test("resolveGlobalFlags preserves boolean flag intent and alias-only policy values", () => {
  const approveAllFlags = resolveGlobalFlags(
    commandWithOptions({
      approveAll: true,
      policy: "policy.json",
      terminal: true,
    }),
    config(),
  );

  assert.equal(approveAllFlags.approveAll, true);
  assert.equal(approveAllFlags.approveReads, undefined);
  assert.equal(approveAllFlags.denyAll, undefined);
  assert.equal(approveAllFlags.permissionPolicy, "policy.json");
  assert.equal(approveAllFlags.terminal, undefined);

  const denyAllFlags = resolveGlobalFlags(
    commandWithOptions({
      denyAll: true,
    }),
    config(),
  );
  assert.equal(denyAllFlags.approveAll, undefined);
  assert.equal(denyAllFlags.denyAll, true);

  const fallbackFormat = resolveGlobalFlags(commandWithOptions({}), config({ format: undefined }));
  assert.equal(fallbackFormat.format, "text");
});

test("resolveGlobalFlags rejects conflicting permission policy aliases", () => {
  assert.throws(
    () =>
      resolveGlobalFlags(
        commandWithOptions({ permissionPolicy: '{"defaultAction":"deny"}', policy: "file" }),
        config(),
      ),
    /Use only one permission policy flag/,
  );
});

test("resolveGlobalFlags rejects blank permission policy options and preserves non-blank spacing", () => {
  const omitted = resolveGlobalFlags(
    commandWithOptions({ permissionPolicy: 42, policy: false }),
    config(),
  );
  assert.equal(omitted.permissionPolicy, undefined);

  assert.equal(
    resolveGlobalFlags(commandWithOptions({ permissionPolicy: " policy.json " }), config())
      .permissionPolicy,
    " policy.json ",
  );
  assert.equal(
    resolveGlobalFlags(commandWithOptions({ policy: " policy.json " }), config()).permissionPolicy,
    " policy.json ",
  );
  assert.equal(
    resolveGlobalFlags(
      commandWithOptions({
        permissionPolicy: '{"defaultAction":"deny"}',
        policy: '{"defaultAction":"deny"}',
      }),
      config(),
    ).permissionPolicy,
    '{"defaultAction":"deny"}',
  );

  for (const options of [
    { permissionPolicy: "" },
    { permissionPolicy: "   " },
    { permissionPolicy: " \t\n " },
    { policy: "" },
    { policy: "   " },
    { policy: " \t\n " },
    { permissionPolicy: "", policy: "" },
    { permissionPolicy: '{"defaultAction":"deny"}', policy: "   " },
    { permissionPolicy: "   ", policy: '{"defaultAction":"deny"}' },
  ]) {
    assert.throws(
      () => resolveGlobalFlags(commandWithOptions(options), config()),
      (error: unknown) =>
        error instanceof InvalidArgumentError &&
        error.message === "Permission policy must not be empty",
    );
  }
});

test("resolveGlobalFlags rejects invalid json-strict combinations", () => {
  assert.throws(
    () => resolveGlobalFlags(commandWithOptions({ jsonStrict: true, format: "text" }), config()),
    /--json-strict requires --format json/,
  );
  assert.throws(
    () =>
      resolveGlobalFlags(
        commandWithOptions({ jsonStrict: true, format: "json", verbose: true }),
        config(),
      ),
    /--json-strict cannot be combined with --verbose/,
  );
});

test("resolveGlobalFlags applies the compare JSON alias before strict validation", () => {
  for (const format of ["text", "quiet"]) {
    const command = commandWithOptions({ format, json: true, jsonStrict: true });
    assert.equal(resolveGlobalFlags(command, config()).format, "json");
  }
  assert.throws(
    () =>
      resolveGlobalFlags(
        commandWithOptions({ format: "text", json: true, jsonStrict: true, verbose: true }),
        config(),
      ),
    /--json-strict cannot be combined with --verbose/,
  );
});

test("compare output discovery skips consumed values and stops at its delimiter", () => {
  assert.deepEqual(
    scanCompareArgs(["fast", "--json", "--format=quiet", "--", "--format", "text"]),
    {
      cwd: undefined,
      json: true,
      format: "quiet",
      promptTokens: ["--format", "text"],
    },
  );
  for (const flag of ["--file", "-f", "--prompt-file"]) {
    assert.deepEqual(scanCompareArgs([flag, "--json", "fast"]), { cwd: undefined });
  }
  assert.deepEqual(scanCompareArgs(["--file=--json", "fast"]), { cwd: undefined });
  assert.deepEqual(scanCompareArgs(["--format", "--json", "fast"]), {
    cwd: undefined,
    format: "--json",
  });
  assert.deepEqual(scanCompareArgs(["--file", "--", "--json", "--", "literal"]), {
    cwd: undefined,
    json: true,
    promptTokens: ["literal"],
  });
  assert.deepEqual(scanCompareArgs(["fast", "--", "--json"]), {
    cwd: undefined,
    promptTokens: ["--json"],
  });
  assert.deepEqual(scanCompareArgs(["--format", "invalid"]), { cwd: undefined, format: "invalid" });
  assert.deepEqual(scanCompareArgs(["--format"]), { cwd: undefined, format: undefined });
});

test("global flag registration parses each supported option", () => {
  const command = parseCommand(addGlobalFlags(new Command()), [
    "--agent",
    "claude",
    "--cwd",
    "/tmp",
    "--auth-policy",
    "fail",
    "--approve-all",
    "--non-interactive-permissions",
    "fail",
    "--permission-policy",
    '{"defaultAction":"deny"}',
    "--format",
    "json",
    "--suppress-reads",
    "--model",
    "sonnet",
    "--allowed-tools",
    "Read,Edit",
    "--max-turns",
    "4",
    "--system-prompt",
    "be precise",
    "--prompt-retries",
    "2",
    "--json-strict",
    "--no-fs",
    "--no-terminal",
    "--timeout",
    "1.5",
    "--ttl",
    "0",
    "--verbose",
  ]);

  assert.deepEqual(command.opts(), {
    agent: "claude",
    cwd: "/tmp",
    authPolicy: "fail",
    approveAll: true,
    nonInteractivePermissions: "fail",
    permissionPolicy: '{"defaultAction":"deny"}',
    format: "json",
    suppressReads: true,
    model: "sonnet",
    allowedTools: ["Read", "Edit"],
    maxTurns: 4,
    systemPrompt: "be precise",
    promptRetries: 2,
    jsonStrict: true,
    fs: false,
    terminal: false,
    timeout: 1500,
    ttl: 0,
    verbose: true,
  });
});

test("global flag registration validates option parsers at parse time", () => {
  assert.throws(
    () => parseCommand(addGlobalFlags(new Command()), ["--auth-policy", "prompt"]),
    /Invalid auth policy/,
  );
  assert.throws(
    () => parseCommand(addGlobalFlags(new Command()), ["--max-turns", "0"]),
    /Max turns must be a positive integer/,
  );
  assert.throws(
    () => parseCommand(addGlobalFlags(new Command()), ["--system-prompt", ""]),
    /System prompt must not be empty/,
  );
  assert.throws(
    () => parseCommand(addGlobalFlags(new Command()), ["--append-system-prompt", ""]),
    /Append system prompt must not be empty/,
  );

  for (const flag of ["--permission-policy", "--policy"]) {
    for (const blank of ["", "   ", " \t\n "]) {
      assert.throws(
        () => parseCommand(addGlobalFlags(new Command()), [flag, blank]),
        /Permission policy must not be empty/,
      );
    }
  }

  assert.equal(
    parseCommand(addGlobalFlags(new Command()), ["--permission-policy", " policy.json "]).opts()
      .permissionPolicy,
    " policy.json ",
  );
  assert.equal(
    parseCommand(addGlobalFlags(new Command()), ["--policy", " policy.json "]).opts().policy,
    " policy.json ",
  );
});

test("session and prompt option registration parse command-local flags", () => {
  const sessionCommand = parseCommand(addSessionOption(new Command()), [
    "--session",
    " docs ",
    "--no-wait",
  ]);
  assert.deepEqual(sessionCommand.opts(), { session: "docs", wait: false });

  const sessionNameCommand = parseCommand(addSessionNameOption(new Command()), ["-s", " review "]);
  assert.deepEqual(sessionNameCommand.opts(), { session: "review" });

  const promptCommand = parseCommand(addPromptInputOption(new Command()), ["--file", "-"]);
  assert.deepEqual(promptCommand.opts(), { file: "-" });

  const execCommand = parseCommand(addExecConfigOption(new Command()), [
    "--config-option",
    "reasoning_effort=high",
    "--config-option",
    "verbosity=terse",
  ]);
  assert.deepEqual(execCommand.opts(), {
    configOption: [
      { configId: "reasoning_effort", value: "high" },
      { configId: "verbosity", value: "terse" },
    ],
  });
});

test("resolveSessionNameFromFlags honors direct and inherited Commander options", () => {
  for (const [argv, expected] of [
    [["cancel"], undefined],
    [["-s", "parent", "cancel"], "parent"],
    [["cancel", "-s", "child"], "child"],
  ] as const) {
    const parent = addSessionNameOption(new Command()).enablePositionalOptions();
    const child = addSessionNameOption(parent.command("cancel")).action(() => {});
    parseCommand(parent, [...argv]);
    assert.equal(resolveSessionNameFromFlags({}, child), expected);
    assert.equal(resolveSessionNameFromFlags({ session: "direct" }, child), "direct");
  }
});

test("prompt flags select explicit child or parent options before parser defaults", () => {
  const cases = [
    { argv: ["prompt"], file: undefined, wait: true },
    { argv: ["-f", " parent file ", "prompt"], file: " parent file ", wait: true },
    { argv: ["prompt", "--file", "child"], file: "child", wait: true },
    { argv: ["-f", "parent", "prompt", "-f", "-"], file: "-", wait: true },
    { argv: ["--no-wait", "prompt"], file: undefined, wait: false },
    { argv: ["prompt", "--no-wait"], file: undefined, wait: false },
    { argv: ["--no-wait", "prompt", "--no-wait"], file: undefined, wait: false },
  ];
  for (const expected of cases) {
    const parent = addPromptInputOption(addSessionOption(new Command())).enablePositionalOptions();
    const child = addPromptInputOption(addSessionOption(parent.command("prompt"))).action(() => {});
    parseCommand(parent, expected.argv);
    const parentBefore = structuredClone(parent.opts());
    const childBefore = structuredClone(child.opts());
    const actual = resolvePromptFlags(child.opts(), child);
    assert.equal(actual.file, expected.file, expected.argv.join(" "));
    assert.equal(actual.wait, expected.wait, expected.argv.join(" "));
    assert.deepEqual(parent.opts(), parentBefore);
    assert.deepEqual(child.opts(), childBefore);
  }
});

test("list flags resolve explicit values from the closest command without merging other options", () => {
  const listOptions = (command: Command) =>
    command.option("--local").option("--cursor <cursor>").option("--filter-cwd <dir>");
  const cases = [
    { argv: ["list"], local: false, cursor: undefined, filterCwd: undefined },
    { argv: ["--local", "list"], local: true, cursor: undefined, filterCwd: undefined },
    { argv: ["list", "--local"], local: true, cursor: undefined, filterCwd: undefined },
    {
      argv: ["--cursor", "parent", "--filter-cwd", "parent-dir", "list"],
      local: false,
      cursor: "parent",
      filterCwd: "parent-dir",
    },
    {
      argv: [
        "--cursor",
        "parent",
        "--filter-cwd",
        "parent-dir",
        "list",
        "--cursor",
        "child",
        "--filter-cwd",
        "child-dir",
      ],
      local: false,
      cursor: "child",
      filterCwd: "child-dir",
    },
  ];
  for (const { argv, ...expected } of cases) {
    const parent = listOptions(new Command())
      .enablePositionalOptions()
      .option("--unrelated <value>");
    const child = listOptions(parent.command("list")).action(() => {});
    parseCommand(parent, ["--unrelated", "keep-local", ...argv]);
    const parentBefore = structuredClone(parent.opts());
    const childBefore = structuredClone(child.opts());
    assert.deepEqual(resolveSessionsListFlags(child.opts(), child), expected);
    assert.deepEqual(parent.opts(), parentBefore);
    assert.deepEqual(child.opts(), childBefore);
  }
});

test("resolveOutputPolicy maps json-strict output behavior", () => {
  assert.deepEqual(resolveOutputPolicy("json", true), {
    format: "json",
    jsonStrict: true,
    suppressReads: false,
    suppressNonJsonStderr: true,
    queueErrorAlreadyEmitted: true,
    suppressSdkConsoleErrors: true,
  });

  assert.deepEqual(resolveOutputPolicy("quiet", false), {
    format: "quiet",
    jsonStrict: false,
    suppressReads: false,
    suppressNonJsonStderr: false,
    queueErrorAlreadyEmitted: false,
    suppressSdkConsoleErrors: true,
  });
});

test("raw-agent resolution distinguishes omission from an explicitly blank command", () => {
  const defaults = config({
    defaultAgent: "fixture",
    agents: { fixture: { command: "default-fixture" } },
  });
  const flags = resolveGlobalFlags(commandWithOptions({}), defaults);
  assert.equal(flags.agent, undefined);
  assert.equal(resolveAgentInvocation(undefined, flags, defaults).agentCommand, "default-fixture");

  for (const agent of ["", " \t\n"]) {
    assert.throws(
      () => resolveGlobalFlags(commandWithOptions({ agent }), defaults),
      InvalidArgumentError,
    );
    for (const positional of [undefined, "fixture"]) {
      assert.throws(
        () => resolveAgentInvocation(positional, { ...flags, agent }, defaults),
        InvalidArgumentError,
      );
    }
  }
});

test("raw-agent resolution rejects a malformed command as a usage error", () => {
  for (const [agent, message] of [
    ["'x", /unterminated quote/],
    ['node "./agent dir/server.mjs', /unterminated quote/],
    ["''", /empty command/],
  ] as const) {
    assert.throws(
      () => resolveGlobalFlags(commandWithOptions({ agent }), config()),
      (error: unknown) => error instanceof InvalidArgumentError && message.test(error.message),
    );
  }
});

test("raw-agent resolution preserves quoting and spaces inside a valid command", () => {
  const agent = '  node "./agent dir/server.mjs" --label "  two words  "  ';
  const flags = resolveGlobalFlags(commandWithOptions({ agent }), config());
  const invocation = resolveAgentInvocation(undefined, flags, config());
  assert.equal(invocation.agentCommand, agent.trim());
  assert.equal(invocation.agentArgv, undefined);
});

test("resolveAgentInvocation rejects conflicting positional and override agents", () => {
  const fallback = resolveAgentInvocation(
    undefined,
    {
      cwd: "/repo",
      nonInteractivePermissions: "deny",
      ttl: 300_000,
      format: "text",
    },
    config({ defaultAgent: undefined }),
  );
  assert.equal(fallback.agentName, "codex");
  assert.match(fallback.agentCommand, /codex-acp/);
  assert.equal(fallback.cwd, "/repo");

  assert.deepEqual(
    resolveAgentInvocation(
      undefined,
      {
        agent: " custom-acp ",
        cwd: "/repo",
        nonInteractivePermissions: "deny",
        ttl: 300_000,
        format: "text",
      },
      config({ defaultAgent: "claude" }),
    ),
    {
      agentName: "claude",
      agentCommand: "custom-acp",
      cwd: "/repo",
    },
  );

  assert.throws(
    () =>
      resolveAgentInvocation(
        "claude",
        {
          agent: "codex",
          cwd: "/repo",
          nonInteractivePermissions: "deny",
          ttl: 300_000,
          format: "text",
        },
        config(),
      ),
    /Do not combine positional agent with --agent override/,
  );
});

test("resolveAgentInvocation ignores inherited agent entries and preserves explicit ones", () => {
  const flags = {
    cwd: process.cwd(),
    nonInteractivePermissions: "deny" as const,
    ttl: 300_000,
    format: "text" as const,
  };
  for (const name of ["constructor", "__proto__", "toString"]) {
    assert.deepEqual(resolveAgentInvocation(name, flags, config()), {
      agentName: name,
      agentCommand: name,
      cwd: process.cwd(),
    });
    const agents = Object.fromEntries([
      [name.toLowerCase(), { command: "custom-agent", argv: ["custom-agent"] }],
    ]);
    assert.deepEqual(resolveAgentInvocation(name, flags, config({ agents })), {
      agentName: name,
      agentCommand: "custom-agent",
      agentArgv: ["custom-agent"],
      cwd: process.cwd(),
    });
  }
});

test("resolveAgentInvocation applies canonical config overrides through aliases", () => {
  assert.deepEqual(
    resolveAgentInvocation(
      "factory-droid",
      {
        cwd: "/repo",
        nonInteractivePermissions: "deny",
        ttl: 300_000,
        format: "text",
      },
      config({
        agents: {
          droid: {
            command: '"C:\\\\tools\\\\droid.exe" "--acp"',
            argv: ["C:\\tools\\droid.exe", "--acp"],
          },
        },
      }),
    ),
    {
      agentName: "factory-droid",
      agentCommand: '"C:\\\\tools\\\\droid.exe" "--acp"',
      agentArgv: ["C:\\tools\\droid.exe", "--acp"],
      cwd: "/repo",
    },
  );
});

test("flow config option defaults use the exec parser and accurate help", () => {
  const description = "Default ACP session config option for flow nodes (repeatable)";
  const command = parseCommand(addExecConfigOption(new Command(), description), [
    "--config-option",
    "reasoning_effort=low",
    "--config-option",
    "reasoning_effort=medium",
  ]);
  assert.deepEqual(command.opts().configOption, [
    { configId: "reasoning_effort", value: "low" },
    { configId: "reasoning_effort", value: "medium" },
  ]);
  assert.equal(command.options[0].description, description);
  assert.ok(addExecConfigOption(new Command()).options[0].description.includes("one-shot prompt"));
});

test("session-list registration preserves opaque cursors through request construction", async (t) => {
  const requests: ListSessionsRequest[] = [];
  let starts = 0;
  t.mock.method(AcpClient.prototype, "start", async function (this: AcpClient) {
    starts += 1;
    Object.assign(this, {
      initResult: { agentCapabilities: { sessionCapabilities: { list: {} } } },
      connection: {
        agent: {
          request: async (method: string, params: ListSessionsRequest) => {
            assert.equal(method, "session/list");
            requests.push(structuredClone(params));
            return { sessions: [] };
          },
        },
      },
    });
  });
  t.mock.method(AcpClient.prototype, "close", async () => {});
  t.mock.method(process.stdout, "write", () => true);
  try {
    for (const placement of ["parent", "child"] as const) {
      for (const cursor of [undefined, "page-2", " page-2 ", "", " \t "]) {
        const program = addGlobalFlags(new Command("acpx")).exitOverride();
        program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
        registerSessionsCommand(
          program,
          "fixture",
          config({ defaultAgent: "fixture", agents: { fixture: { command: "must-not-launch" } } }),
        );
        const cursorArgs = cursor === undefined ? [] : ["--cursor", cursor];
        const args =
          placement === "parent"
            ? ["sessions", ...cursorArgs, "list"]
            : ["sessions", "list", ...cursorArgs];
        const before = requests.length;
        const startsBefore = starts;
        if (cursor !== undefined && !cursor.trim()) {
          await assert.rejects(program.parseAsync(args, { from: "user" }), {
            code: "commander.invalidArgument",
          });
          assert.equal(requests.length, before);
          assert.equal(starts, startsBefore);
        } else {
          await program.parseAsync(args, { from: "user" });
          assert.equal(requests.length, before + 1);
          assert.deepEqual(requests[before], cursor === undefined ? {} : { cursor });
        }
      }
    }
  } finally {
    t.mock.restoreAll();
  }
});
