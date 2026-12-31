import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { InvalidArgumentError } from "commander";
import { renderArgvIdentity } from "../src/acp/client-process.js";
import { AGENT_REGISTRY } from "../src/agent-registry.js";
import {
  formatPromptSessionBannerLine,
  parseAllowedTools,
  parseMaxTurns,
  parseTtlSeconds,
} from "../src/cli.js";
import { classifySessionConnectionStatus } from "../src/cli/output/render.js";
import type { SessionRecord } from "../src/types.js";
import {
  cleanupOwnerArtifacts,
  closeServer,
  listenServer,
  queuePaths,
  startKeeperProcess,
  stopProcess,
  writeQueueOwnerLock,
} from "./queue-test-helpers.js";
import {
  fileExists,
  makeSessionRecord as makeSessionRecordFixture,
  sessionFilePath,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";

const CLI_PATH = fileURLToPath(
  new URL(`../src/cli${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
function readPackageVersionForTest(): string {
  const candidates = [
    fileURLToPath(new URL("../package.json", import.meta.url)),
    fileURLToPath(new URL("../../package.json", import.meta.url)),
    path.join(process.cwd(), "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version;
      }
    } catch {
      // continue searching
    }
  }
  throw new Error("package.json version is missing");
}

const PACKAGE_VERSION = readPackageVersionForTest();
const MOCK_AGENT_COMMAND = `node ${JSON.stringify(MOCK_AGENT_PATH)}`;
const MOCK_AGENT_IGNORING_SIGTERM = `${MOCK_AGENT_COMMAND} --ignore-sigterm`;
const MOCK_CODEX_AGENT_WITH_RUNTIME_SESSION_ID = `${MOCK_AGENT_COMMAND} --codex-session-id codex-runtime-session`;
const MOCK_CLAUDE_AGENT_WITH_RUNTIME_SESSION_ID = `${MOCK_AGENT_COMMAND} --claude-session-id claude-runtime-session`;
const MOCK_AGENT_WITH_LOAD_RUNTIME_SESSION_ID = `${MOCK_AGENT_COMMAND} --supports-load-session --load-runtime-session-id loaded-runtime-session`;
const MOCK_AGENT_WITH_DISTINCT_CREATE_AND_LOAD_RUNTIME_SESSION_IDS =
  `${MOCK_AGENT_COMMAND} --runtime-session-id fresh-runtime-session ` +
  "--supports-load-session --load-runtime-session-id resumed-runtime-session";
const MOCK_AGENT_WITH_LOAD_FALLBACK = `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-fails-on-empty`;
const MOCK_AGENT_WITH_LOAD_SESSION_NOT_FOUND = `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-not-found`;
const MOCK_AGENT_WITH_LOAD_FALLBACK_AND_MODE_FAILURE = `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-fails-on-empty --set-session-mode-fails`;
const MOCK_AGENT_WITH_SET_MODE_INVALID_PARAMS = `${MOCK_AGENT_COMMAND} --set-session-mode-invalid-params`;
const MOCK_AGENT_WITH_SET_CONFIG_INVALID_PARAMS = `${MOCK_AGENT_COMMAND} --set-session-config-invalid-params`;

type CliRunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

type ParsedAcpError = {
  code?: number;
  message?: string;
  data?: Record<string, unknown> & {
    acpxCode?: string;
    detailCode?: string;
    origin?: string;
    sessionId?: string;
  };
};

test("CLI --version prints package version", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(["--version"], homeDir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr.trim(), "");
    assert.equal(result.stdout.trim(), PACKAGE_VERSION);
  });
});

test("CLI --version prints package version with top-level output flags", async () => {
  await withTempHome(async (homeDir) => {
    const before = await runCli(["--format", "quiet", "--version"], homeDir);
    assert.equal(before.code, 0, before.stderr);
    assert.equal(before.stderr.trim(), "");
    assert.equal(before.stdout.trim(), PACKAGE_VERSION);

    const after = await runCli(["--json-strict", "--version"], homeDir);
    assert.equal(after.code, 0, after.stderr);
    assert.equal(after.stderr.trim(), "");
    assert.equal(after.stdout.trim(), PACKAGE_VERSION);
  });
});

test("exec treats --version after end-of-options as prompt text", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "quiet", "exec", "--", "--version"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /unrecognized prompt: --version/);
    assert.notEqual(result.stdout.trim(), PACKAGE_VERSION);
  });
});

test("config commands accept command-local --format json", async () => {
  await withTempHome(async (homeDir) => {
    const show = await runCli(["config", "show", "--format", "json"], homeDir);
    assert.equal(show.code, 0, show.stderr);
    const showPayload = JSON.parse(show.stdout.trim()) as Record<string, unknown>;
    assert.equal(showPayload.defaultAgent, "codex");

    const init = await runCli(["config", "init", "--format", "json"], homeDir);
    assert.equal(init.code, 0, init.stderr);
    const initPayload = JSON.parse(init.stdout.trim()) as Record<string, unknown>;
    assert.equal(initPayload.created, true);
    assert.equal(typeof initPayload.path, "string");
  });
});

test("config command-local --format json applies to early errors", async () => {
  await withTempHome(async (homeDir) => {
    for (const args of [
      ["config", "show", "--format", "json", "--bogus"],
      ["config", "init", "--format=json", "--bogus"],
      // A consumed option-looking value must not replace the prior selection.
      ["config", "show", "--format", "json", "--format", "--format=quiet"],
      // A rejected padded inline repeat keeps the earlier valid selection.
      ["config", "show", "--format", "json", "--format= quiet "],
    ]) {
      const result = await runCli(args, homeDir);
      assert.equal(result.code, 2, args.join(" "));
      assert.equal(parseSingleAcpErrorLine(result.stdout).data?.acpxCode, "USAGE");
    }
    for (const args of [
      ["config", "show", "--format", "quiet", "--format", "--format=json"],
      ["--format", "quiet", "config", "show", "--format", "json", "--bogus"],
      ["config", "show", "--", "--format", "json"],
      ["sessions", "show", "--format", "json"],
      // A padded inline value must not invent a JSON selection.
      ["config", "show", "--format", "quiet", "--format= json "],
    ]) {
      const result = await runCli(args, homeDir);
      assert.equal(result.code, 2, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
    }

    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".acpx", "config.json"), "{broken");
    const broken = await runCli(["config", "show", "--format", "json"], homeDir);
    assert.equal(broken.code, 1);
    assert.equal(parseSingleAcpErrorLine(broken.stdout).data?.acpxCode, "RUNTIME");
    assert.equal(broken.stderr, "");
  });
});

test("bootstrap uses the final cwd and MCP config across repeated flag spellings", async (t) => {
  for (const firstInline of [false, true]) {
    for (const lastInline of [false, true]) {
      await t.test(`first inline=${firstInline}, last inline=${lastInline}`, async () => {
        await withTempHome(async (homeDir) => {
          const first = path.join(homeDir, "first");
          const last = path.join(homeDir, "last");
          await fs.mkdir(first);
          await fs.mkdir(last);
          await fs.writeFile(
            path.join(first, ".acpxrc.json"),
            '{"defaultPermissions":"approve-all"}',
          );
          await fs.writeFile(path.join(last, ".acpxrc.json"), '{"defaultPermissions":"deny-all"}');
          await fs.writeFile(path.join(last, "job.json"), '{"mcpServers":[]}');
          const flag = (name: string, value: string, inline: boolean) =>
            inline ? [`${name}=${value}`] : [name, value];
          const result = await runCli(
            [
              ...flag("--cwd", first, firstInline),
              ...flag("--mcp-config", "missing.json", firstInline),
              ...flag("--mcp-config", "job.json", lastInline),
              ...flag("--cwd", last, lastInline),
              "--format",
              "json",
              "config",
              "show",
            ],
            homeDir,
          );
          assert.equal(result.code, 0, result.stderr);
          const shown = JSON.parse(result.stdout) as {
            defaultPermissions: string;
            paths: { project: string; mcp: string };
          };
          assert.equal(shown.defaultPermissions, "deny-all");
          assert.equal(shown.paths.project, path.join(last, ".acpxrc.json"));
          assert.equal(shown.paths.mcp, path.join(last, "job.json"));
        });
      });
    }
  }
});

test("configured agents named like top-level commands do not break the CLI", async () => {
  await withTempHome(async (homeDir) => {
    const project = path.join(homeDir, "project");
    await fs.mkdir(project);
    await fs.writeFile(
      path.join(project, ".acpxrc.json"),
      '{"agents":{"status":{"argv":["./bin/agent"]},"sessions":{"argv":["./bin/agent"]}}}',
    );

    const shown = await runCli(["--cwd", project, "--format", "json", "config", "show"], homeDir);
    assert.equal(shown.code, 0, shown.stderr || shown.stdout);
    const config = JSON.parse(shown.stdout) as { agents: Record<string, unknown> };
    assert.ok(Object.hasOwn(config.agents, "status"));
    assert.ok(Object.hasOwn(config.agents, "sessions"));

    const listed = await runCli(["--cwd", project, "sessions", "list", "--local"], homeDir);
    assert.equal(listed.code, 0, listed.stderr);
    assert.doesNotMatch(listed.stderr, /already have command/);
  });
});

test("bootstrap applies the final cwd permission policy to actual agent writes", async () => {
  await withTempHome(async (homeDir) => {
    const first = path.join(homeDir, "first");
    const last = path.join(homeDir, "last");
    await fs.mkdir(first);
    await fs.mkdir(last);
    const agents = { fixture: { argv: [process.execPath, MOCK_AGENT_PATH] } };
    await fs.writeFile(
      path.join(first, ".acpxrc.json"),
      JSON.stringify({ agents, defaultPermissions: "approve-all" }),
    );
    await fs.writeFile(
      path.join(last, ".acpxrc.json"),
      JSON.stringify({ agents, defaultPermissions: "deny-all" }),
    );
    const target = path.join(last, "sentinel.txt");
    const result = await runCli(
      [
        "--cwd",
        first,
        `--cwd=${last}`,
        "--format",
        "json",
        "fixture",
        "exec",
        `write ${target} denied`,
      ],
      homeDir,
    );
    assert.equal(result.code, 5, result.stdout + result.stderr);
    await assert.rejects(fs.access(target), { code: "ENOENT" });
  });
});

test("bootstrap preserves empty and whitespace cwd values and skips other flag values", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, " workspace ");
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, ".acpxrc.json"), '{"defaultPermissions":"deny-all"}');
    for (const args of [
      ["--cwd", homeDir, "--cwd="],
      ["--system-prompt", "--cwd", "--cwd", cwd],
      ["--system-prompt", "--", `--cwd=${cwd}`],
    ]) {
      const result = await runCli([...args, "--format", "json", "config", "show"], homeDir, {
        cwd,
      });
      assert.equal(result.code, 0, result.stderr);
      const shown = JSON.parse(result.stdout) as {
        defaultPermissions: string;
        paths: { project: string };
      };
      assert.equal(shown.defaultPermissions, "deny-all");
      assert.equal(
        await fs.realpath(shown.paths.project),
        await fs.realpath(path.join(cwd, ".acpxrc.json")),
      );
    }
  });
});

test("bootstrap errors respect explicit output formats", async (t) => {
  for (const failure of ["global-json", "project-json", "typed", "mcp"]) {
    for (const format of ["text", "json", "strict", "quiet"]) {
      await t.test(`${failure} with ${format}`, async () => {
        await withTempHome(async (homeDir) => {
          const cwd = path.join(homeDir, "workspace");
          await fs.mkdir(cwd);
          const extra: string[] = [];
          if (failure === "global-json") {
            await fs.mkdir(path.join(homeDir, ".acpx"));
            await fs.writeFile(path.join(homeDir, ".acpx", "config.json"), "{");
          } else if (failure === "mcp") {
            extra.push("--mcp-config", "missing.json");
          } else {
            await fs.writeFile(
              path.join(cwd, ".acpxrc.json"),
              failure === "typed" ? '{"timeout":0}' : "{",
            );
          }
          const flags =
            format === "strict" ? ["--format", "json", "--json-strict"] : ["--format", format];
          const result = await runCli(
            ["--cwd", cwd, ...extra, ...flags, "config", "show"],
            homeDir,
          );
          assert.equal(result.code, 1);
          if (format === "json" || format === "strict") {
            const error = parseSingleAcpErrorLine(result.stdout);
            assert.equal(error.data?.acpxCode, "RUNTIME");
            assert.equal(error.data?.origin, "cli");
            assert.equal(result.stderr, "");
          } else {
            assert.equal(result.stdout, "");
            assert.doesNotMatch(result.stderr, /\n\s+at |Node\.js v/u);
            assert.match(result.stderr, /config|MCP|Invalid JSON/u);
            if (format === "quiet") {
              assert.match(result.stderr, /^\[acpx\] error: RUNTIME .+\n$/u);
            }
          }
        });
      });
    }
  }
});

test("bootstrap keeps version independent of config and applies loaded output defaults", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd);
    const configPath = path.join(cwd, ".acpxrc.json");
    await fs.writeFile(configPath, "{");
    const version = await runCli(["--cwd", cwd, "--format", "quiet", "--version"], homeDir);
    assert.equal(version.code, 0, version.stderr);
    assert.equal(version.stdout.trim(), PACKAGE_VERSION);
    for (const format of ["json", "quiet"]) {
      await fs.writeFile(configPath, JSON.stringify({ format }));
      const result = await runCli(["--cwd", cwd, "codex", "hello"], homeDir);
      assert.equal(result.code, 4);
      if (format === "json") {
        assert.equal(parseSingleAcpErrorLine(result.stdout).data?.acpxCode, "NO_SESSION");
        assert.equal(result.stderr, "");
      } else {
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^\[acpx\] error: NO_SESSION /u);
      }
    }
  });
});

test("top-level output flag detection stops at the first command token", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(["codex", "--json-strict"], homeDir);
    assert.equal(result.code, 2);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /unknown option '--json-strict'/);
  });
});

test("subcommand usage errors exit 2 and honor --format json", async () => {
  await withTempHome(async (homeDir) => {
    const text = await runCli(["codex", "exec", "--bogus", "hi"], homeDir);
    assert.equal(text.code, 2);
    assert.match(text.stderr, /unknown option '--bogus'/);

    const json = await runCli(["--format", "json", "sessions", "list", "--bogus"], homeDir);
    assert.equal(json.code, 2);
    const error = parseSingleAcpErrorLine(json.stdout);
    assert.equal(error.data?.acpxCode, "USAGE");
    assert.match(error.message ?? "", /unknown option '--bogus'/);
  });
});

test(
  "CLI exits cleanly when stdout pipe closes early",
  { skip: process.platform === "win32" },
  async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });

      const result = await runShell(
        '"$NODE" "$CLI_PATH" --cwd "$WORK" --approve-all --agent "$MOCK_AGENT" exec "echo pipe-ok" | grep -q pipe-ok',
        {
          HOME: homeDir,
          NODE: process.execPath,
          CLI_PATH,
          WORK: cwd,
          MOCK_AGENT: MOCK_AGENT_COMMAND,
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /EPIPE|Unhandled 'error'/);
    });
  },
);

function parseSingleAcpErrorLine(stdout: string): ParsedAcpError {
  const payload = JSON.parse(stdout.trim()) as {
    jsonrpc?: string;
    error?: ParsedAcpError;
  };
  assert.equal(payload.jsonrpc, "2.0");
  assert.equal(typeof payload.error, "object");
  return payload.error ?? {};
}

function parseJsonRpcLines(stdout: string): Array<Record<string, unknown>> {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert(lines.length > 0, "expected at least one stdout line");
  return lines.map((line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.jsonrpc, "2.0");
    return parsed;
  });
}

test("parseTtlSeconds parses and rounds valid numeric values", () => {
  assert.equal(parseTtlSeconds("30"), 30_000);
  assert.equal(parseTtlSeconds("0"), 0);
  assert.equal(parseTtlSeconds("1.49"), 1_490);
});

test("parseTtlSeconds rejects non-numeric values", () => {
  assert.throws(() => parseTtlSeconds("abc"), InvalidArgumentError);
});

test("parseTtlSeconds rejects negative values", () => {
  assert.throws(() => parseTtlSeconds("-1"), InvalidArgumentError);
});

test("parseAllowedTools parses empty and comma-separated values", () => {
  assert.deepEqual(parseAllowedTools(""), []);
  assert.deepEqual(parseAllowedTools("Read,Grep, Glob"), ["Read", "Grep", "Glob"]);
});

test("parseAllowedTools rejects empty entries", () => {
  assert.throws(() => parseAllowedTools("Read,,Grep"), InvalidArgumentError);
});

test("parseMaxTurns accepts positive integers and rejects invalid values", () => {
  assert.equal(parseMaxTurns("3"), 3);
  assert.throws(() => parseMaxTurns("0"), InvalidArgumentError);
  assert.throws(() => parseMaxTurns("1.5"), InvalidArgumentError);
});

test("formatPromptSessionBannerLine prints single-line prompt banner for matching cwd", () => {
  const record = makeSessionRecord({
    acpxRecordId: "abc123",
    acpSessionId: "abc123",
    agentCommand: "agent-a",
    cwd: "/home/user/project",
    name: "calm-forest",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    closed: false,
  });

  const line = formatPromptSessionBannerLine(record, "/home/user/project");
  assert.equal(line, "[acpx] session calm-forest (abc123) · /home/user/project · agent starting");
});

test("formatPromptSessionBannerLine reports a live queue owner as connected", () => {
  const record = makeSessionRecord({
    acpxRecordId: "abc123",
    acpSessionId: "abc123",
    agentCommand: "agent-a",
    cwd: "/home/user/project",
    name: "calm-forest",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    closed: false,
  });

  const line = formatPromptSessionBannerLine(record, "/home/user/project", "connected");
  assert.equal(line, "[acpx] session calm-forest (abc123) · /home/user/project · agent connected");
});

test("session banner status distinguishes cold start from an unreachable owner", () => {
  assert.equal(classifySessionConnectionStatus({ healthy: true, hasLease: true }), "connected");
  assert.equal(classifySessionConnectionStatus({ healthy: false, hasLease: false }), "starting");
  assert.equal(
    classifySessionConnectionStatus({ healthy: false, hasLease: true }),
    "needs reconnect",
  );
});

test("formatPromptSessionBannerLine includes routed-from path when cwd differs", () => {
  const record = makeSessionRecord({
    acpxRecordId: "abc123",
    acpSessionId: "abc123",
    agentCommand: "agent-a",
    cwd: "/home/user/project",
    name: "calm-forest",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    closed: false,
  });

  const line = formatPromptSessionBannerLine(record, "/home/user/project/src/auth");
  assert.equal(
    line,
    "[acpx] session calm-forest (abc123) · /home/user/project (routed from ./src/auth) · agent starting",
  );
});

test("formatPromptSessionBannerLine prefixes a hidden child with the current-directory component", () => {
  const cwd = path.resolve("project");
  const record = makeSessionRecord({
    acpxRecordId: "hidden-child",
    acpSessionId: "hidden-child",
    agentCommand: "agent-a",
    cwd,
  });
  const currentCwd = path.join(cwd, ".cache");
  const line = formatPromptSessionBannerLine(record, currentCwd);
  assert.ok(line.includes(`(routed from .${path.sep}.cache)`), line);
});

test("CLI resolves unknown subcommand names as raw agent commands", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const session = makeSessionRecord({
      acpxRecordId: "custom-session",
      acpSessionId: "custom-session",
      agentCommand: "custom-agent",
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });
    await writeSessionRecord(homeDir, session);

    const result = await runCli(
      ["--cwd", cwd, "--format", "quiet", "custom-agent", "sessions", "--local"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /custom-session/);
  });
});

test("CLI finds claude sessions saved under the previous built-in command", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const previousCommand = "npx -y @agentclientprotocol/claude-agent-acp@^0.76.0";
    await writeSessionRecord(homeDir, {
      acpxRecordId: "saved-before-upgrade",
      acpSessionId: "saved-before-upgrade",
      agentCommand: previousCommand,
      agentArgv: ["npx", "-y", "@agentclientprotocol/claude-agent-acp@^0.76.0"],
      cwd,
      closed: false,
    });

    for (const agentArgs of [["claude"], ["--agent", previousCommand]]) {
      const result = await runCli(
        ["--cwd", cwd, "--format", "json", ...agentArgs, "sessions", "show"],
        homeDir,
      );

      assert.equal(result.code, 0, `${agentArgs.join(" ")}\n${result.stderr}`);
      const shown = JSON.parse(result.stdout) as { acpxRecordId?: string; agentCommand?: string };
      assert.equal(shown.acpxRecordId, "saved-before-upgrade");
      assert.equal(shown.agentCommand, AGENT_REGISTRY.claude);
    }
  });
});

test("CLI selects the most recently used of colliding upgraded and current claude sessions", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const previousCommand = "npx -y @agentclientprotocol/claude-agent-acp@^0.60.0";
    const records = [
      ["older-upgraded", previousCommand, "2026-01-01T00:00:00.000Z"],
      ["newer-current", AGENT_REGISTRY.claude, "2026-01-02T00:00:00.000Z"],
    ] as const;
    for (const [id, agentCommand, lastUsedAt] of records) {
      await writeSessionRecord(homeDir, {
        acpxRecordId: id,
        acpSessionId: id,
        agentCommand,
        cwd,
        lastUsedAt,
        closed: false,
      });
    }

    for (const agentArgs of [["claude"], ["--agent", previousCommand]]) {
      const shown = await runCli(
        ["--cwd", cwd, "--format", "json", ...agentArgs, "sessions", "show"],
        homeDir,
      );
      assert.equal(shown.code, 0, shown.stderr);
      assert.equal(
        (JSON.parse(shown.stdout) as { acpxRecordId?: string }).acpxRecordId,
        "newer-current",
      );

      const listed = await runCli(
        ["--cwd", cwd, "--format", "quiet", ...agentArgs, "sessions", "list", "--local"],
        homeDir,
      );
      assert.equal(listed.code, 0, listed.stderr);
      assert.match(listed.stdout, /older-upgraded/);
      assert.match(listed.stdout, /newer-current/);
    }
  });
});

test("CLI resolves unknown raw agent commands after newer global flags", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const session = makeSessionRecord({
      acpxRecordId: "custom-session",
      acpSessionId: "custom-session",
      agentCommand: "custom-agent",
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });
    await writeSessionRecord(homeDir, session);

    const flagCases = [
      ["--system-prompt", "be precise"],
      ["--append-system-prompt", "be concise"],
      ["--prompt-retries", "1"],
      ["--no-fs"],
      ["--no-terminal"],
    ];

    for (const flags of flagCases) {
      const result = await runCli(
        ["--cwd", cwd, "--format", "quiet", ...flags, "custom-agent", "sessions"],
        homeDir,
      );

      assert.equal(result.code, 0, `${flags.join(" ")}\n${result.stderr}`);
      assert.match(result.stdout, /custom-session/, flags.join(" "));
    }
  });
});

test(
  "CLI reports actionable text and JSON detail for a missing raw agent command",
  { skip: process.platform === "win32" },
  async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });
      const missingAgent = path.join(homeDir, "missing-raw-agent");

      const text = await runCli(["--cwd", cwd, missingAgent, "exec", "ping"], homeDir);
      assert.equal(text.code, 1);
      assert(text.stderr.includes(`Executable path could not be resolved: ${missingAgent}.`));
      assert.match(text.stderr, /required executable, interpreter, working directory/i);
      assert.match(text.stderr, /effective PATH/i);
      assert.match(text.stderr, /configured argv/i);

      const json = await runCli(
        ["--cwd", cwd, "--format", "json", missingAgent, "exec", "ping"],
        homeDir,
      );
      assert.equal(json.code, 1);
      const error = parseSingleAcpErrorLine(json.stdout);
      assert.equal(error.data?.acpxCode, "RUNTIME");
      assert.equal(error.data?.detailCode, "AGENT_SPAWN_ENOENT");
      assert.equal(error.data?.origin, "cli");
      assert(error.message?.includes(`Executable path could not be resolved: ${missingAgent}.`));

      const missingCwd = await runCli(
        [
          "--cwd",
          path.join(homeDir, "missing-workspace"),
          "--format",
          "json",
          "--agent",
          process.execPath,
          "exec",
          "ping",
        ],
        homeDir,
      );
      assert.equal(missingCwd.code, 1);
      const missingCwdError = parseSingleAcpErrorLine(missingCwd.stdout);
      assert.equal(missingCwdError.data?.acpxCode, "RUNTIME");
      assert.equal(missingCwdError.data?.detailCode, "AGENT_SPAWN_ENOENT");
      assert.match(missingCwdError.message ?? "", /working directory/i);
      assert(
        missingCwdError.message?.includes(
          `Working directory is unavailable: ${path.join(homeDir, "missing-workspace")}.`,
        ),
      );

      const fileCwd = path.join(homeDir, "workspace-file");
      await fs.writeFile(fileCwd, "not a directory\n");
      const fileCwdText = await runCli(
        ["--cwd", fileCwd, "--agent", process.execPath, "exec", "ping"],
        homeDir,
      );
      assert.equal(fileCwdText.code, 1);
      assert(
        fileCwdText.stderr.includes(`Working directory is unavailable: ${fileCwd}.`),
        fileCwdText.stderr,
      );
      assert.doesNotMatch(fileCwdText.stderr, /\.acpxrc\.json/);
    });
  },
);

test("help commands render usage without submitting a prompt", async () => {
  await withTempHome(async (homeDir) => {
    for (const args of [["help"], ["help", "sessions"], ["help", "codex"]]) {
      const result = await runCli(args, homeDir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Usage: acpx/);
      assert.equal(result.stderr, "");
    }
  });
});

test("global passthrough flags are present in help output", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(["--help"], homeDir);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /--model <id>/);
    assert.match(result.stdout, /--allowed-tools <list>/);
    assert.match(result.stdout, /--max-turns <count>/);
    assert.match(result.stdout, /text, json, quiet/);
    assert.match(result.stdout, /--suppress-reads/);
    assert.match(result.stdout, /--no-fs/);
    assert.match(result.stdout, /--no-terminal/);
  });
});

test("CLI ignores npm-run delimiter before forwarded arguments", async () => {
  await withTempHome(async (homeDir) => {
    const env = {
      npm_lifecycle_event: "dev",
      npm_lifecycle_script: "tsx src/cli.ts",
    };

    const rootHelp = await runCli(["--", "--help"], homeDir, { env });
    assert.equal(rootHelp.code, 0, rootHelp.stderr);
    assert.match(rootHelp.stdout, /Usage: acpx/);

    const importHelp = await runCli(["--", "codex", "sessions", "import", "--help"], homeDir, {
      env,
    });
    assert.equal(importHelp.code, 0, importHelp.stderr);
    assert.match(importHelp.stdout, /Import a portable session archive/);
    assert.match(importHelp.stdout, /archive-path/);
  });
});

test("sessions new command is present in help output", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(["sessions", "--help"], homeDir);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\bnew\b/);
    assert.match(result.stdout, /\bensure\b/);
    assert.match(result.stdout, /\bread\b/);
    assert.match(result.stdout, /\bprune\b/);

    const newHelp = await runCli(["sessions", "new", "--help"], homeDir);
    assert.equal(newHelp.code, 0, newHelp.stderr);
    assert.match(newHelp.stdout, /--name <name>/);
    assert.match(newHelp.stdout, /--resume-session <id>/);

    const ensureHelp = await runCli(["sessions", "ensure", "--help"], homeDir);
    assert.equal(ensureHelp.code, 0, ensureHelp.stderr);
    assert.match(ensureHelp.stdout, /--name <name>/);

    const readHelp = await runCli(["sessions", "read", "--help"], homeDir);
    assert.equal(readHelp.code, 0, readHelp.stderr);
    assert.match(readHelp.stdout, /--tail <count>/);
    assert.match(ensureHelp.stdout, /--resume-session <id>/);

    const pruneHelp = await runCli(["sessions", "prune", "--help"], homeDir);
    assert.equal(pruneHelp.code, 0, pruneHelp.stderr);
    assert.match(pruneHelp.stdout, /--dry-run/);
    assert.match(pruneHelp.stdout, /--include-history/);
  });
});

test("flow run command is present in help output", async () => {
  await withTempHome(async (homeDir) => {
    const flowHelp = await runCli(["flow", "--help"], homeDir);
    assert.equal(flowHelp.code, 0, flowHelp.stderr);
    assert.match(flowHelp.stdout, /\brun\b/);

    const runHelp = await runCli(["flow", "run", "--help"], homeDir);
    assert.equal(runHelp.code, 0, runHelp.stderr);
    assert.match(runHelp.stdout, /--input-json <json>/);
    assert.match(runHelp.stdout, /--input-file <path>/);
    assert.match(runHelp.stdout, /--default-agent <name>/);
  });
});

for (const capability of ["--supports-load-session", "--supports-resume-session"]) {
  test(`sessions new keeps the same resumed record open via ${capability}`, async () => {
    await withTempHome(async (homeDir) => {
      let resumeId = "same-resume";
      const base = [
        "--agent",
        `${MOCK_AGENT_COMMAND} ${capability}`,
        "--cwd",
        homeDir,
        "--format",
        "json",
      ];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await runCli(
          [...base, "sessions", "new", "--resume-session", resumeId],
          homeDir,
          { timeoutMs: 10_000 },
        );
        assert.equal(result.code, 0, result.stderr);
        const createdId = (JSON.parse(result.stdout) as { acpxRecordId: string }).acpxRecordId;
        if (attempt > 0) {
          assert.equal(createdId, resumeId);
        }
        resumeId = createdId;
        const stored = JSON.parse(
          await fs.readFile(path.join(homeDir, ".acpx", "sessions", `${resumeId}.json`), "utf8"),
        ) as { closed: boolean; acp_session_id: string };
        assert.equal(stored.closed, false, `resume attempt ${attempt + 1}`);
        assert.equal(stored.acp_session_id, "same-resume");
      }
      const prompted = await runCli([...base, "--ttl", "0.01", "prompt", "hello"], homeDir, {
        timeoutMs: 10_000,
      });
      assert.equal(prompted.code, 0, prompted.stderr);
      assert.match(prompted.stdout, /hello/);
    });
  });
}

test("sessions new --resume-session loads ACP session and stores resumed ids", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_DISTINCT_CREATE_AND_LOAD_RUNTIME_SESSION_IDS,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const resumeSessionId = "cs_resume123";
    const result = await runCli(
      [
        "--cwd",
        cwd,
        "--format",
        "json",
        "codex",
        "sessions",
        "new",
        "--resume-session",
        resumeSessionId,
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);

    const payload = JSON.parse(result.stdout.trim()) as {
      action?: unknown;
      created?: unknown;
      acpxRecordId?: unknown;
      acpxSessionId?: unknown;
      agentSessionId?: unknown;
    };
    assert.equal(payload.action, "session_ensured");
    assert.equal(payload.created, true);
    assert.ok(typeof payload.acpxRecordId === "string");
    assert.notEqual(payload.acpxRecordId, resumeSessionId);
    assert.equal(payload.acpxSessionId, resumeSessionId);
    assert.equal(payload.agentSessionId, "resumed-runtime-session");

    const storedRecordPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(payload.acpxRecordId)}.json`,
    );
    const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
      acp_session_id?: unknown;
      agent_session_id?: unknown;
    };
    assert.equal(storedRecord.acp_session_id, resumeSessionId);
    assert.equal(storedRecord.agent_session_id, "resumed-runtime-session");
  });
});

test("invalid agent environment config fails a resume before the session is closed", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    const configPath = path.join(homeDir, ".acpx", "config.json");
    const command = `${MOCK_AGENT_COMMAND} --supports-load-session`;
    const writeAgent = (agent: Record<string, unknown>) =>
      fs.writeFile(configPath, `${JSON.stringify({ agents: { work: { command, ...agent } } })}\n`);
    const valid = { envAllow: ["KEPT"], env: { MODE: "ok" } };
    await writeAgent(valid);

    const created = await runCli(
      ["--cwd", cwd, "--format", "json", "work", "sessions", "new"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);
    const recordId = (JSON.parse(created.stdout) as { acpxRecordId: string }).acpxRecordId;
    const recordPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(recordId)}.json`,
    );
    const isOpen = async () =>
      !(JSON.parse(await fs.readFile(recordPath, "utf8")) as { closed: boolean }).closed;
    // Start the session's queue owner.
    const first = await runCli(
      ["--cwd", cwd, "--format", "quiet", "--ttl", "30", "work", "prompt", "echo first"],
      homeDir,
    );
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), "first");

    for (const [agent, field] of [
      [{ envAllow: ["KEPT", ""] }, /agents\.work\.envAllow\[1\]/u],
      [{ envBlock: ["SECRET_NAME=secret-value"] }, /agents\.work\.envBlock\[0\]/u],
      [{ env: { MODE: "ok", "SECRET_NAME=x": "secret-value" } }, /agents\.work\.env .*entry 1/u],
      [{ env: { MODE: "secret-value\u0000" } }, /agents\.work\.env .*entry 0/u],
    ] as const) {
      await writeAgent(agent);
      const resumed = await runCli(
        ["--cwd", cwd, "work", "sessions", "new", "--resume-session", recordId],
        homeDir,
      );
      assert.notEqual(resumed.code, 0, JSON.stringify(agent));
      assert.match(resumed.stderr, field);
      assert.doesNotMatch(resumed.stderr, /secret/iu);
      assert.equal(await isOpen(), true, JSON.stringify(agent));
    }

    // After the config is corrected, the original session and its owner still work.
    await writeAgent(valid);
    const after = await runCli(
      ["--cwd", cwd, "--format", "quiet", "--ttl", "0.01", "work", "prompt", "echo after"],
      homeDir,
    );
    assert.equal(after.code, 0, after.stderr);
    assert.equal(after.stdout.trim(), "after");
    assert.equal(await isOpen(), true);
    const resumed = await runCli(
      ["--cwd", cwd, "--format", "json", "work", "sessions", "new", "--resume-session", recordId],
      homeDir,
    );
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal((JSON.parse(resumed.stdout) as { acpxRecordId: string }).acpxRecordId, recordId);
    const closed = await runCli(["--cwd", cwd, "work", "sessions", "close"], homeDir);
    assert.equal(closed.code, 0, closed.stderr);
  });
});

test("sessions new --resume-session fails when agent does not support session reuse", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const result = await runCli(
      ["--cwd", cwd, "codex", "sessions", "new", "--resume-session", "cs_unsupported"],
      homeDir,
    );

    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /does not support session\/resume or session\/load/i);
  });
});

test("sessions new --resume-session surfaces not-found loadSession errors without fallback", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_LOAD_SESSION_NOT_FOUND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const resumeSessionId = "cs_missing";
    const result = await runCli(
      ["--cwd", cwd, "codex", "sessions", "new", "--resume-session", resumeSessionId],
      homeDir,
    );

    assert.equal(result.code, 4, result.stderr);
    assert.match(result.stderr, /Failed to resume ACP session cs_missing: Resource not found/);

    const sessionsDir = path.join(homeDir, ".acpx", "sessions");
    const entries = await fs.readdir(sessionsDir).catch(() => [] as string[]);
    assert.equal(entries.includes(`${encodeURIComponent(resumeSessionId)}.json`), false);
  });
});

test("sessions ensure creates when missing and returns existing on subsequent calls", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const first = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "ensure"],
      homeDir,
    );
    assert.equal(first.code, 0, first.stderr);
    const firstPayload = JSON.parse(first.stdout.trim()) as Record<string, unknown>;
    assert.equal(firstPayload.action, "session_ensured");
    assert.equal(firstPayload.created, true);

    const second = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "ensure"],
      homeDir,
    );
    assert.equal(second.code, 0, second.stderr);
    const secondPayload = JSON.parse(second.stdout.trim()) as Record<string, unknown>;
    assert.equal(secondPayload.action, "session_ensured");
    assert.equal(secondPayload.created, false);
    assert.equal(secondPayload.acpxRecordId, firstPayload.acpxRecordId);
  });
});

test("sessions new and ensure accept -s as shorthand for --name", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const created = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new", "-s", "ci"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);
    const createdPayload = JSON.parse(created.stdout.trim()) as Record<string, unknown>;
    assert.equal(createdPayload.name, "ci");

    const ensured = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "ensure", "-s", "ci"],
      homeDir,
    );
    assert.equal(ensured.code, 0, ensured.stderr);
    const ensuredPayload = JSON.parse(ensured.stdout.trim()) as Record<string, unknown>;
    assert.equal(ensuredPayload.action, "session_ensured");
    assert.equal(ensuredPayload.created, false);
    assert.equal(ensuredPayload.name, "ci");
  });
});

test(
  "session-created banners do not name the default agent under --agent",
  { skip: process.platform === "win32" },
  async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        `${JSON.stringify({ agents: { codex: { command: MOCK_AGENT_COMMAND } } }, null, 2)}\n`,
        "utf8",
      );

      const override = ["--agent", MOCK_AGENT_COMMAND];
      const secret = ["--agent", `env ACPX_BANNER_MARKER=synthetic-marker ${MOCK_AGENT_COMMAND}`];
      const labelled = ["--agent", `${MOCK_AGENT_COMMAND} --label 'unknown session'`];
      const cases: Array<[string[], string[], number, string]> = [
        [
          override,
          ["sessions", "new", "--name", "w"],
          0,
          "[acpx] agent: custom command (--agent)\n",
        ],
        [
          override,
          ["sessions", "ensure", "--name", "w2"],
          0,
          "[acpx] agent: custom command (--agent)\n",
        ],
        [secret, ["sessions", "new", "--name", "s"], 0, "[acpx] agent: custom command (--agent)\n"],
        [["codex"], ["sessions", "new", "--name", "c"], 0, "[acpx] agent: codex\n"],
        [labelled, ["sessions", "show", "missing"], 1, "and agent codex\n"],
      ];
      for (const [agentArgs, commandArgs, code, expected] of cases) {
        const agentFirst = agentArgs[0] === "--agent";
        const result = await runCli(
          [
            ...(agentFirst ? agentArgs : []),
            "--cwd",
            cwd,
            ...(agentFirst ? [] : agentArgs),
            ...commandArgs,
          ],
          homeDir,
        );
        assert.equal(result.code, code, result.stderr);
        assert.ok(result.stderr.includes(expected), result.stderr);
        assert.ok(!result.stderr.includes("synthetic-marker"), result.stderr);
      }
    });
  },
);

test("sessions ensure --resume-session loads ACP session when creating missing session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_DISTINCT_CREATE_AND_LOAD_RUNTIME_SESSION_IDS,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const resumeSessionId = "cs_ensure_resume";
    const result = await runCli(
      [
        "--cwd",
        cwd,
        "--format",
        "json",
        "codex",
        "sessions",
        "ensure",
        "--resume-session",
        resumeSessionId,
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);

    const payload = JSON.parse(result.stdout.trim()) as {
      created?: unknown;
      acpxRecordId?: unknown;
      acpxSessionId?: unknown;
      agentSessionId?: unknown;
    };
    assert.equal(payload.created, true);
    assert.ok(typeof payload.acpxRecordId === "string");
    assert.notEqual(payload.acpxRecordId, resumeSessionId);
    assert.equal(payload.acpxSessionId, resumeSessionId);
    assert.equal(payload.agentSessionId, "resumed-runtime-session");
  });
});

test("sessions ensure exits even when agent ignores SIGTERM", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_IGNORING_SIGTERM,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "ensure"],
      homeDir,
      { timeoutMs: 8_000 },
    );
    assert.equal(result.code, 0, result.stderr);

    const payload = JSON.parse(result.stdout.trim()) as {
      action?: unknown;
      created?: unknown;
      acpxRecordId?: unknown;
    };
    assert.equal(payload.action, "session_ensured");
    assert.equal(payload.created, true);
    assert.equal(typeof payload.acpxRecordId, "string");

    const storedRecord = JSON.parse(
      await fs.readFile(
        path.join(
          homeDir,
          ".acpx",
          "sessions",
          `${encodeURIComponent(payload.acpxRecordId as string)}.json`,
        ),
        "utf8",
      ),
    ) as SessionRecord;

    assert.equal(storedRecord.pid, undefined);
  });
});

for (const layout of ["directory", "gitfile", "dotdot-child"] as const) {
  test(`sessions ensure resolves existing session by directory walk (${layout})`, async () => {
    await withTempHome(async (homeDir) => {
      const root = path.join(homeDir, "workspace");
      const child = path.join(root, layout === "dotdot-child" ? "..cache" : "packages", "app");
      await fs.mkdir(child, { recursive: true });
      if (layout === "gitfile") {
        const metadata = path.join(homeDir, "metadata");
        await fs.mkdir(metadata);
        await fs.writeFile(path.join(root, ".git"), `gitdir: ${metadata}\n`);
      } else {
        await fs.mkdir(path.join(root, ".git"));
      }

      await writeSessionRecord(homeDir, {
        acpxRecordId: "parent-session",
        acpSessionId: "parent-session",
        agentCommand: MOCK_AGENT_COMMAND,
        cwd: root,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
        closed: false,
      });

      const result = await runCli(
        ["--agent", MOCK_AGENT_COMMAND, "--cwd", child, "--format", "json", "sessions", "ensure"],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      assert.equal(payload.acpxRecordId, "parent-session");
      assert.equal(payload.action, "session_ensured");
      assert.equal(payload.created, false);
    });
  });
}

test("sessions and status surface agentSessionId for codex and claude in JSON mode", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const runtimeScenarios = [
      {
        agentName: "codex",
        command: MOCK_CODEX_AGENT_WITH_RUNTIME_SESSION_ID,
        expectedRuntimeSessionId: "codex-runtime-session",
      },
      {
        agentName: "claude",
        command: MOCK_CLAUDE_AGENT_WITH_RUNTIME_SESSION_ID,
        expectedRuntimeSessionId: "claude-runtime-session",
      },
    ] as const;

    const agentsConfig = Object.fromEntries(
      runtimeScenarios.map((scenario) => [scenario.agentName, { command: scenario.command }]),
    );

    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: agentsConfig,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    for (const scenario of runtimeScenarios) {
      const created = await runCli(
        ["--cwd", cwd, "--format", "json", scenario.agentName, "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as Record<string, unknown>;
      assert.equal(createdPayload.action, "session_ensured");
      assert.equal(createdPayload.created, true);
      assert.equal(createdPayload.agentSessionId, scenario.expectedRuntimeSessionId);

      const ensured = await runCli(
        ["--cwd", cwd, "--format", "json", scenario.agentName, "sessions", "ensure"],
        homeDir,
      );
      assert.equal(ensured.code, 0, ensured.stderr);
      const ensuredPayload = JSON.parse(ensured.stdout.trim()) as Record<string, unknown>;
      assert.equal(ensuredPayload.action, "session_ensured");
      assert.equal(ensuredPayload.created, false);
      assert.equal(ensuredPayload.agentSessionId, scenario.expectedRuntimeSessionId);

      const status = await runCli(
        ["--cwd", cwd, "--format", "json", scenario.agentName, "status"],
        homeDir,
      );
      assert.equal(status.code, 0, status.stderr);
      const statusPayload = JSON.parse(status.stdout.trim()) as Record<string, unknown>;
      assert.equal(statusPayload.action, "status_snapshot");
      assert.equal(statusPayload.agentSessionId, scenario.expectedRuntimeSessionId);
    }
  });
});

test("prompt reconciles agentSessionId from loadSession metadata", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_LOAD_RUNTIME_SESSION_ID,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "resume-runtime-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_WITH_LOAD_RUNTIME_SESSION_ID,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const prompt = await runCli(
      ["--cwd", cwd, "--ttl", "0.01", "codex", "prompt", "echo hello"],
      homeDir,
    );
    assert.equal(prompt.code, 0, prompt.stderr);

    const storedRecordPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(sessionId)}.json`,
    );
    const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(storedRecord.agent_session_id, "loaded-runtime-session");
  });
});

test("set-mode persists across load fallback and replays on fresh ACP sessions", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_LOAD_FALLBACK,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "mode-replay-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_WITH_LOAD_FALLBACK,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const setPlan = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set-mode", "plan"],
      homeDir,
    );
    assert.equal(setPlan.code, 0, setPlan.stderr);
    const setPlanPayload = JSON.parse(setPlan.stdout.trim()) as {
      acpxSessionId?: unknown;
    };

    const checkPlan = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "reasoning_effort", "high"],
      homeDir,
    );
    assert.equal(checkPlan.code, 0, checkPlan.stderr);
    const checkPlanPayload = JSON.parse(checkPlan.stdout.trim()) as {
      acpxSessionId?: unknown;
      configOptions?: Array<{ id?: string; currentValue?: string }>;
    };
    const modeAfterPlan =
      checkPlanPayload.configOptions?.find((option) => option.id === "mode")?.currentValue ?? "";
    assert.equal(modeAfterPlan, "plan");
    assert.notEqual(checkPlanPayload.acpxSessionId, setPlanPayload.acpxSessionId);

    const setAuto = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set-mode", "auto"],
      homeDir,
    );
    assert.equal(setAuto.code, 0, setAuto.stderr);
    const setAutoPayload = JSON.parse(setAuto.stdout.trim()) as {
      acpxSessionId?: unknown;
    };

    const checkAuto = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "reasoning_effort", "medium"],
      homeDir,
    );
    assert.equal(checkAuto.code, 0, checkAuto.stderr);
    const checkAutoPayload = JSON.parse(checkAuto.stdout.trim()) as {
      acpxSessionId?: unknown;
      configOptions?: Array<{ id?: string; currentValue?: string }>;
    };
    const modeAfterAuto =
      checkAutoPayload.configOptions?.find((option) => option.id === "mode")?.currentValue ?? "";
    assert.equal(modeAfterAuto, "auto");
    assert.notEqual(checkAutoPayload.acpxSessionId, setAutoPayload.acpxSessionId);

    const storedRecordPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(sessionId)}.json`,
    );
    const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
      acpx?: {
        desired_mode_id?: string;
      };
    };
    assert.equal(storedRecord.acpx?.desired_mode_id, "auto");
  });
});

test("codex thought_level passes through for current built-in adapter", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "codex-thought-level-alias";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_COMMAND,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "thought_level", "high"],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);

    const payload = JSON.parse(result.stdout.trim()) as {
      action?: string;
      configId?: string;
      value?: string;
    };
    assert.equal(payload.action, "config_set");
    assert.equal(payload.configId, "thought_level");
    assert.equal(payload.value, "high");
  });
});

test("codex set model passes the requested model through unchanged", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models`;
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: modelAgentCommand,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "codex-model-alias";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: modelAgentCommand,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "model", "gpt-5.2"],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);

    const payload = JSON.parse(result.stdout.trim()) as {
      action?: string;
      modelId?: string;
    };
    assert.equal(payload.action, "model_set");
    assert.equal(payload.modelId, "gpt-5.2");
  });
});

test("saved mode replay failure during a config change preserves the original session", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_LOAD_FALLBACK_AND_MODE_FAILURE,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "mode-replay-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_WITH_LOAD_FALLBACK_AND_MODE_FAILURE,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
      acpx: {
        desired_mode_id: "plan",
      },
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "reasoning_effort", "high"],
      homeDir,
    );
    assert.equal(result.code, 1, result.stderr);
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(error.data?.acpxCode, "RUNTIME");
    assert.equal(error.data?.detailCode, "SESSION_MODE_REPLAY_FAILED");

    const storedRecordPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(sessionId)}.json`,
    );
    const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
      acp_session_id?: string;
      acpx?: {
        desired_mode_id?: string;
      };
    };
    assert.equal(storedRecord.acp_session_id, sessionId);
    assert.equal(storedRecord.acpx?.desired_mode_id, "plan");
  });
});

for (const rejected of [false, true]) {
  test(`explicit mode replacement ${rejected ? "rejects only the requested mode" : "replaces a retired mode"} after fresh fallback`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      const markers = path.join(homeDir, "markers");
      await fs.mkdir(cwd);
      await fs.mkdir(markers);
      await fs.mkdir(path.join(homeDir, ".acpx"));
      const peer = fileURLToPath(new URL("./fixtures/control-authority-agent.js", import.meta.url));
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        JSON.stringify({
          agents: { fixture: { argv: [process.execPath, peer, markers, "config"] } },
        }),
      );
      for (const name of ["no-load", "received.jsonl", "effects.jsonl"]) {
        await fs.writeFile(path.join(markers, name), "");
      }
      const invoke = (args: string[]) =>
        runCli(["--cwd", cwd, "--timeout", "5", "--format", "json", "fixture", ...args], homeDir, {
          timeoutMs: 15_000,
        });
      for (const args of [
        ["sessions", "new", "--name", "proof"],
        ["set-mode", "-s", "proof", "plan"],
        ["set", "-s", "proof", "model", "first-model"],
        ["set", "-s", "proof", "effort", "high"],
      ]) {
        const result = await invoke(args);
        assert.equal(result.code, 0, result.stderr);
      }
      try {
        const beforeResult = await invoke(["sessions", "show", "proof"]);
        assert.equal(beforeResult.code, 0, beforeResult.stderr);
        const before = JSON.parse(beforeResult.stdout) as SessionRecord;
        assert.equal(before.acpx?.desired_mode_id, "plan");
        assert.equal(before.acpx?.session_options?.model, "first-model");
        assert.equal(before.acpx?.desired_config_options?.effort, "high");
        for (const name of ["received.jsonl", "effects.jsonl", "retired-plan"]) {
          await fs.writeFile(path.join(markers, name), "");
        }
        if (rejected) {
          await fs.writeFile(path.join(markers, "reject-auto"), "");
        }
        const result = await invoke(["set-mode", "-s", "proof", "auto"]);
        assert.equal(result.code, rejected ? 1 : 0, result.stderr);
        if (rejected) {
          const error = parseSingleAcpErrorLine(result.stdout);
          assert.equal(error.code, -32602);
          assert.equal(error.data?.modeId, "auto");
        }
        const readControls = async (name: string) =>
          (await fs.readFile(path.join(markers, name), "utf8"))
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line): unknown => JSON.parse(line));
        const siblings = [
          { sequence: 1, method: "session/set_config_option", value: "first-model" },
          { sequence: 2, method: "session/set_config_option", value: "high" },
        ];
        const requested = { sequence: 3, method: "session/set_mode", value: "auto" };
        assert.deepEqual(await readControls("received.jsonl"), [...siblings, requested]);
        assert.deepEqual(
          await readControls("effects.jsonl"),
          rejected ? siblings : [...siblings, requested],
        );
        const shown = await invoke(["sessions", "show", "proof"]);
        assert.equal(shown.code, 0, shown.stderr);
        const record = JSON.parse(shown.stdout) as SessionRecord;
        assert.equal(record.acpx?.desired_mode_id, rejected ? "plan" : "auto");
        assert.equal(record.acpx?.session_options?.model, "first-model");
        assert.equal(record.acpx?.desired_config_options?.effort, "high");
      } finally {
        const closed = await invoke(["sessions", "close", "proof"]);
        assert.equal(closed.code, 0, closed.stderr);
      }
    });
  });
}

for (const rejected of [false, true]) {
  test(`set-mode through the queue owner a failed prompt left running ${rejected ? "fails closed when the replacement is rejected" : "replaces a retired saved mode"}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      const markers = path.join(homeDir, "markers");
      await fs.mkdir(cwd);
      await fs.mkdir(markers);
      await fs.mkdir(path.join(homeDir, ".acpx"));
      const peer = fileURLToPath(new URL("./fixtures/control-authority-agent.js", import.meta.url));
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        JSON.stringify({
          agents: { fixture: { argv: [process.execPath, peer, markers, "config"] } },
        }),
      );
      await fs.writeFile(path.join(markers, "release-prompt"), "");
      const invoke = (args: string[]) =>
        runCli(["--cwd", cwd, "--timeout", "5", ...args], homeDir, { timeoutMs: 15_000 });
      const prompt = (ttl: string) =>
        invoke(["--format", "quiet", "--ttl", ttl, "fixture", "prompt", "-s", "proof", "hi"]);
      for (const args of [
        ["fixture", "sessions", "new", "--name", "proof"],
        ["fixture", "set-mode", "-s", "proof", "plan"],
      ]) {
        const result = await invoke(args);
        assert.equal(result.code, 0, result.stderr);
      }
      try {
        await fs.writeFile(path.join(markers, "retired-plan"), "");
        if (rejected) {
          await fs.writeFile(path.join(markers, "reject-auto"), "");
        }
        const failed = await prompt("30");
        assert.equal(failed.code, 1, failed.stdout);
        assert.match(failed.stderr, /SESSION_MODE_REPLAY_FAILED/);

        const replaced = await invoke(["fixture", "set-mode", "-s", "proof", "auto"]);
        assert.equal(replaced.code, rejected ? 1 : 0, replaced.stdout + replaced.stderr);
        const shown = await invoke(["--format", "json", "fixture", "sessions", "show", "proof"]);
        assert.equal(shown.code, 0, shown.stderr);
        const record = JSON.parse(shown.stdout) as SessionRecord;
        assert.equal(record.acpx?.desired_mode_id, rejected ? "plan" : "auto");

        const after = await prompt("0.01");
        assert.equal(after.code, rejected ? 1 : 0, after.stderr);
        if (rejected) {
          assert.match(after.stderr, /SESSION_MODE_REPLAY_FAILED/);
        }
      } finally {
        const closed = await invoke(["fixture", "sessions", "close", "proof"]);
        assert.equal(closed.code, 0, closed.stderr);
      }
    });
  });
}

test("set-mode surfaces actionable guidance when agent rejects session/set_mode params", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_SET_MODE_INVALID_PARAMS,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "set-mode-invalid-params";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_WITH_SET_MODE_INVALID_PARAMS,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set-mode", "plan"],
      homeDir,
    );
    assert.equal(result.code, 1, result.stderr);
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(typeof error.code, "number");
    assert.match(error.message ?? "", /Internal error|session\/set_mode/);
  });
});

test("set returns an error when agent rejects unsupported session config params", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_WITH_SET_CONFIG_INVALID_PARAMS,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const sessionId = "set-config-invalid-params";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_WITH_SET_CONFIG_INVALID_PARAMS,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "approval_policy", "strict"],
      homeDir,
    );
    assert.equal(result.code, 1, result.stderr);
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(typeof error.code, "number");
    assert.match(error.message ?? "", /Internal error|session\/set_config_option/);
  });
});

for (const { reason, selection, save, retire, adapterData, replace, detailCode } of [
  {
    reason: "agent rejects",
    selection: "mode plan",
    save: ["set-mode", "plan"],
    retire: "retired-plan",
    adapterData: { modeId: "plan" },
    replace: ["set-mode", "auto"],
    detailCode: "SESSION_MODE_REPLAY_FAILED",
  },
  {
    reason: "agent stops advertising",
    selection: "model first-model",
    save: ["set", "model", "first-model"],
    retire: "parameterized-models",
    adapterData: undefined,
    replace: ["set", "model", "default-model"],
    detailCode: "SESSION_MODEL_REPLAY_FAILED",
  },
  {
    reason: "agent rejects with text data",
    selection: "model first-model",
    save: ["set", "model", "first-model"],
    retire: "reject-first-model.json",
    adapterData: "retired",
    replace: ["set", "model", "default-model"],
    detailCode: "SESSION_MODEL_REPLAY_FAILED",
  },
  {
    reason: "agent rejects with its own detailCode",
    selection: "model first-model",
    save: ["set", "model", "first-model"],
    retire: "reject-first-model.json",
    adapterData: { detailCode: "ADAPTER_RETIRED", model: "first-model" },
    replace: ["set", "model", "default-model"],
    detailCode: "SESSION_MODEL_REPLAY_FAILED",
  },
]) {
  test(`a saved ${selection} the ${reason} is named with a replacement command that works`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      const markers = path.join(homeDir, "markers");
      await fs.mkdir(cwd);
      await fs.mkdir(markers);
      await fs.mkdir(path.join(homeDir, ".acpx"));
      const peer = fileURLToPath(new URL("./fixtures/control-authority-agent.js", import.meta.url));
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        JSON.stringify({
          agents: { fixture: { argv: [process.execPath, peer, markers, "config"] } },
        }),
      );
      await fs.writeFile(path.join(markers, "release-prompt"), "");
      const invoke = (args: string[]) =>
        runCli(["--cwd", cwd, "--timeout", "5", "--ttl", "0.01", ...args], homeDir, {
          timeoutMs: 15_000,
        });
      for (const args of [
        ["sessions", "new", "--name", "proof"],
        ["-s", "proof", ...save],
      ]) {
        const result = await invoke(["fixture", ...args]);
        assert.equal(result.code, 0, result.stderr);
      }
      try {
        await fs.writeFile(path.join(markers, retire), JSON.stringify(adapterData) ?? "");
        const text = await invoke(["fixture", "-s", "proof", "prompt", "hi"]);
        assert.equal(text.code, 1, text.stdout + text.stderr);
        const output = text.stdout + text.stderr;
        assert.ok(output.includes(`Failed to replay saved session ${selection}`), output);
        const command = [...replace.slice(0, -1), `<${selection.split(" ")[0]}>`].join(" ");
        assert.ok(
          output.includes(`replace it with \`acpx <agent> [-s <name>] ${command}\``),
          output,
        );

        const json = await invoke(["--format", "json", "fixture", "-s", "proof", "prompt", "hi"]);
        assert.equal(json.code, 1, json.stdout + json.stderr);
        const errors = json.stdout
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as { id?: unknown; error?: { data?: Record<string, unknown> } },
          )
          .filter((line) => line.error);
        assert.equal(errors.length, 1, json.stdout);
        const [failure] = errors;
        if (adapterData === undefined) {
          assert.equal(failure?.id, null, json.stdout);
          assert.equal(failure?.error?.data?.detailCode, detailCode, json.stdout);
          assert.equal(failure?.error?.data?.acpxCode, "RUNTIME", json.stdout);
        } else {
          assert.notEqual(failure?.id, null, json.stdout);
          assert.deepEqual(failure?.error?.data, adapterData);
        }

        const replaced = await invoke(["fixture", "-s", "proof", ...replace]);
        assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
        const after = await invoke(["fixture", "-s", "proof", "prompt", "hi"]);
        assert.equal(after.code, 0, after.stdout + after.stderr);
      } finally {
        const closed = await invoke(["fixture", "sessions", "close", "proof"]);
        assert.equal(closed.code, 0, closed.stderr);
      }
    });
  });
}

test("a saved config selection the agent rejects on replay names the selection and its replacement", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: MOCK_AGENT_WITH_SET_CONFIG_INVALID_PARAMS } } })}\n`,
      "utf8",
    );
    await writeSessionRecord(homeDir, {
      acpxRecordId: "stale-config-replay",
      acpSessionId: "stale-config-replay",
      agentCommand: MOCK_AGENT_WITH_SET_CONFIG_INVALID_PARAMS,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
      acpx: { desired_config_options: { reasoning_effort: "xhigh" } },
    });

    const text = await runCli(["--cwd", cwd, "codex", "prompt", "hi"], homeDir);
    assert.equal(text.code, 1, text.stdout + text.stderr);
    const output = text.stdout + text.stderr;
    assert.match(output, /saved session config option reasoning_effort = "xhigh"/);
    assert.match(output, /replace it with `acpx <agent> \[-s <name>\] set <key> <value>`/);

    const json = await runCli(["--cwd", cwd, "--format", "json", "codex", "prompt", "hi"], homeDir);
    assert.equal(json.code, 1, json.stdout + json.stderr);
    const replayError = json.stdout
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { id?: unknown; error?: { data?: { detailCode?: string } } },
      )
      .filter((line) => line.error?.data?.detailCode === "SESSION_CONFIG_OPTION_REPLAY_FAILED");
    assert.equal(replayError.length, 1, json.stdout);
    assert.equal(replayError[0]?.id, null);
  });
});

test("--ttl flag is parsed for sessions commands", async () => {
  await withTempHome(async (homeDir) => {
    const ok = await runCli(["--ttl", "30", "--format", "json", "sessions", "--local"], homeDir);
    assert.equal(ok.code, 0, ok.stderr);
    assert.doesNotThrow(() => JSON.parse(ok.stdout.trim()));

    const invalid = await runCli(["--ttl", "bad", "sessions"], homeDir);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /TTL must be a non-negative number of seconds/);

    const negative = await runCli(["--ttl", "-1", "sessions"], homeDir);
    assert.equal(negative.code, 2);
    assert.match(negative.stderr, /TTL must be a non-negative number of seconds/);
  });
});

test("--agent with an unterminated quote is a usage error", async () => {
  await withTempHome(async (homeDir) => {
    const text = await runCli(["--agent", "'x", "exec", "hi"], homeDir);
    assert.equal(text.code, 2, text.stdout + text.stderr);
    assert.match(text.stderr, /Invalid --agent command: unterminated quote/);

    const json = await runCli(["--format", "json", "--agent", "'x", "exec", "hi"], homeDir);
    assert.equal(json.code, 2, json.stdout + json.stderr);
    const error = parseSingleAcpErrorLine(json.stdout);
    assert.equal(error.data?.acpxCode, "USAGE");
    assert.match(error.message ?? "", /Invalid --agent command: unterminated quote/);
  });
});

test("--auth-policy flag validates supported values", async () => {
  await withTempHome(async (homeDir) => {
    const ok = await runCli(
      ["--auth-policy", "skip", "--format", "json", "sessions", "--local"],
      homeDir,
    );
    assert.equal(ok.code, 0, ok.stderr);

    const invalid = await runCli(["--auth-policy", "bad", "sessions"], homeDir);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /Invalid auth policy/);
  });
});

test("--non-interactive-permissions validates supported values", async () => {
  await withTempHome(async (homeDir) => {
    const ok = await runCli(
      ["--non-interactive-permissions", "deny", "--format", "json", "sessions", "--local"],
      homeDir,
    );
    assert.equal(ok.code, 0, ok.stderr);

    const invalid = await runCli(
      ["--format", "json", "--non-interactive-permissions", "bad", "sessions"],
      homeDir,
    );
    assert.equal(invalid.code, 2);
    const error = parseSingleAcpErrorLine(invalid.stdout);
    assert.equal(error.code, -32602);
    assert.equal(error.data?.acpxCode, "USAGE");
    assert.match(error.message ?? "", /Invalid non-interactive permission policy/);
  });
});

test("--json-strict requires --format json", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(["--json-strict", "sessions"], homeDir);
    assert.equal(result.code, 2);
    assert.equal(result.stderr.trim(), "");
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(error.code, -32602);
    assert.equal(error.data?.acpxCode, "USAGE");
    assert.match(error.message ?? "", /--json-strict requires --format json/);
  });
});

test("--json-strict rejects --verbose", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(
      ["--format", "json", "--json-strict", "--verbose", "sessions"],
      homeDir,
    );
    assert.equal(result.code, 2);
    assert.equal(result.stderr.trim(), "");
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(error.code, -32602);
    assert.equal(error.data?.acpxCode, "USAGE");
    assert.match(error.message ?? "", /--json-strict cannot be combined with --verbose/);
  });
});

test("queued prompt failures emit exactly one JSON error event", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const session = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(session.code, 0, session.stderr);

    const blocker = spawn(
      process.execPath,
      [CLI_PATH, "--cwd", cwd, "codex", "prompt", "sleep 1500"],
      {
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );

    try {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      const writeResult = await runCli(
        [
          "--cwd",
          cwd,
          "--format",
          "json",
          "--non-interactive-permissions",
          "fail",
          "codex",
          "prompt",
          `write ${path.join(cwd, "x.txt")} hi`,
        ],
        homeDir,
      );

      assert.equal(writeResult.code, 5, writeResult.stderr);

      const events = writeResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      const errors = events.filter(
        (event) => typeof event.error === "object" && event.error !== null,
      );
      assert.equal(errors.length, 1, writeResult.stdout);
      assert.equal((errors[0]?.error as { code?: unknown } | undefined)?.code, -32603);
      assert.notEqual(
        (errors[0]?.error as { data?: { sessionId?: unknown } } | undefined)?.data?.sessionId,
        "unknown",
      );
    } finally {
      if (blocker.exitCode === null && blocker.signalCode == null) {
        blocker.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          blocker.once("close", () => resolve());
        });
      }
    }
  });
});

test("json-strict queued prompt failure emits JSON-RPC lines only", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const session = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(session.code, 0, session.stderr);

    const blocker = spawn(
      process.execPath,
      [CLI_PATH, "--cwd", cwd, "codex", "prompt", "sleep 1500"],
      {
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );

    try {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      const writeResult = await runCli(
        [
          "--cwd",
          cwd,
          "--format",
          "json",
          "--json-strict",
          "--non-interactive-permissions",
          "fail",
          "codex",
          "prompt",
          `write ${path.join(cwd, "x.txt")} hi`,
        ],
        homeDir,
      );

      assert.equal(writeResult.code, 5, writeResult.stderr);
      assert.equal(writeResult.stderr.trim(), "");

      const events = parseJsonRpcLines(writeResult.stdout);
      assert.equal(
        events.some(
          (event) =>
            typeof event.error === "object" &&
            event.error !== null &&
            typeof (event.error as { code?: unknown }).code === "number",
        ),
        true,
      );
    } finally {
      if (blocker.exitCode === null && blocker.signalCode == null) {
        blocker.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          blocker.once("close", () => resolve());
        });
      }
    }
  });
});

test("queued prompt failures remain visible in quiet mode", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const session = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(session.code, 0, session.stderr);

    const blocker = spawn(
      process.execPath,
      [CLI_PATH, "--cwd", cwd, "codex", "prompt", "sleep 1500"],
      {
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );

    try {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      const writeResult = await runCli(
        ["--cwd", cwd, "--format", "quiet", "codex", "prompt", "retryable-error-once"],
        homeDir,
      );

      assert.equal(writeResult.code, 1);
      assert.equal(writeResult.stdout, "");
      assert.equal(
        writeResult.stderr,
        "[acpx] error: RUNTIME QUEUE_RUNTIME_PROMPT_FAILED Internal error\n",
      );
    } finally {
      if (blocker.exitCode === null && blocker.signalCode == null) {
        blocker.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          blocker.once("close", () => resolve());
        });
      }
    }
  });
});

test("queued setup failures emit exactly one structured quiet diagnostic", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: `${MOCK_AGENT_COMMAND} --set-session-model-fails`,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const session = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(session.code, 0, session.stderr);

    const blocker = spawn(
      process.execPath,
      [CLI_PATH, "--cwd", cwd, "codex", "prompt", "sleep 1500"],
      {
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );

    try {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      const writeResult = await runCli(
        [
          "--cwd",
          cwd,
          "--format",
          "quiet",
          "--model",
          "fast-model",
          "codex",
          "prompt",
          "queued model failure",
        ],
        homeDir,
      );

      assert.equal(writeResult.code, 1);
      assert.equal(writeResult.stdout, "");
      assert.equal(
        writeResult.stderr,
        "[acpx] error: RUNTIME QUEUE_RUNTIME_PROMPT_FAILED setSessionModel failed\n",
      );
    } finally {
      if (blocker.exitCode === null && blocker.signalCode == null) {
        blocker.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          blocker.once("close", () => resolve());
        });
      }
    }
  });
});

test("direct prompt failures emit exactly one structured quiet diagnostic", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      [
        "--agent",
        MOCK_AGENT_COMMAND,
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "exec",
        "retryable-error-once",
      ],
      homeDir,
    );

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "[acpx] error: RUNTIME Internal error\n");
  });
});

test("quiet successful prompts do not report handled ACP client errors", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      [
        "--agent",
        MOCK_AGENT_COMMAND,
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "exec",
        `read ${path.join(cwd, "missing.txt")}`,
      ],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^error:/i);
    assert.equal(result.stderr, "");
  });
});

test("quiet successful retries do not report intermediate ACP errors", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      [
        "--agent",
        MOCK_AGENT_COMMAND,
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "--prompt-retries",
        "1",
        "exec",
        "retryable-error-once",
      ],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "recovered after retry\n");
    assert.equal(result.stderr, "");
  });
});

test("non-queued write permission denial exits with code 5", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const session = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(session.code, 0, session.stderr);

    const writeResult = await runCli(
      [
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "--approve-reads",
        "codex",
        "prompt",
        `write ${path.join(cwd, "x.txt")} hi`,
      ],
      homeDir,
    );

    assert.equal(writeResult.code, 5);
    assert.match(writeResult.stdout, /error:\s*Internal error/i);
    assert.equal(
      writeResult.stderr,
      "[acpx] error: PERMISSION_DENIED Permission request denied or cancelled\n",
    );
  });
});

test("permission-denied exec and prompt emit a terminal JSON error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const common = [
      "--agent",
      MOCK_AGENT_COMMAND,
      "--cwd",
      cwd,
      "--format",
      "json",
      "--json-strict",
      "--deny-all",
    ];
    const session = await runCli([...common, "sessions", "new"], homeDir);
    assert.equal(session.code, 0, session.stderr);

    for (const command of ["exec", "prompt"]) {
      const result = await runCli([...common, command, "permission edit fixture"], homeDir);
      assert.equal(result.code, 5);
      assert.equal(result.stderr, "");
      const frames = parseJsonRpcLines(result.stdout);
      assert.ok(
        frames.some(
          (frame) =>
            (frame.result as { stopReason?: string } | undefined)?.stopReason === "end_turn",
        ),
        `${command} must retain the adapter's end_turn frame`,
      );
      const terminal = frames.at(-1);
      assert.equal(terminal?.id, null, `${command} needs a local JSON-RPC error`);
      const error = terminal?.error as ParsedAcpError | undefined;
      assert.equal(error?.code, -32071);
      assert.equal(error?.data?.acpxCode, "PERMISSION_DENIED");
      assert.equal(error?.data?.origin, "runtime");
    }
  });
});

test("--json-strict suppresses session banners on stderr", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: {
              command: MOCK_AGENT_COMMAND,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "--json-strict", "codex", "sessions", "new"],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr.trim(), "");
    const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    assert.equal(payload.action, "session_ensured");
    assert.equal(payload.created, true);
    assert.equal(typeof payload.acpxRecordId, "string");
  });
});

test("prompt exits with NO_SESSION when no session exists (no auto-create)", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace", "packages", "app");
    // Keep the search boundary local even when the test runs with TMPDIR inside a checkout.
    await fs.mkdir(path.join(cwd, ".git"), { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex", "hello"], homeDir);

    assert.equal(result.code, 4);
    if (process.platform === "win32") {
      assert.match(result.stderr, /Create one \(PowerShell 7\.3\+\): acpx --cwd '/);
      return;
    }
    const escapedCwd = escapeRegex(cwd);
    assert.match(
      result.stderr,
      new RegExp(
        `⚠ No acpx session found \\(searched up to ${escapedCwd}\\)\\.\\nCreate one: acpx --cwd ${escapedCwd} codex sessions new\\n?`,
      ),
    );
  });
});

async function configureMissingAgent(homeDir: string): Promise<string> {
  const argv = [path.join(homeDir, "missing-agent.exe"), "synthetic-argument", "unknown session"];
  await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
  await fs.writeFile(
    path.join(homeDir, ".acpx", "config.json"),
    JSON.stringify({ agents: { ghost: { argv } } }),
  );
  return renderArgvIdentity(argv);
}

test("sessions list keeps the local cwd filter when the configured agent fails to start", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const chosen = path.join(cwd, "chosen");
    await fs.mkdir(chosen, { recursive: true });
    const agentCommand = await configureMissingAgent(homeDir);
    for (const [id, dir] of [
      ["keep", chosen],
      ["drop", cwd],
    ]) {
      await writeSessionRecord(homeDir, {
        acpxRecordId: id,
        acpSessionId: id,
        agentCommand,
        cwd: dir,
      });
    }
    const run = (...args: string[]) =>
      runCli(["--cwd", cwd, "--format", "json", "ghost", "sessions", ...args], homeDir, {
        env: { USERPROFILE: homeDir },
      });
    const listed = await run("list", "--filter-cwd", "chosen");
    assert.equal(listed.code, 0, listed.stderr);
    const rows = JSON.parse(listed.stdout) as SessionRecord[];
    assert.deepEqual(
      rows.map((row) => [row.acpxRecordId, row.cwd]),
      [["keep", chosen]],
    );
    const local = await run("--filter-cwd", "chosen", "--local");
    assert.equal(local.code, 0, local.stderr);
    assert.deepEqual(rows, JSON.parse(local.stdout));
    const all = await run("list");
    assert.equal(all.code, 0, all.stderr);
    assert.equal((JSON.parse(all.stdout) as SessionRecord[]).length, 2);
  });
});

test("sessions list rejects an agent cursor on spawn failure without echoing arguments", async () => {
  await withTempHome(async (homeDir) => {
    await configureMissingAgent(homeDir);
    for (const format of ["text", "json"]) {
      const result = await runCli(
        ["--cwd", homeDir, "--format", format, "ghost", "sessions", "--cursor", "next", "list"],
        homeDir,
        { env: { USERPROFILE: homeDir } },
      );
      assert.equal(result.code, 1, result.stdout + result.stderr);
      let message = result.stderr;
      if (format === "json") {
        const error = parseSingleAcpErrorLine(result.stdout);
        assert.equal(error.data?.detailCode, "AGENT_SPAWN_ENOENT");
        message = error.message ?? "";
      }
      assert.match(message, /failed to start.*--cursor/);
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic-argument|missing-agent/);
    }
  });
});

test("sessions list reports an agent that exits during initialization instead of falling back", async () => {
  await withTempHome(async (homeDir) => {
    const agent = `${JSON.stringify(process.execPath)} --eval "process.exit(1)"`;
    const result = await runCli(
      [
        "--cwd",
        homeDir,
        "--agent",
        agent,
        "--format",
        "json",
        "sessions",
        "list",
        "--filter-cwd",
        ".",
      ],
      homeDir,
      { env: { USERPROFILE: homeDir } },
    );
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.equal(parseSingleAcpErrorLine(result.stdout).data?.detailCode, "AGENT_STARTUP_FAILED");
  });
});

test("sessions subcommands reject ignored filters before reading, closing or pruning records", async () => {
  await withTempHome(async (homeDir) => {
    const other = path.join(homeDir, "other");
    await fs.mkdir(other);
    for (const [id, cwd] of [
      ["active", homeDir],
      ["closed", other],
    ]) {
      await writeSessionRecord(homeDir, {
        acpxRecordId: id,
        acpSessionId: id,
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        closed: id === "closed",
      });
    }
    const paths = ["active", "closed"].map((id) => sessionFilePath(homeDir, id));
    const contents = () => Promise.all(paths.map((file) => fs.readFile(file, "utf8")));
    const original = await contents();
    for (const args of [
      ["sessions", "--filter-cwd", "other", "show"],
      ["codex", "sessions", "--filter-cwd", "other", "close"],
      ["codex", "sessions", "--filter-cwd", ".", "prune"],
      ["codex", "sessions", "--cursor", "next", "prune"],
      ["codex", "-s", "other", "sessions", "prune"],
      ["sessions", "prune", "--older-than", "10000", "--before", "2099-01-01"],
    ]) {
      const result = await runCli(["--cwd", homeDir, "--format", "json", ...args], homeDir, {
        env: { USERPROFILE: homeDir },
      });
      assert.equal(result.code, 2, args.join(" "));
      assert.equal(parseSingleAcpErrorLine(result.stdout).data?.acpxCode, "USAGE");
      assert.deepEqual(await contents(), original);
    }
  });
});

test("sessions new --verbose only reports a soft close when replacing a different record", async () => {
  await withTempHome(async (homeDir) => {
    const run = (...args: string[]) =>
      runCli(
        [
          "--cwd",
          homeDir,
          "--agent",
          MOCK_AGENT_WITH_LOAD_RUNTIME_SESSION_ID,
          "--format",
          "json",
          "--verbose",
          "sessions",
          "new",
          ...args,
        ],
        homeDir,
        { env: { USERPROFILE: homeDir } },
      );
    const created = await run();
    assert.equal(created.code, 0, created.stderr);
    const id = (JSON.parse(created.stdout) as SessionRecord).acpxRecordId;
    const resumed = await run("--resume-session", id);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal((JSON.parse(resumed.stdout) as SessionRecord).acpxRecordId, id);
    assert.doesNotMatch(resumed.stderr, /soft-closed prior session/);
    const replaced = await run();
    assert.equal(replaced.code, 0, replaced.stderr);
    assert.ok(replaced.stderr.includes(`soft-closed prior session: ${id}`));
  });
});

test("sessions subcommands use the session selected with -s before sessions", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: MOCK_AGENT_COMMAND } } })}\n`,
      "utf8",
    );
    const sessions = async (selected: string[], ...args: string[]) => {
      const result = await runCli(
        ["--cwd", cwd, "--format", "json", "codex", ...selected, "sessions", ...args],
        homeDir,
      );
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    };
    const api = ["-s", "api"];

    const defaultId = (await sessions([], "new")).acpxRecordId;
    const created = await sessions(api, "new");
    assert.equal(created.name, "api");
    const apiId = created.acpxRecordId;
    assert.notEqual(apiId, defaultId);

    const ensured = await sessions(api, "ensure");
    assert.deepEqual([ensured.created, ensured.acpxRecordId], [false, apiId]);
    assert.equal((await sessions(api, "show")).acpxRecordId, apiId);
    assert.equal((await sessions(api, "history")).id, apiId);
    assert.equal((await sessions(api, "read")).id, apiId);
    assert.equal((await sessions(["-s", "other"], "show", "api")).acpxRecordId, apiId);

    const miss = await runCli(
      ["--cwd", cwd, "codex", "--session", "absent", "sessions", "close"],
      homeDir,
    );
    assert.notEqual(miss.code, 0);
    assert.equal((await sessions([], "show")).acpxRecordId, defaultId);
    assert.equal((await sessions([], "show")).closed, false);

    assert.equal((await sessions(api, "close")).acpxRecordId, apiId);
    const archivePath = path.join(homeDir, "api.json");
    await sessions(api, "export", "--output", archivePath);
    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session: { name: string | null };
    };
    assert.equal(archive.session.name, "api");
    assert.equal((await sessions([], "show")).closed, false);
  });
});

test("a missing scoped session exits the same whatever its name says", async () => {
  await withTempHome(async (homeDir) => {
    const results = new Map<string, { code: number | null; stderr: string }>();
    for (const name of [
      "plain",
      "unknown session",
      "session abc not found",
      "resource not found",
    ]) {
      for (const args of [
        ["show", name],
        ["history", name],
        ["close", name],
        ["watch", "--name", name],
      ]) {
        results.set(args.join(" "), await runCli(["codex", "sessions", ...args], homeDir));
      }
    }
    for (const [label, result] of results) {
      assert.equal(result.code, 1, `${label}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /missing or stale/, label);
    }
  });
});

function hintedSessionArgs(stderr: string): string[] {
  const match = /\nCreate one: acpx (.+)\n?$/.exec(stderr);
  assert.ok(match, stderr);
  // Parse the actual suggestion before executing it through the CLI fixture.
  return execFileSync("sh", ["-c", `printf '%s\\0' ${match[1]}`], { encoding: "utf8" })
    .split("\0")
    .slice(0, -1);
}

test("NO_SESSION hint for an --agent override creates the session the prompt routes to", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX shell quoting assertion");
    return;
  }
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace with spaces");
    await fs.mkdir(cwd, { recursive: true });
    const sessionName = "work's report";
    const promptArgs = ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "prompt", "-s", sessionName];
    const missing = await runCli([...promptArgs, "echo hint-ok"], homeDir);
    assert.equal(missing.code, 4);
    const hintedArgs = hintedSessionArgs(missing.stderr);
    assert.deepEqual(hintedArgs, [
      "--cwd",
      cwd,
      "--agent",
      MOCK_AGENT_COMMAND,
      "sessions",
      "new",
      "--name",
      sessionName,
    ]);
    const created = await runCli(hintedArgs, homeDir);
    assert.equal(created.code, 0, created.stderr);
    const routed = await runCli([...promptArgs, "echo hint-ok"], homeDir);
    assert.equal(routed.code, 0, routed.stderr);
    assert.match(routed.stdout, /hint-ok/);
  });
});

test("NO_SESSION hint keeps shell characters of an --agent override literal", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX shell quoting assertion");
    return;
  }
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const override = `node /opt/$team/agent.js --label "a b's"`;
    const result = await runCli(
      ["--agent", override, "--cwd", cwd, "prompt", "-s", "work", "hello"],
      homeDir,
    );
    assert.equal(result.code, 4);
    assert.deepEqual(hintedSessionArgs(result.stderr), [
      "--cwd",
      cwd,
      "--agent",
      override,
      "sessions",
      "new",
      "--name",
      "work",
    ]);
  });
});

test("NO_SESSION hint preserves a default agent named like a command", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX shell quoting assertion");
    return;
  }
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd);
    await fs.writeFile(
      path.join(cwd, ".acpxrc.json"),
      JSON.stringify({
        defaultAgent: "status",
        agents: { status: { argv: [process.execPath, MOCK_AGENT_PATH] } },
      }),
    );
    const missing = await runCli(["--cwd", cwd, "prompt", "echo hint-ok"], homeDir);
    assert.equal(missing.code, 4);
    const args = hintedSessionArgs(missing.stderr);
    assert.deepEqual(args, ["--cwd", cwd, "sessions", "new"]);
    const created = await runCli(args, homeDir);
    assert.equal(created.code, 0, created.stderr);
    const routed = await runCli(["--cwd", cwd, "prompt", "echo hint-ok"], homeDir);
    assert.equal(routed.code, 0, routed.stderr);
    assert.match(routed.stdout, /hint-ok/);
  });
});

test("quiet prompt emits a structured NO_SESSION diagnostic", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace", "packages", "app");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "--format", "quiet", "codex", "hello"], homeDir);

    assert.equal(result.code, 4);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.split("\n").filter(Boolean).length, 1);
    assert.match(result.stderr, /^\[acpx\] error: NO_SESSION /);
  });
});

test("json format emits structured no-session error event", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "--format", "json", "codex", "hello"], homeDir);
    assert.equal(result.code, 4);
    const error = parseSingleAcpErrorLine(result.stdout);
    assert.equal(error.code, -32002);
    assert.equal(error.data?.acpxCode, "NO_SESSION");
    assert.match(error.message ?? "", /No acpx session found/);
  });
});

test("set-mode exits with NO_SESSION when no session exists", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace", "packages", "app");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex", "set-mode", "plan"], homeDir);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
  });
});

test("set command exits with NO_SESSION when no session exists", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace", "packages", "app");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex", "set", "temperature", "high"], homeDir);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
  });
});

async function readRecordedRequests(
  requestLog: string,
): Promise<Array<{ method?: string; params?: { configId?: string; value?: unknown } }>> {
  return (await fs.readFile(requestLog, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { method?: string; params?: { configId?: string; value?: unknown } },
    );
}

test("set sends a non-model value exactly as given, padding included", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: MOCK_AGENT_COMMAND } } }, null, 2)}\n`,
      "utf8",
    );

    const sessionId = "padded-config-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: MOCK_AGENT_COMMAND,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const requestLog = path.join(homeDir, "requests.log");
    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "verbosity", " compact "],
      homeDir,
      { env: { ACPX_TEST_REQUEST_LOG: requestLog } },
    );
    assert.equal(result.code, 0, result.stderr);

    const setRequest = (await readRecordedRequests(requestLog)).find(
      (request) => request.method === "session/set_config_option",
    );
    assert.ok(setRequest, "expected a session/set_config_option request");
    assert.equal(setRequest.params?.configId, "verbosity");
    assert.equal(setRequest.params?.value, " compact ");
  });
});

test("set model still resolves a padded selector to the advertised model id", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    const agentCommand = `${MOCK_AGENT_COMMAND} --model-config-id model`;
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: agentCommand } } }, null, 2)}\n`,
      "utf8",
    );

    const sessionId = "padded-model-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const requestLog = path.join(homeDir, "requests.log");
    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "model", "  gpt-5.4  "],
      homeDir,
      { env: { ACPX_TEST_REQUEST_LOG: requestLog } },
    );
    assert.equal(result.code, 0, result.stderr);

    const setRequest = (await readRecordedRequests(requestLog)).find(
      (request) => request.method === "session/set_config_option",
    );
    assert.ok(setRequest, "expected a session/set_config_option request");
    assert.equal(setRequest.params?.value, "gpt-5.4");
  });
});

test("set normalizes a padded value for a model control whose id is not model", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    const agentCommand = `${MOCK_AGENT_COMMAND} --model-config-id llm`;
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: agentCommand } } }, null, 2)}\n`,
      "utf8",
    );

    const sessionId = "padded-llm-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
      // The CLI identifies the model control from the catalog the last
      // connection stored, which is what a real session record carries.
      acpx: {
        model_control: "config_option",
        current_model_id: "default-model",
        available_models: ["default-model", "smart-model"],
        config_options: [
          {
            id: "llm",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "default-model",
            options: [
              { value: "default-model", name: "Default" },
              { value: "smart-model", name: "Smart" },
            ],
          },
        ],
      },
    });

    const requestLog = path.join(homeDir, "requests.log");
    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "llm", " smart-model "],
      homeDir,
      { env: { ACPX_TEST_REQUEST_LOG: requestLog } },
    );
    assert.equal(result.code, 0, result.stderr);

    const setRequest = (await readRecordedRequests(requestLog)).find(
      (request) => request.method === "session/set_config_option",
    );
    assert.ok(setRequest, "expected a session/set_config_option request");
    assert.equal(setRequest.params?.configId, "llm");
    assert.equal(setRequest.params?.value, "smart-model");
  });
});

test("set trims a padded selector once after load when the record has no catalog", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    const agentCommand = `${MOCK_AGENT_COMMAND} --model-config-id llm`;
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { codex: { command: agentCommand } } }, null, 2)}\n`,
      "utf8",
    );

    const sessionId = "catalogless-llm-session";
    await writeSessionRecord(homeDir, {
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const requestLog = path.join(homeDir, "requests.log");
    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "set", "llm", " smart-model "],
      homeDir,
      { env: { ACPX_TEST_REQUEST_LOG: requestLog } },
    );
    assert.equal(result.code, 0, result.stderr);

    const setRequests = (await readRecordedRequests(requestLog)).filter(
      (request) => request.method === "session/set_config_option",
    );
    assert.deepEqual(
      setRequests.map((request) => request.params?.value),
      ["smart-model"],
    );
  });
});
test("set rejects a whitespace-only value before connecting", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex", "set", "verbosity", "   "], homeDir);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Config option value must not be empty/);
  });
});

test("cancel prints nothing to cancel and exits success when no session exists", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace", "packages", "app");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex", "cancel"], homeDir);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /nothing to cancel/);
  });
});

test("cancel resolves named session when -s is before subcommand", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "named-cancel-session",
      acpSessionId: "named-cancel-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "named",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "-s", "named", "cancel"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    assert.equal(payload.action, "cancel_result");
    assert.equal(payload.acpxRecordId, "named-cancel-session");
    assert.equal(payload.cancelled, false);
  });
});

test("status resolves named session when -s is before subcommand", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "named-status-session",
      acpSessionId: "named-status-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "named",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "-s", "named", "status"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    assert.equal(payload.action, "status_snapshot");
    assert.equal(payload.acpxRecordId, "named-status-session");
    assert.equal(payload.status, "idle");
    assert.equal(payload.summary, "session idle; queue owner will start on next prompt");
    assert.notEqual(payload.status, "no-session");
    assert.equal(payload.agentSessionId, undefined);
  });
});

test("status reports idle for resumable sessions without a live queue owner", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const keeper = await startKeeperProcess();

    try {
      await writeSessionRecord(homeDir, {
        acpxRecordId: "idle-status-session",
        acpSessionId: "idle-status-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:01:00.000Z",
        lastPromptAt: "2026-01-01T00:01:00.000Z",
        closed: false,
        pid: keeper.pid,
        agentStartedAt: "2026-01-01T00:00:00.000Z",
        lastAgentExitCode: 0,
        lastAgentExitAt: "2026-01-01T00:02:00.000Z",
      });

      const json = await runCli(["--cwd", cwd, "--format", "json", "codex", "status"], homeDir);
      assert.equal(json.code, 0, json.stderr);
      const payload = JSON.parse(json.stdout.trim()) as Record<string, unknown>;
      assert.equal(payload.action, "status_snapshot");
      assert.equal(payload.status, "idle");
      assert.equal(payload.summary, "session idle; queue owner will start on next prompt");
      assert.equal(payload.pid, undefined);
      assert.equal(payload.exitCode, undefined);

      const text = await runCli(["--cwd", cwd, "codex", "status"], homeDir);
      assert.equal(text.code, 0, text.stderr);
      assert.match(text.stdout, /status: idle/);
      assert.match(text.stdout, /pid: -/);
      assert.doesNotMatch(text.stdout, /exitCode:/);
    } finally {
      stopProcess(keeper);
    }
  });
});

test("status --all reports every open saved session and skips closed records", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const other = path.join(homeDir, "other");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(other, { recursive: true });
    const records = [
      ["older-open", cwd, "2026-01-01T00:00:00.000Z", false, "alpha", AGENT_REGISTRY.codex],
      ["newer-open", other, "2026-02-01T00:00:00.000Z", false, "beta", AGENT_REGISTRY.codex],
      ["closed-open", cwd, "2026-03-01T00:00:00.000Z", true, "gone", AGENT_REGISTRY.codex],
      ["other-agent", cwd, "2026-04-01T00:00:00.000Z", false, "gamma", AGENT_REGISTRY.claude],
    ] as const;
    for (const [id, dir, lastUsedAt, closed, name, agentCommand] of records) {
      await writeSessionRecord(homeDir, {
        acpxRecordId: id,
        acpSessionId: id,
        agentCommand,
        cwd: dir,
        name,
        createdAt: lastUsedAt,
        lastUsedAt,
        closed,
      });
    }

    await writeSessionRecord(homeDir, {
      acpxRecordId: "cwd-current",
      acpSessionId: "cwd-current",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-15T00:00:00.000Z",
      lastUsedAt: "2026-01-15T00:00:00.000Z",
      closed: false,
    });

    const current = await runCli(["--cwd", cwd, "--format", "json", "codex", "status"], homeDir);
    assert.equal(current.code, 0, current.stderr);
    const currentPayload = JSON.parse(current.stdout) as {
      action: string;
      acpxRecordId?: string;
      status: string;
    };
    assert.equal(currentPayload.action, "status_snapshot");
    assert.equal(currentPayload.acpxRecordId, "cwd-current");
    assert.equal(currentPayload.status, "idle");

    const empty = await runCli(
      ["--cwd", cwd, "--format", "json", "gemini", "status", "--all"],
      homeDir,
    );
    assert.equal(empty.code, 0, empty.stderr);
    const emptyPayload = JSON.parse(empty.stdout) as { action: string; status: string };
    assert.equal(emptyPayload.action, "status_snapshot");
    assert.equal(emptyPayload.status, "no-session");

    const listed = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "status", "--all"],
      homeDir,
    );
    assert.equal(listed.code, 0, listed.stderr);
    const payload = JSON.parse(listed.stdout) as {
      action: string;
      sessions: Array<{ acpxRecordId: string; status: string }>;
    };
    assert.equal(payload.action, "status_list");
    assert.deepEqual(
      payload.sessions.map((session) => [session.acpxRecordId, session.status]),
      [
        ["newer-open", "idle"],
        ["cwd-current", "idle"],
        ["older-open", "idle"],
      ],
    );

    const text = await runCli(["--cwd", cwd, "codex", "status", "--all"], homeDir);
    assert.equal(text.code, 0, text.stderr);
    assert.match(
      text.stdout,
      /session: newer-open[\s\S]*status: idle[\s\S]*session: cwd-current[\s\S]*status: idle[\s\S]*session: older-open/,
    );
    assert.doesNotMatch(text.stdout, /closed-open|other-agent/);

    const quiet = await runCli(
      ["--cwd", cwd, "--format", "quiet", "codex", "status", "--all"],
      homeDir,
    );
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.equal(quiet.stdout, "newer-open\tidle\ncwd-current\tidle\nolder-open\tidle\n");

    const conflict = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "-s", "alpha", "status", "--all"],
      homeDir,
    );
    assert.equal(conflict.code, 2, conflict.stdout + conflict.stderr);
    assert.equal(parseSingleAcpErrorLine(conflict.stdout).data?.acpxCode, "USAGE");
  });
});

test("set-mode resolves named session when -s is before subcommand", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    const missingAgentCommand = "acpx-test-missing-agent-binary";
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: { command: missingAgentCommand },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await writeSessionRecord(homeDir, {
      acpxRecordId: "named-set-mode-session",
      acpSessionId: "named-set-mode-session",
      agentCommand: missingAgentCommand,
      cwd,
      name: "named",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "codex", "-s", "named", "set-mode", "plan"],
      homeDir,
    );

    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /No acpx session found/);
    assert.match(result.stderr, /ENOENT|spawn|not found/i);
  });
});

test("set resolves named session when -s is before subcommand", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    const missingAgentCommand = "acpx-test-missing-agent-binary-2";
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: { command: missingAgentCommand },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await writeSessionRecord(homeDir, {
      acpxRecordId: "named-set-config-session",
      acpSessionId: "named-set-config-session",
      agentCommand: missingAgentCommand,
      cwd,
      name: "named",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(
      ["--cwd", cwd, "codex", "-s", "named", "set", "approval_policy", "strict"],
      homeDir,
    );

    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /No acpx session found/);
    assert.match(result.stderr, /ENOENT|spawn|not found/i);
  });
});

test("prompt resolves named session across session flag placements", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    const missingAgentCommand = "acpx-test-missing-agent-binary-3";
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            codex: { command: missingAgentCommand },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await writeSessionRecord(homeDir, {
      acpxRecordId: "named-prompt-session",
      acpSessionId: "named-prompt-session",
      agentCommand: missingAgentCommand,
      cwd,
      name: "named",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const cases = [
      ["codex", "-s", "named", "prompt", "ping"],
      ["codex", "--session", "named", "prompt", "ping"],
      ["codex", "prompt", "-s", "named", "ping"],
      ["codex", "prompt", "--session", "named", "ping"],
    ];

    for (const args of cases) {
      const result = await runCli(["--cwd", cwd, ...args], homeDir);

      assert.equal(result.code, 1, args.join(" "));
      assert.doesNotMatch(result.stderr, /No acpx session found/, args.join(" "));
      assert.match(result.stderr, /session named \(named-prompt-session\)/, args.join(" "));
    }
  });
});

test("prompt reads from stdin when no prompt argument is provided", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(["--cwd", cwd, "codex"], homeDir, {
      stdin: "fix the tests\n",
    });

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
    assert.doesNotMatch(result.stderr, /Prompt is required/);
  });
});

test("prompt reads from --file for persistent prompts", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "prompt.md"), "fix the tests\n", "utf8");

    const result = await runCli(["--cwd", cwd, "codex", "--file", "prompt.md"], homeDir);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
    assert.doesNotMatch(result.stderr, /Prompt is required/);
  });
});

test("prompt supports --file - with additional argument text", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      ["--cwd", cwd, "codex", "--file", "-", "additional context"],
      homeDir,
      { stdin: "from stdin\n" },
    );

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
    assert.doesNotMatch(result.stderr, /Prompt is required/);
  });
});

test("exec accepts structured ACP prompt blocks from stdin", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "quiet", "exec"],
      homeDir,
      {
        stdin: JSON.stringify([
          { type: "text", text: "inspect-prompt" },
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
          { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
        ]),
      },
    );

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as Array<Record<string, unknown>>;
    assert.deepEqual(payload, [
      { type: "text", text: "inspect-prompt" },
      { type: "image", mimeType: "image/png", bytes: 8 },
      { type: "audio", mimeType: "audio/wav", bytes: 8 },
    ]);
  });
});

test("prompt preserves structured ACP prompt blocks through the queue owner", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const created = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "sessions", "new"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);

    const result = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "quiet", "prompt"],
      homeDir,
      {
        stdin: JSON.stringify([
          { type: "text", text: "inspect-prompt" },
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
          { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
        ]),
      },
    );

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as Array<Record<string, unknown>>;
    assert.deepEqual(payload, [
      { type: "text", text: "inspect-prompt" },
      { type: "image", mimeType: "image/png", bytes: 8 },
      { type: "audio", mimeType: "audio/wav", bytes: 8 },
    ]);
  });
});

test("exec rejects structured image prompts with invalid mime types", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "quiet", "exec"],
      homeDir,
      {
        stdin: JSON.stringify([
          { type: "text", text: "inspect-prompt" },
          { type: "image", mimeType: "application/json", data: "aW1hZ2U=" },
        ]),
      },
    );

    assert.equal(result.code, 2);
    assert.match(
      `${result.stdout}\n${result.stderr}`,
      /image block mimeType must start with image\//i,
    );
  });
});

test("exec rejects structured image prompts with invalid base64 payloads", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const result = await runCli(
      ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "quiet", "exec"],
      homeDir,
      {
        stdin: JSON.stringify([
          { type: "text", text: "inspect-prompt" },
          { type: "image", mimeType: "image/png", data: "%%%" },
        ]),
      },
    );

    assert.equal(result.code, 2);
    assert.match(`${result.stdout}\n${result.stderr}`, /image block data must be valid base64/i);
  });
});

test("prompt subcommand accepts --file without being consumed by parent command", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "prompt.md"), "fix the tests\n", "utf8");

    const result = await runCli(["--cwd", cwd, "codex", "prompt", "--file", "prompt.md"], homeDir);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /No acpx session found/);
    assert.doesNotMatch(result.stderr, /unknown option/i);
  });
});

test("exec subcommand accepts --file without being consumed by parent command", async () => {
  await withTempHome(async (homeDir) => {
    const promptPath = path.join(homeDir, "prompt.txt");
    await fs.writeFile(promptPath, "say exactly: file-flag-test\n", "utf8");

    const result = await runCli(["custom-agent", "exec", "--file", promptPath], homeDir);

    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /unknown option/i);
  });
});

test("sessions history prints stored history entries", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "history-session",
      acpSessionId: "history-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
      title: null,
      messages: [
        {
          User: {
            id: "7d7b0e67-9725-4f57-ba31-491bf4f97767",
            content: [{ Text: "first message" }],
          },
        },
        {
          Agent: {
            content: [{ Text: "second message" }],
            tool_results: {},
          },
        },
      ],
      updated_at: "2026-01-01T00:02:00.000Z",
      cumulative_token_usage: {},
      request_token_usage: {},
    });

    const result = await runCli(
      ["--cwd", cwd, "codex", "sessions", "history", "--limit", "1"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /second message/);
    assert.doesNotMatch(result.stdout, /first message/);
  });
});

test("sessions history previews image content compactly without dumping base64", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const largeBase64 = "A".repeat(4096);
    await writeSessionRecord(homeDir, {
      acpxRecordId: "image-history-session",
      acpSessionId: "image-history-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
      title: null,
      messages: [
        {
          User: {
            id: "user-image-prompt",
            content: [
              { Text: "inspect screenshot" },
              {
                Image: {
                  source: largeBase64,
                },
              },
              { Image: { source: largeBase64, mime_type: "image/png" } },
            ],
          },
        },
        {
          Agent: {
            content: [{ Text: "received image" }],
            tool_results: {},
          },
        },
      ],
      updated_at: "2026-01-01T00:02:00.000Z",
      cumulative_token_usage: {},
      request_token_usage: {},
    });

    const result = await runCli(["--cwd", cwd, "codex", "sessions", "history"], homeDir);

    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(largeBase64));
    assert.match(result.stdout, /\[image\] image \[image\] image\/png/);
  });
});

test("sessions import --cwd overrides the destination cwd without replacing global cwd", async () => {
  await withTempHome(async (homeDir) => {
    const sourceCwd = path.join(homeDir, "source");
    const destinationCwd = path.join(homeDir, "restored");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(sourceCwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "export-source",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd: sourceCwd,
      name: "debug",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
    });

    const exported = await runCli(
      [
        "--cwd",
        sourceCwd,
        "--format",
        "quiet",
        "codex",
        "sessions",
        "export",
        "debug",
        "--output",
        archivePath,
      ],
      homeDir,
    );
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(exported.stdout.trim(), archivePath);
    await fs.rm(sessionFilePath(homeDir, "export-source"));

    const imported = await runCli(
      [
        "--cwd",
        sourceCwd,
        "--format",
        "json",
        "codex",
        "sessions",
        "import",
        archivePath,
        "--name",
        "debug-copy",
        "--cwd",
        destinationCwd,
      ],
      homeDir,
    );
    assert.equal(imported.code, 0, imported.stderr);
    const payload = JSON.parse(imported.stdout) as { record_id?: string; cwd?: string };
    assert.equal(payload.cwd, destinationCwd);
    assert.equal(typeof payload.record_id, "string");

    const record = JSON.parse(
      await fs.readFile(sessionFilePath(homeDir, payload.record_id ?? ""), "utf8"),
    ) as { cwd?: string; name?: string };
    assert.equal(record.cwd, destinationCwd);
    assert.equal(record.name, "debug-copy");
  });
});

test("sessions export omits agent_name for raw --agent overrides", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "raw-agent-source",
      acpSessionId: "provider-session",
      agentCommand: MOCK_AGENT_COMMAND,
      cwd,
      name: "debug",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
    });

    const exported = await runCli(
      [
        "--agent",
        MOCK_AGENT_COMMAND,
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "sessions",
        "export",
        "debug",
        "--output",
        archivePath,
      ],
      homeDir,
    );
    assert.equal(exported.code, 0, exported.stderr);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session?: { agent_name?: unknown };
    };
    assert.equal(archive.session?.agent_name, undefined);
  });
});

test("sessions import rejects archives for a different invoked agent", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "codex-export-source",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
    });

    const exported = await runCli(
      [
        "--cwd",
        cwd,
        "--format",
        "quiet",
        "codex",
        "sessions",
        "export",
        "debug",
        "--output",
        archivePath,
      ],
      homeDir,
    );
    assert.equal(exported.code, 0, exported.stderr);

    const imported = await runCli(
      ["--cwd", cwd, "claude", "sessions", "import", archivePath, "--name", "wrong-agent"],
      homeDir,
    );
    assert.equal(imported.code, 2);
    assert.match(imported.stderr, /does not match the requested agent/);
  });
});

test("sessions prune dry-run previews closed sessions without deleting", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "prune-dry-run",
      acpSessionId: "prune-dry-run",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: true,
      closedAt: "2026-01-01T00:10:00.000Z",
    });
    await writeSessionRecord(homeDir, {
      acpxRecordId: "prune-open",
      acpSessionId: "prune-open",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:20:00.000Z",
      closed: false,
    });

    const result = await runCli(["--cwd", cwd, "codex", "sessions", "prune", "--dry-run"], homeDir);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\[DRY RUN\] Would prune 1 session/);
    assert.match(result.stdout, /prune-dry-run/);
    assert.doesNotMatch(result.stdout, /prune-open/);
    assert.ok(await fileExists(sessionFilePath(homeDir, "prune-dry-run")));
    assert.ok(await fileExists(sessionFilePath(homeDir, "prune-open")));
  });
});

test("sessions prune --before rejects impossible calendar dates without deleting", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const sessionDir = path.join(homeDir, ".acpx", "sessions");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "prune-invalid-before",
      acpSessionId: "prune-invalid-before",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-03-01T00:00:00.000Z",
      lastUsedAt: "2026-03-01T00:10:00.000Z",
      closed: true,
      closedAt: "2026-03-01T00:10:00.000Z",
    });

    const streamFile = path.join(
      sessionDir,
      `${encodeURIComponent("prune-invalid-before")}.stream.ndjson`,
    );
    await fs.writeFile(streamFile, "event-data\n", "utf8");
    const recordPath = sessionFilePath(homeDir, "prune-invalid-before");

    for (const before of [
      "2026-02-30",
      " 2026-02-30",
      "2026-2-30",
      "2026/2/30",
      "February 30, 2026",
    ]) {
      const result = await runCli(
        ["--cwd", cwd, "codex", "sessions", "prune", "--before", before, "--include-history"],
        homeDir,
      );

      assert.equal(result.code, 2, `${before}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /valid date/, before);
      assert.ok(await fileExists(recordPath), before);
      assert.ok(await fileExists(streamFile), before);
      assert.equal(await fs.readFile(streamFile, "utf8"), "event-data\n", before);
    }
  });
});

test("sessions prune supports json output and include-history", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const sessionDir = path.join(homeDir, ".acpx", "sessions");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "prune-json",
      acpSessionId: "prune-json",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: true,
      closedAt: "2026-01-01T00:10:00.000Z",
    });

    const safeId = encodeURIComponent("prune-json");
    const streamFile = path.join(sessionDir, `${safeId}.stream.ndjson`);
    await fs.writeFile(streamFile, "event-data\n", "utf8");

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "sessions", "prune", "--include-history"],
      homeDir,
    );

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as {
      action?: string;
      dryRun?: boolean;
      count?: number;
      bytesFreed?: number;
      pruned?: string[];
    };
    assert.equal(payload.action, "sessions_pruned");
    assert.equal(payload.dryRun, false);
    assert.equal(payload.count, 1);
    assert.ok((payload.bytesFreed ?? 0) > 0);
    assert.deepEqual(payload.pruned, ["prune-json"]);
    assert.ok(!(await fileExists(sessionFilePath(homeDir, "prune-json"))));
    assert.ok(!(await fileExists(streamFile)));
  });
});

test("local session reads leave an empty home untouched", async () => {
  await withTempHome(async (homeDir) => {
    const sessionDir = path.join(homeDir, ".acpx", "sessions");
    const exportPath = path.join(homeDir, "export.json");
    const commands: Array<[string[], number]> = [
      [["sessions", "list", "--local"], 0],
      [["sessions", "show"], 1],
      [["sessions", "read"], 1],
      [["sessions", "history"], 1],
      [["sessions", "export", "--output", exportPath], 2],
      [["sessions", "prune", "--dry-run"], 0],
      [["sessions", "prune"], 0],
      [["status"], 0],
      [["cancel"], 0],
      [["set-mode", "plan"], 4],
    ];
    for (const [command, code] of commands) {
      const result = await runCli(["--format", "json", "pi", ...command], homeDir);
      assert.equal(result.code, code, result.stderr);
      assert.equal(await fileExists(sessionDir), false, command.join(" "));
    }
  });
});

test("sessions read prints full history by default and supports --tail", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecord(homeDir, {
      acpxRecordId: "read-session",
      acpSessionId: "read-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:10:00.000Z",
      closed: false,
      title: null,
      messages: [
        {
          User: {
            id: "4cb89fd7-0dd5-4bdd-8f50-3de20eaa58a5",
            content: [{ Text: "first message" }],
          },
        },
        {
          Agent: {
            content: [{ Text: "second message" }],
            tool_results: {},
          },
        },
      ],
      updated_at: "2026-01-01T00:02:00.000Z",
      cumulative_token_usage: {},
      request_token_usage: {},
    });

    const full = await runCli(["--cwd", cwd, "codex", "sessions", "read"], homeDir);
    assert.equal(full.code, 0, full.stderr);
    assert.match(full.stdout, /first message/);
    assert.match(full.stdout, /second message/);
    assert.match(full.stdout, /\(2\/2 shown\)/);

    const tail = await runCli(["--cwd", cwd, "codex", "sessions", "read", "--tail", "1"], homeDir);
    assert.equal(tail.code, 0, tail.stderr);
    assert.match(tail.stdout, /second message/);
    assert.doesNotMatch(tail.stdout, /first message/);
    assert.match(tail.stdout, /\(1\/2 shown\)/);
  });
});

test("status reports running queue owner when owner socket is reachable", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const sessionId = "status-live";
    const keeper = await startKeeperProcess();
    const { lockPath, socketPath } = queuePaths(homeDir, sessionId);

    const server = net.createServer((socket) => {
      socket.end();
    });

    try {
      await writeSessionRecord(homeDir, {
        acpxRecordId: sessionId,
        acpSessionId: sessionId,
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
        lastPromptAt: "2026-01-01T00:00:00.000Z",
        closed: false,
        pid: keeper.pid,
        agentStartedAt: "2026-01-01T00:00:00.000Z",
      });

      await writeQueueOwnerLock({
        lockPath,
        pid: keeper.pid,
        sessionId,
        socketPath,
      });
      await listenServer(server, socketPath);

      const result = await runCli(["--cwd", cwd, "codex", "status"], homeDir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /status: running/);
    } finally {
      await closeServer(server);
      await cleanupOwnerArtifacts({ socketPath, lockPath });
      stopProcess(keeper);
    }
  });
});

test("status reports dead when queue owner lease is present but unreachable", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const sessionId = "status-unreachable-owner";
    const keeper = await startKeeperProcess();
    const { lockPath, socketPath } = queuePaths(homeDir, sessionId);

    try {
      await writeSessionRecord(homeDir, {
        acpxRecordId: sessionId,
        acpSessionId: sessionId,
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
        lastPromptAt: "2026-01-01T00:00:00.000Z",
        closed: false,
        pid: keeper.pid,
        agentStartedAt: "2026-01-01T00:00:00.000Z",
      });

      await writeQueueOwnerLock({
        lockPath,
        pid: keeper.pid,
        sessionId,
        socketPath,
      });

      const result = await runCli(["--cwd", cwd, "--format", "json", "codex", "status"], homeDir);
      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      assert.equal(payload.status, "dead");
      assert.equal(payload.summary, "queue owner unavailable");
    } finally {
      await cleanupOwnerArtifacts({ socketPath, lockPath });
      stopProcess(keeper);
    }
  });
});

test("config defaults are loaded from global and project config files", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          defaultAgent: "codex",
          format: "json",
          agents: {
            "my-custom": { command: "custom-global" },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(cwd, ".acpxrc.json"),
      `${JSON.stringify(
        {
          agents: {
            "my-custom": { command: "custom-project" },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await writeSessionRecord(homeDir, {
      acpxRecordId: "custom-config-session",
      acpSessionId: "custom-config-session",
      agentCommand: "custom-project",
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      closed: false,
    });

    const result = await runCli(["--cwd", cwd, "my-custom", "sessions", "--local"], homeDir);

    assert.equal(result.code, 0, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout.trim()));
    assert.match(result.stdout, /custom-config-session/);
  });
});

test("CLI rejects blank raw-agent overrides before reading input or launching its default", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const configDir = path.join(homeDir, ".acpx");
    const pidFile = path.join(homeDir, "adapter.pid");
    await fs.mkdir(cwd);
    await fs.mkdir(configDir);
    await fs.writeFile(
      path.join(configDir, "config.json"),
      JSON.stringify({
        defaultAgent: "fixture",
        agents: {
          fixture: { argv: [process.execPath, MOCK_AGENT_PATH, "--pid-file", pidFile] },
        },
      }),
    );
    const cases = [
      {
        agent: ["--agent", ""],
        json: false,
        command: ["sessions", "list", "--local"],
      },
      {
        agent: ["--agent="],
        json: true,
        command: ["exec", "--file", path.join(cwd, "missing-prompt.txt")],
      },
      {
        agent: ["--agent", " \t"],
        json: false,
        command: ["exec", "echo must-not-run"],
      },
      {
        agent: ["--agent= \t"],
        json: true,
        command: ["sessions", "list", "--local"],
      },
    ];
    for (const entry of cases) {
      const output = entry.json ? ["--format", "json", "--json-strict"] : ["--format", "quiet"];
      const result = await runCli(
        ["--cwd", cwd, ...output, ...entry.agent, ...entry.command],
        homeDir,
        { timeoutMs: 10_000 },
      );
      assert.equal(result.code, 2, result.stdout + result.stderr);
      if (entry.json) {
        const error = parseSingleAcpErrorLine(result.stdout);
        assert.equal(error.data?.acpxCode, "USAGE");
        assert.match(error.message ?? "", /agent.*empty/iu);
        assert.equal(result.stderr, "");
      } else {
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^\[acpx\] error: USAGE [^\n]*agent[^\n]*empty[^\n]*\n$/iu);
      }
      await assert.rejects(fs.access(pidFile), { code: "ENOENT" });
      assert.deepEqual(await fs.readdir(configDir), ["config.json"]);
    }

    const control = await runCli(
      ["--cwd", cwd, "--format", "quiet", "exec", "echo default-control"],
      homeDir,
      { timeoutMs: 10_000 },
    );
    assert.equal(control.code, 0, control.stderr);
    assert.equal(control.stdout.trim(), "default-control");
    await fs.access(pidFile);
  });
});

test("invalid option values are reported once in text and quiet output", async () => {
  await withTempHome(async (homeDir) => {
    for (const entry of [
      { args: ["--timeout", "abc", "codex", "hello"], message: /argument 'abc' is invalid/ },
      {
        args: ["codex", "sessions", "history", "--limit", "0"],
        message: /argument '0' is invalid/,
      },
    ]) {
      const text = await runCli(["--cwd", homeDir, "--format", "text", ...entry.args], homeDir);
      assert.equal(text.code, 2, text.stderr);
      assert.equal(text.stderr.split("\n").filter((line) => entry.message.test(line)).length, 1);
      assert.match(text.stderr, /Usage: acpx/);

      const quiet = await runCli(["--cwd", homeDir, "--format", "quiet", ...entry.args], homeDir);
      assert.equal(quiet.code, 2, quiet.stderr);
      assert.equal(quiet.stdout, "");
      assert.match(quiet.stderr, /^\[acpx\] error: USAGE [^\n]+\n$/u);
      assert.match(quiet.stderr, entry.message);
    }

    // Usage errors thrown by command actions bypass Commander output and stay visible.
    const action = await runCli(
      ["--cwd", homeDir, "--format", "text", "compare", "codex"],
      homeDir,
    );
    assert.equal(action.code, 2, action.stderr);
    assert.equal(action.stderr, "Usage: acpx compare <agent>... '<prompt>'\n");
  });
});

test("exec subcommand is blocked when disableExec is true", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          disableExec: true,
          agents: {
            codex: { command: MOCK_AGENT_COMMAND },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const result = await runCli(["--cwd", cwd, "codex", "exec", "hello"], homeDir);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /exec subcommand is disabled by configuration/);
  });
});

for (const mode of ["json", "strict", "quiet", "config-quiet"] as const) {
  test(`disabled exec preserves ${mode} diagnostics before reading prompt input`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      const configDir = path.join(homeDir, ".acpx");
      const pidFile = path.join(homeDir, "adapter.pid");
      await fs.mkdir(cwd);
      await fs.mkdir(configDir);
      await fs.writeFile(
        path.join(configDir, "config.json"),
        JSON.stringify({
          disableExec: true,
          format: mode === "config-quiet" ? "quiet" : "text",
          agents: {
            codex: { argv: [process.execPath, MOCK_AGENT_PATH, "--pid-file", pidFile] },
          },
        }),
      );
      const flags =
        mode === "strict"
          ? ["--format", "json", "--json-strict"]
          : mode === "config-quiet"
            ? []
            : ["--format", mode];
      const keepStdinOpen = mode === "config-quiet";
      const file = keepStdinOpen ? "-" : path.join(cwd, "missing-prompt.txt");
      const result = await runCli(
        ["--cwd", cwd, ...flags, "codex", "exec", "--file", file],
        homeDir,
        { keepStdinOpen, timeoutMs: 10_000 },
      );
      const message = "exec subcommand is disabled by configuration (disableExec: true)";
      assert.equal(result.code, 1, result.stdout + result.stderr);
      if (mode === "json" || mode === "strict") {
        const lines = result.stdout.trimEnd().split(/\r?\n/u);
        assert.equal(lines.length, 1);
        const payload = JSON.parse(lines[0]) as {
          jsonrpc?: string;
          id?: unknown;
          error?: ParsedAcpError;
        };
        assert.equal(payload.jsonrpc, "2.0");
        assert.equal(payload.id, null);
        assert.equal(payload.error?.code, -32603);
        assert.equal(payload.error?.message, message);
        assert.equal(payload.error?.data?.acpxCode, "EXEC_DISABLED");
        assert.equal(payload.error?.data?.origin, "cli");
        assert.equal(result.stderr, "");
      } else {
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, `[acpx] error: EXEC_DISABLED ${message}\n`);
      }
      await assert.rejects(fs.access(pidFile), { code: "ENOENT" });
      assert.deepEqual(await fs.readdir(configDir), ["config.json"]);
    });
  });
}

test("agents sharing a command with an agent environment are rejected only for session use", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({
        agents: {
          work: { command: MOCK_AGENT_COMMAND, envAllow: [], env: { TOKEN: "work" } },
          plain: { command: MOCK_AGENT_COMMAND },
        },
      })}\n`,
      "utf8",
    );

    // Inspection and one-shot launches do not share a queue owner.
    const shown = await runCli(["--cwd", cwd, "config", "show"], homeDir);
    assert.equal(shown.code, 0, shown.stderr);
    for (const agent of ["work", "plain"]) {
      const exec = await runCli(
        ["--cwd", cwd, "--format", "quiet", agent, "exec", "echo hi"],
        homeDir,
      );
      assert.equal(exec.code, 0, exec.stderr);
      assert.equal(exec.stdout.trim(), "hi");
    }

    // Starting or joining a persistent session would share one environment.
    for (const args of [
      ["work", "sessions", "new"],
      ["plain", "sessions", "new"],
      ["plain", "prompt", "echo hi"],
    ]) {
      const result = await runCli(["--cwd", cwd, ...args], homeDir);
      assert.notEqual(result.code, 0, args.join(" "));
      assert.match(result.stderr, /Agents "work" and "plain" use the same command/u);
    }

    // A raw --agent command is checked against configured agents as well.
    const override = await runCli(
      ["--cwd", cwd, "--agent", MOCK_AGENT_COMMAND, "prompt", "echo hi"],
      homeDir,
    );
    assert.notEqual(override.code, 0);
    assert.match(override.stderr, /Agents "work" and "--agent .+" use the same command/u);
  });
});

test("agents with equivalent environment policies share a session command", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({
        agents: {
          work: { command: MOCK_AGENT_COMMAND, envAllow: ["KEPT"], env: { TOKEN: "shared" } },
          review: {
            command: MOCK_AGENT_COMMAND,
            envAllow: ["KEPT", "KEPT"],
            envBlock: [],
            env: { TOKEN: "shared" },
          },
        },
      })}\n`,
      "utf8",
    );
    const env = { KEPT: "kept", DROPPED: "dropped" };
    const envPrompt = "env KEPT DROPPED TOKEN";
    const expectedEnv = { KEPT: "kept", TOKEN: "shared" };

    const created = await runCli(["--cwd", cwd, "work", "sessions", "new"], homeDir, { env });
    assert.equal(created.code, 0, created.stderr);
    const ensured = await runCli(["--cwd", cwd, "review", "sessions", "ensure"], homeDir, { env });
    assert.equal(ensured.code, 0, ensured.stderr);
    for (const agent of ["review", "work"]) {
      const prompted = await runCli(
        ["--cwd", cwd, "--format", "quiet", "--ttl", "0.01", agent, "prompt", envPrompt],
        homeDir,
        { env },
      );
      assert.equal(prompted.code, 0, `${agent}: ${prompted.stderr}`);
      assert.deepEqual(JSON.parse(prompted.stdout), expectedEnv);
    }

    // A raw command inherits everything, so it differs from both and is refused.
    const raw = await runCli(
      ["--cwd", cwd, "--agent", MOCK_AGENT_COMMAND, "prompt", "echo hi"],
      homeDir,
      { env },
    );
    assert.notEqual(raw.code, 0);
    assert.match(raw.stderr, /Agents "(work|review)" and "--agent .+" use the same command/u);
  });
});

test("exec subcommand works when disableExec is false", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          disableExec: false,
          agents: {
            codex: { command: MOCK_AGENT_COMMAND },
            // An agent with its own environment needs a command no other agent uses.
            isolated: {
              command: `${MOCK_AGENT_COMMAND} --supports-close-session`,
              envAllow: ["KEPT", "BLOCKED"],
              envBlock: ["BLOCKED"],
              env: { INJECTED: "from-config" },
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const result = await runCli(
      ["--cwd", cwd, "--format", "json", "codex", "exec", "echo hello"],
      homeDir,
    );

    // exec should work (exit code 0) since disableExec is false
    assert.equal(result.code, 0, result.stderr);

    const expectedEnv = { KEPT: "kept", INJECTED: "from-config" };
    const envPrompt = "env KEPT BLOCKED DROPPED INJECTED";
    const env = { KEPT: "kept", BLOCKED: "blocked", DROPPED: "dropped" };
    const isolatedExec = await runCli(
      ["--cwd", cwd, "--format", "quiet", "isolated", "exec", envPrompt],
      homeDir,
      { env },
    );
    assert.equal(isolatedExec.code, 0, isolatedExec.stderr);
    assert.deepEqual(JSON.parse(isolatedExec.stdout), expectedEnv);

    const created = await runCli(["--cwd", cwd, "isolated", "sessions", "new"], homeDir, { env });
    assert.equal(created.code, 0, created.stderr);
    const isolatedPrompt = await runCli(
      ["--cwd", cwd, "--format", "quiet", "--ttl", "0.01", "isolated", "prompt", envPrompt],
      homeDir,
      { env },
    );
    assert.equal(isolatedPrompt.code, 0, isolatedPrompt.stderr);
    assert.deepEqual(JSON.parse(isolatedPrompt.stdout), expectedEnv);
  });
});

async function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-cli-test-home-"));
  try {
    await run(tempHome);
  } finally {
    await fs.rm(tempHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

type CliRunOptions = {
  stdin?: string;
  keepStdinOpen?: boolean;
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

async function runShell(command: string, env: NodeJS.ProcessEnv = {}): Promise<CliRunResult> {
  return await new Promise<CliRunResult>((resolve) => {
    const child = spawn("/bin/bash", ["-o", "pipefail", "-c", command], {
      env: {
        ...process.env,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function runCli(
  args: string[],
  homeDir: string,
  options: CliRunOptions = {},
): Promise<CliRunResult> {
  return await new Promise<CliRunResult>((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        HOME: homeDir,
        ...(process.platform === "win32" ? { USERPROFILE: homeDir } : {}),
        ...options.env,
      },
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    if (!options.keepStdinOpen) {
      child.stdin.end(options.stdin);
    } else if (options.stdin != null) {
      child.stdin.write(options.stdin);
    }

    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;
    if (options.timeoutMs != null && options.timeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        if (child.exitCode == null && child.signalCode == null) {
          child.kill("SIGKILL");
        }
      }, options.timeoutMs);
    }

    child.once("close", (code) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (timedOut) {
        stderr += `[test] timed out after ${options.timeoutMs}ms\n`;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

function makeSessionRecord(record: Parameters<typeof makeSessionRecordFixture>[0]): SessionRecord {
  return makeSessionRecordFixture(record, {
    defaultName: false,
    defaultAcpx: false,
    resolveCwd: false,
  });
}

async function writeSessionRecord(
  homeDir: string,
  record: Parameters<typeof makeSessionRecord>[0],
): Promise<void> {
  await writeSessionRecordFile(homeDir, makeSessionRecord(record));
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
