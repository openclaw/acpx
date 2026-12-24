import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { LEGACY_AGENT_COMMANDS } from "../src/acp/builtin-command-migration.js";
import { normalizeAgentCommandInput, splitCommandLine } from "../src/acp/client-process.js";
import { AGENT_ARGV_REGISTRY, AGENT_REGISTRY } from "../src/agent-registry.js";
import { withTimeout } from "../src/async-control.js";
import {
  parseSessionRecord,
  resolveSessionRecord,
  serializeSessionRecordForDisk,
  writeSessionRecord as persistSessionRecord,
} from "../src/session/persistence.js";
import {
  fileExists,
  makeSessionRecord as makeSessionRecordFixture,
  sessionFilePath,
  withTempHome as withTempHomeFixture,
  writeSessionRecordFile as writeSessionRecord,
} from "./runtime-test-helpers.js";

type SessionModule = typeof import("../src/session/session.js");

const SESSION_MODULE_URL = new URL("../src/session/session.js", import.meta.url);

for (const origin of ["new", "resume", "unknown", undefined] as const) {
  test(`session creation provenance roundtrips conservatively: ${origin}`, () => {
    const record = makeSessionRecord({
      acpxRecordId: "session-origin",
      acpSessionId: "provider-session-origin",
      agentCommand: "agent",
      cwd: "/tmp/session-origin",
    });
    const parsed = parseSessionRecord({
      ...serializeSessionRecordForDisk(record),
      acpx: { session_origin: origin },
    });
    assert.ok(parsed);
    const expected = origin === "new" || origin === "resume" ? origin : undefined;
    assert.equal(parsed.acpx?.session_origin, expected);
    const reloaded = parseSessionRecord(
      JSON.parse(JSON.stringify(serializeSessionRecordForDisk(parsed))),
    );
    assert.equal(reloaded?.acpx?.session_origin, expected);
  });
}

for (const messageId of ["__proto__", "constructor", "toString"]) {
  const identity = {
    acpxRecordId: "opaque-usage",
    acpSessionId: "opaque-usage",
    agentCommand: "agent",
    cwd: "/tmp/opaque-usage",
  };
  test(`request usage preserves opaque ${messageId} across disk serialization and parsing`, () => {
    const expectedUsage = Object.fromEntries([
      ["neighbor", { output_tokens: 3 }],
      [messageId, { input_tokens: 2, output_tokens: 7 }],
    ]);
    const record = makeSessionRecord({ ...identity, request_token_usage: expectedUsage });
    const serialized = JSON.stringify(serializeSessionRecordForDisk(record));
    const parsed = parseSessionRecord(JSON.parse(serialized));

    assert.ok(parsed);
    assert.equal(Object.hasOwn(parsed.request_token_usage, messageId), true);
    assert.equal(Object.getPrototypeOf(parsed.request_token_usage), Object.prototype);
    assert.deepEqual(parsed.request_token_usage, expectedUsage);
    assert.equal(JSON.stringify(parsed.request_token_usage), JSON.stringify(expectedUsage));
    const reloaded = parseSessionRecord(
      JSON.parse(JSON.stringify(serializeSessionRecordForDisk(parsed))),
    );
    assert.deepEqual(reloaded?.request_token_usage, expectedUsage);
  });

  test(`request usage rejects invalid counters under opaque ${messageId}`, () => {
    const record = makeSessionRecord({
      ...identity,
      request_token_usage: Object.fromEntries([[messageId, { output_tokens: -1 }]]),
    });
    const serialized = JSON.stringify(serializeSessionRecordForDisk(record));
    assert.equal(parseSessionRecord(JSON.parse(serialized)), null);
  });
}

test("parseSessionRecord preserves structured agent argv", () => {
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: "structured-agent-argv",
      acpSessionId: "structured-agent-argv",
      agentCommand: '"C:\\\\tools\\\\bin\\\\agent.sh"',
      agentArgv: ["C:\\tools\\bin\\agent.sh", "--pipe", "\\\\.\\pipe\\acpx-agent"],
      cwd: "/tmp/structured-agent-argv",
    }),
  );

  const parsed = parseSessionRecord(serialized);

  assert.ok(parsed);
  assert.deepEqual(parsed.agentArgv, [
    "C:\\tools\\bin\\agent.sh",
    "--pipe",
    "\\\\.\\pipe\\acpx-agent",
  ]);
});

test("parseSessionRecord backfills argv for legacy built-in records", () => {
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: "legacy-built-in-argv",
      acpSessionId: "legacy-built-in-argv",
      agentCommand: AGENT_REGISTRY.codex,
      cwd: "/tmp/legacy-built-in-argv",
    }),
  );
  delete serialized.agent_argv;

  const parsed = parseSessionRecord(serialized);

  assert.ok(parsed);
  assert.deepEqual(parsed.agentArgv, AGENT_ARGV_REGISTRY.codex);
});

test("parseSessionRecord backfills argv for historical built-in commands", () => {
  for (const [agentCommand, expectedArgv] of [
    ["npx @zed-industries/codex-acp@^0.12.0", AGENT_ARGV_REGISTRY.codex],
    ["npm exec @agentclientprotocol/claude-agent-acp@^0.37.0", AGENT_ARGV_REGISTRY.claude],
    ["npx -y mux@^0.27.0 acp", AGENT_ARGV_REGISTRY.mux],
    ["gemini --experimental-acp", AGENT_ARGV_REGISTRY.gemini],
    ["kiro-cli acp", AGENT_ARGV_REGISTRY.kiro],
    ["npx opencode-ai", AGENT_ARGV_REGISTRY.opencode],
  ] as const) {
    const serialized = serializeSessionRecordForDisk(
      makeSessionRecord({
        acpxRecordId: agentCommand,
        acpSessionId: agentCommand,
        agentCommand,
        cwd: "/tmp/historical-built-in-argv",
      }),
    );
    delete serialized.agent_argv;

    const parsed = parseSessionRecord(serialized);

    assert.ok(parsed);
    assert.deepEqual(parsed.agentArgv, expectedArgv);
  }
});

const PREVIOUS_CLAUDE_COMMAND = "npx -y @agentclientprotocol/claude-agent-acp@^0.81.2";

function serializeWithAgent(
  id: string,
  agentCommand: string,
  agentArgv: string[] | undefined,
): Record<string, unknown> {
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: id,
      agentCommand,
      agentArgv,
      cwd: "/tmp/built-in-identity-migration",
    }),
  );
  if (agentArgv === undefined) {
    delete serialized.agent_argv;
  }
  return serialized;
}

test("a deferred legacy Codex Fast disable survives a session round trip", () => {
  const record = makeSessionRecord({
    acpxRecordId: "old-speed",
    acpSessionId: "old-speed",
    agentCommand: AGENT_REGISTRY.codex,
    cwd: process.cwd(),
    acpx: { desired_config_options: { "fast-mode": "off" }, pending_codex_speed: "fast-mode" },
  });
  const parsed = parseSessionRecord(serializeSessionRecordForDisk(record));
  assert.equal(parsed?.acpx?.pending_codex_speed, "fast-mode");
});

test("parseSessionRecord migrates records saved under earlier built-in commands", () => {
  for (const [agentCommand, agentArgv, name] of [
    [
      PREVIOUS_CLAUDE_COMMAND,
      ["npx", "-y", "@agentclientprotocol/claude-agent-acp@^0.81.2"],
      "claude",
    ],
    ["npx -y @agentclientprotocol/claude-agent-acp@^0.60.0", undefined, "claude"],
    ["npm exec @agentclientprotocol/claude-agent-acp@^0.81.2", undefined, "claude"],
    [PREVIOUS_CLAUDE_COMMAND, AGENT_ARGV_REGISTRY.claude, "claude"],
    ["npx pi-acp@^0.0.31", ["npx", "pi-acp@^0.0.31"], "pi"],
    ["npx pi-acp@^0.0.33", ["npx", "pi-acp@^0.0.33"], "pi"],
    [
      "npx --package=pi-acp@^0.0.33 -- pi-acp",
      ["npx", "--package=pi-acp@^0.0.33", "--", "pi-acp"],
      "pi",
    ],
    [
      "npx -y @agentclientprotocol/codex-acp@^1.1.5",
      ["npx", "-y", "@agentclientprotocol/codex-acp@^1.1.5"],
      "codex",
    ],
    [
      "npx -y --package=@agentclientprotocol/codex-acp@^1.1.5 -- codex-acp",
      ["npx", "-y", "--package=@agentclientprotocol/codex-acp@^1.1.5", "--", "codex-acp"],
      "codex",
    ],
    ["npx -y @agentclientprotocol/codex-acp@^2.14.1", undefined, "codex"],
    [
      "npx -y --package=@agentclientprotocol/codex-acp@^2.14.1 -- codex-acp",
      ["npx", "-y", "--package=@agentclientprotocol/codex-acp@^2.14.1", "--", "codex-acp"],
      "codex",
    ],
    ["npx -y @agentclientprotocol/claude-agent-acp@^0.95.0", undefined, "claude"],
    [
      "npx -y --package=@agentclientprotocol/claude-agent-acp@^0.95.0 -- claude-agent-acp",
      [
        "npx",
        "-y",
        "--package=@agentclientprotocol/claude-agent-acp@^0.95.0",
        "--",
        "claude-agent-acp",
      ],
      "claude",
    ],
    ["npm exec @agentclientprotocol/claude-agent-acp@^0.95.0", undefined, "claude"],
    ["npx -y @kilocode/cli acp", ["npx", "-y", "@kilocode/cli", "acp"], "kilocode"],
    ["npx -y mux@^0.28.0 acp", undefined, "mux"],
    [
      "npx -y --package=mux@^0.28.0 -- mux acp",
      ["npx", "-y", "--package=mux@^0.28.0", "--", "mux", "acp"],
      "mux",
    ],
    ["npx -y opencode-ai acp", ["npx", "-y", "opencode-ai", "acp"], "opencode"],
  ] as const) {
    const parsed = parseSessionRecord(
      serializeWithAgent(agentCommand, agentCommand, agentArgv ? [...agentArgv] : undefined),
    );

    assert.ok(parsed, agentCommand);
    assert.equal(parsed.agentCommand, AGENT_REGISTRY[name], agentCommand);
    assert.deepEqual(parsed.agentArgv, AGENT_ARGV_REGISTRY[name], agentCommand);
  }
});

test("parseSessionRecord keeps custom launchers that are not earlier built-in defaults", () => {
  for (const [agentCommand, agentArgv] of [
    [PREVIOUS_CLAUDE_COMMAND, ["/opt/claude-agent-acp/bin/claude-agent-acp", "--debug"]],
    [
      "npx -y @agentclientprotocol/claude-agent-acp@0.76.0",
      ["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.76.0"],
    ],
    ["custom-agent --acp", ["custom-agent", "--acp"]],
  ] as const) {
    const parsed = parseSessionRecord(
      serializeWithAgent(agentCommand, agentCommand, [...agentArgv]),
    );

    assert.ok(parsed, agentCommand);
    assert.equal(parsed.agentCommand, agentCommand);
    assert.deepEqual(parsed.agentArgv, agentArgv);
  }
});

test("agent-scoped lookup finds sessions saved under the previous Claude command", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "saved-before-upgrade",
        acpSessionId: "saved-before-upgrade",
        agentCommand: PREVIOUS_CLAUDE_COMMAND,
        agentArgv: ["npx", "-y", "@agentclientprotocol/claude-agent-acp@^0.81.2"],
        cwd,
      }),
    );
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "closed-before-upgrade",
        acpSessionId: "closed-before-upgrade",
        agentCommand: PREVIOUS_CLAUDE_COMMAND,
        cwd,
        name: "old",
        closed: true,
        closedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    for (const agentCommand of [AGENT_REGISTRY.claude, PREVIOUS_CLAUDE_COMMAND]) {
      const found = await session.findSession({ agentCommand, cwd });
      assert.equal(found?.acpxRecordId, "saved-before-upgrade", agentCommand);
      assert.equal(found?.agentCommand, AGENT_REGISTRY.claude);
      assert.deepEqual(found?.agentArgv, AGENT_ARGV_REGISTRY.claude);

      const walked = await session.findSessionByDirectoryWalk({ agentCommand, cwd });
      assert.equal(walked?.acpxRecordId, "saved-before-upgrade", agentCommand);

      const listed = await session.listSessionsForAgent(agentCommand);
      assert.deepEqual(
        listed.map((record) => record.acpxRecordId).toSorted(),
        ["closed-before-upgrade", "saved-before-upgrade"],
        agentCommand,
      );
    }

    const pruned = await session.pruneSessions({
      agentCommand: AGENT_REGISTRY.claude,
      dryRun: true,
    });
    assert.deepEqual(
      pruned.pruned.map((record) => record.acpxRecordId),
      ["closed-before-upgrade"],
    );
    assert.equal(await session.findSession({ agentCommand: AGENT_REGISTRY.codex, cwd }), undefined);
  });
});

test("every earlier built-in default stays in its agent's scope after migration", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const entries = Object.entries(LEGACY_AGENT_COMMANDS).flatMap(([name, commands]) =>
      commands.map((agentCommand, index) => ({ name, agentCommand, index })),
    );
    assert.ok(entries.length > 30);
    for (const { name, agentCommand, index } of entries) {
      const cwd = path.join(homeDir, name, String(index));
      await fs.mkdir(cwd, { recursive: true });
      const { command, args } = splitCommandLine(agentCommand);
      await writeSessionRecord(
        homeDir,
        makeSessionRecord({
          acpxRecordId: `${name}-${index}`,
          acpSessionId: `${name}-${index}`,
          agentCommand,
          agentArgv: [command, ...args],
          cwd,
        }),
      );
    }

    for (const { name, agentCommand, index } of entries) {
      const cwd = path.join(homeDir, name, String(index));
      for (const query of [AGENT_REGISTRY[name], agentCommand]) {
        const found = await session.findSession({ agentCommand: query, cwd });
        assert.equal(found?.acpxRecordId, `${name}-${index}`, `${agentCommand} via ${query}`);
        assert.equal(found?.agentCommand, AGENT_REGISTRY[name], agentCommand);
        assert.deepEqual(found?.agentArgv, AGENT_ARGV_REGISTRY[name], agentCommand);
      }
    }
  });
});

test("exact-command lookup still finds custom launchers saved under an earlier built-in command", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const customArgv = ["/opt/claude-agent-acp/bin/claude-agent-acp", "--debug"];
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "custom-launcher",
        acpSessionId: "custom-launcher",
        agentCommand: PREVIOUS_CLAUDE_COMMAND,
        agentArgv: customArgv,
        cwd,
      }),
    );

    const found = await session.findSession({ agentCommand: PREVIOUS_CLAUDE_COMMAND, cwd });
    assert.equal(found?.acpxRecordId, "custom-launcher");
    assert.equal(found?.agentCommand, PREVIOUS_CLAUDE_COMMAND);
    assert.deepEqual(found?.agentArgv, customArgv);
    assert.equal(
      await session.findSession({ agentCommand: AGENT_REGISTRY.claude, cwd }),
      undefined,
    );
  });
});

test("agent-scoped lookup prefers the most recently used of migrated and current records", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    for (const [id, agentCommand, lastUsedAt] of [
      ["previous-scope", PREVIOUS_CLAUDE_COMMAND, "2026-01-02T00:00:00.000Z"],
      ["current-scope", AGENT_REGISTRY.claude, "2026-01-03T00:00:00.000Z"],
    ] as const) {
      await writeSessionRecord(
        homeDir,
        makeSessionRecord({ acpxRecordId: id, acpSessionId: id, agentCommand, cwd, lastUsedAt }),
      );
    }

    const found = await session.findSession({ agentCommand: AGENT_REGISTRY.claude, cwd });
    assert.equal(found?.acpxRecordId, "current-scope");
  });
});

test("parseSessionRecord preserves persisted session env", () => {
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: "session-env-options",
      acpSessionId: "session-env-options",
      agentCommand: "agent",
      cwd: "/tmp/session-env-options",
      acpx: {
        session_options: {
          env: {
            GIT_AUTHOR_EMAIL: "agent@example.local",
          },
        },
      },
    }),
  );
  const acpx = serialized.acpx as Record<string, unknown>;
  const sessionOptions = acpx.session_options as { env: Record<string, unknown> };
  sessionOptions.env.IGNORED_NON_STRING = 123;

  const parsed = parseSessionRecord(serialized);

  assert.ok(parsed);
  assert.deepEqual(parsed.acpx?.session_options?.env, {
    GIT_AUTHOR_EMAIL: "agent@example.local",
  });
});

test("parseSessionRecord ignores malformed config options during model-control migration", () => {
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: "malformed-config-options",
      acpSessionId: "malformed-config-options",
      agentCommand: "agent",
      cwd: "/tmp/malformed-config-options",
      acpx: {
        current_model_id: "legacy-model",
        available_models: ["legacy-model"],
      },
    }),
  );
  const acpx = serialized.acpx as Record<string, unknown>;
  acpx.config_options = [null];
  delete acpx.model_control;

  const parsed = parseSessionRecord(serialized);

  assert.ok(parsed);
  assert.equal(parsed.acpx?.config_options, undefined);
  assert.equal(parsed.acpx?.model_control, "legacy_set_model");
});

test("listSessions preserves acpx desired_mode_id", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "desired-mode",
        acpSessionId: "desired-mode",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          desired_mode_id: "plan",
        },
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "desired-mode");
    assert.ok(record);
    assert.equal(record.acpx?.desired_mode_id, "plan");
  });
});

test("listSessions preserves acpx desired_config_options", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "desired-config-options",
        acpSessionId: "desired-config-options",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          desired_config_options: {
            reasoning_effort: "high",
          },
        },
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "desired-config-options");
    assert.ok(record);
    assert.deepEqual(record.acpx?.desired_config_options, {
      reasoning_effort: "high",
    });
  });
});

test("listSessions migrates persisted legacy model control", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "legacy-model-control",
        acpSessionId: "legacy-model-control",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          current_model_id: "legacy-model",
          available_models: ["legacy-model"],
          config_options: [],
        },
      }),
    );
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "config-model-control",
        acpSessionId: "config-model-control",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          current_model_id: "config-model",
          available_models: ["config-model"],
          config_options: [
            {
              id: "llm",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "config-model",
              options: [{ value: "config-model", name: "Config Model" }],
            },
          ],
        },
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "legacy-model-control");
    assert.ok(record);
    assert.equal(record.acpx?.model_control, "legacy_set_model");
    const configRecord = sessions.find((entry) => entry.acpxRecordId === "config-model-control");
    assert.ok(configRecord);
    assert.equal(configRecord.acpx?.model_control, "config_option");
  });
});

test("listSessions preserves acpx reset_on_next_ensure", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "reset-on-next-ensure",
        acpSessionId: "reset-on-next-ensure",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          reset_on_next_ensure: true,
        },
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "reset-on-next-ensure");
    assert.ok(record);
    assert.equal(record.acpx?.reset_on_next_ensure, true);
  });
});

test("listSessions preserves acpx session_options", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-options",
        acpSessionId: "session-options",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          session_options: {
            model: "sonnet",
            allowed_tools: ["Read", "Grep"],
            max_turns: 7,
          },
        },
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "session-options");
    assert.ok(record);
    assert.deepEqual(record.acpx?.session_options, {
      model: "sonnet",
      allowed_tools: ["Read", "Grep"],
      max_turns: 7,
    });
  });
});

for (const disallowedTools of [["Bash", "WebFetch"], []]) {
  test(`session records roundtrip a deny list of ${disallowedTools.length} tools`, () => {
    const record = makeSessionRecord({
      acpxRecordId: "deny-list",
      acpSessionId: "deny-list",
      agentCommand: "agent-a",
      cwd: "/tmp/deny-list",
      acpx: { session_options: { disallowed_tools: disallowedTools } },
    });
    const reloaded = parseSessionRecord(
      JSON.parse(JSON.stringify(serializeSessionRecordForDisk(record))),
    );
    assert.deepEqual(reloaded?.acpx?.session_options, { disallowed_tools: disallowedTools });
  });
}

test("session records without a deny list stay without one", () => {
  const record = makeSessionRecord({
    acpxRecordId: "no-deny-list",
    acpSessionId: "no-deny-list",
    agentCommand: "agent-a",
    cwd: "/tmp/no-deny-list",
    acpx: { session_options: { allowed_tools: ["Read"] } },
  });
  const reloaded = parseSessionRecord(
    JSON.parse(JSON.stringify(serializeSessionRecordForDisk(record))),
  );
  assert.deepEqual(reloaded?.acpx?.session_options, { allowed_tools: ["Read"] });
});

for (const malformed of ["Bash", ["Bash", 7], { Bash: true }]) {
  test(`session records stay readable and ignore malformed deny list ${JSON.stringify(malformed)}`, () => {
    const record = makeSessionRecord({
      acpxRecordId: "malformed-deny-list",
      acpSessionId: "malformed-deny-list",
      agentCommand: "agent-a",
      cwd: "/tmp/malformed-deny-list",
    });
    const parsed = parseSessionRecord({
      ...serializeSessionRecordForDisk(record),
      acpx: { session_options: { model: "sonnet", disallowed_tools: malformed } },
    });
    assert.ok(parsed);
    assert.equal(parsed.acpxRecordId, "malformed-deny-list");
    assert.deepEqual(parsed.acpx?.session_options, { model: "sonnet" });
  });
}

test("listSessions preserves acpx session_options system_prompt string and append", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-system-prompt-string",
        acpSessionId: "session-system-prompt-string",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          session_options: {
            system_prompt: "you are an obsidian assistant",
          },
        },
      }),
    );
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-system-prompt-append",
        acpSessionId: "session-system-prompt-append",
        agentCommand: "agent-a",
        cwd,
        acpx: {
          session_options: {
            system_prompt: { append: "always speak in spanish" },
          },
        },
      }),
    );

    const sessions = await session.listSessions();
    const stringRecord = sessions.find(
      (entry) => entry.acpxRecordId === "session-system-prompt-string",
    );
    const appendRecord = sessions.find(
      (entry) => entry.acpxRecordId === "session-system-prompt-append",
    );
    assert.ok(stringRecord);
    assert.ok(appendRecord);
    assert.equal(
      stringRecord.acpx?.session_options?.system_prompt,
      "you are an obsidian assistant",
    );
    assert.deepEqual(appendRecord.acpx?.session_options?.system_prompt, {
      append: "always speak in spanish",
    });
  });
});

test("listSessions ignores unsupported conversation message shapes", async () => {
  await withTempHome(async (homeDir) => {
    const sessionDir = path.join(homeDir, ".acpx", "sessions");
    await fs.mkdir(sessionDir, { recursive: true });

    const malformed = makeSessionRecord({
      acpxRecordId: "malformed-shape",
      acpSessionId: "malformed-shape",
      agentCommand: "agent",
      cwd: path.join(homeDir, "workspace"),
    });

    (malformed as unknown as Record<string, unknown>).messages = [
      {
        kind: "user",
        id: "user_1",
        content: [{ type: "text", text: "invalid" }],
      },
    ];

    await fs.writeFile(
      path.join(sessionDir, "malformed-shape.json"),
      JSON.stringify(serializeSessionRecordForDisk(malformed), null, 2) + "\n",
      "utf8",
    );

    const session = await loadSessionModule();
    const sessions = await session.listSessions();
    assert.equal(
      sessions.some((entry) => entry.acpxRecordId === "malformed-shape"),
      false,
    );
  });
});

test("listSessions preserves lifecycle and conversation metadata", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-a",
        acpSessionId: "session-a",
        agentCommand: "agent-a",
        cwd,
        pid: 12345,
        agentStartedAt: "2026-01-01T00:00:00.000Z",
        lastPromptAt: "2026-01-01T00:01:00.000Z",
        lastAgentExitCode: null,
        lastAgentExitSignal: "SIGTERM",
        lastAgentExitAt: "2026-01-01T00:02:00.000Z",
        lastAgentDisconnectReason: "process_exit",
        title: "My Thread",
        messages: [
          {
            User: {
              id: "7c7615ad-5ba0-4cd3-a5f7-6ad9346dcfd5",
              content: [
                { Text: "hello" },
                { Audio: { source: "UklGRg==", mime_type: "audio/wav" } },
              ],
            },
          },
          {
            Agent: {
              content: [{ Text: "world" }],
              tool_results: {},
            },
          },
        ],
        updated_at: "2026-01-01T00:02:00.000Z",
        cumulative_token_usage: {},
        request_token_usage: {},
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "session-a");
    assert.ok(record);
    assert.equal(record.agentStartedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(record.lastPromptAt, "2026-01-01T00:01:00.000Z");
    assert.equal(record.lastAgentExitCode, null);
    assert.equal(record.lastAgentExitSignal, "SIGTERM");
    assert.equal(record.lastAgentExitAt, "2026-01-01T00:02:00.000Z");
    assert.equal(record.lastAgentDisconnectReason, "process_exit");
    assert.equal(record.messages.length, 2);
    assert.deepEqual(record.messages[0], {
      User: {
        id: "7c7615ad-5ba0-4cd3-a5f7-6ad9346dcfd5",
        content: [{ Text: "hello" }, { Audio: { source: "UklGRg==", mime_type: "audio/wav" } }],
      },
    });
    assert.equal(record.title, "My Thread");
  });
});

test("listSessions preserves optional agentSessionId", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "workspace");

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-runtime",
        acpSessionId: "session-runtime",
        agentSessionId: "provider-runtime-123",
        agentCommand: "agent-a",
        cwd,
      }),
    );

    const sessions = await session.listSessions();
    const record = sessions.find((entry) => entry.acpxRecordId === "session-runtime");
    assert.ok(record);
    assert.equal(record.agentSessionId, "provider-runtime-123");
  });
});

test("findSession and findSessionByDirectoryWalk resolve expected records", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();

    const repoRoot = path.join(homeDir, "repo");
    const packagesDir = path.join(repoRoot, "packages");
    const nestedDir = path.join(packagesDir, "app");

    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(nestedDir, { recursive: true });

    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-root",
        acpSessionId: "session-root",
        agentCommand: "agent-a",
        cwd: repoRoot,
      }),
    );
    await writeSessionRecord(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "session-packages",
        acpSessionId: "session-packages",
        agentCommand: "agent-a",
        cwd: packagesDir,
      }),
    );

    const foundDefault = await session.findSession({
      agentCommand: "agent-a",
      cwd: packagesDir,
    });
    assert.equal(foundDefault?.acpxRecordId, "session-packages");

    const boundary = session.findGitRepositoryRoot(nestedDir);
    const walked = await session.findSessionByDirectoryWalk({
      agentCommand: "agent-a",
      cwd: nestedDir,
      boundary,
    });
    assert.equal(walked?.acpxRecordId, "session-packages");
  });
});

for (const [scenario, existingFileMode, existingDirMode] of [
  ["new records", undefined, undefined],
  ["private rewrites", 0o600, 0o700],
  ["legacy shared rewrites", 0o664, 0o775],
  ["symlinked session directories", undefined, undefined],
] as const) {
  test(
    `writeSessionRecord keeps records private for ${scenario} under a permissive umask`,
    { skip: process.platform === "win32" },
    async () => {
      await withTempHome(async (homeDir) => {
        const previousUmask = process.umask(0o002);
        try {
          const session = await loadSessionModule();
          const record = makeSessionRecord({
            acpxRecordId: "private-session",
            acpSessionId: "private-session",
            agentCommand: "agent-a",
            cwd: path.join(homeDir, "repo"),
            name: "before",
          });
          const recordPath = sessionFilePath(homeDir, record.acpxRecordId);
          const sessionDir = path.dirname(recordPath);
          const symlinkTarget = path.join(homeDir, "session-target");

          if (scenario === "symlinked session directories") {
            await fs.mkdir(path.dirname(sessionDir), { recursive: true });
            await fs.mkdir(symlinkTarget, { mode: 0o775 });
            await fs.symlink(symlinkTarget, sessionDir, "dir");
          }

          if (existingFileMode !== undefined && existingDirMode !== undefined) {
            await persistSessionRecord(record);
            await fs.chmod(recordPath, existingFileMode);
            await fs.chmod(sessionDir, existingDirMode);
          }

          record.name = "after";
          record.messages = [{ Agent: { content: [{ Text: "saved reply" }], tool_results: {} } }];
          await persistSessionRecord(record);

          assert.equal((await fs.stat(recordPath)).mode & 0o777, 0o600, "session record mode");
          assert.equal((await fs.stat(sessionDir)).mode & 0o777, 0o700, "session directory mode");
          if (scenario === "symlinked session directories") {
            assert.equal(await fs.readlink(sessionDir), symlinkTarget);
            assert.equal((await fs.stat(symlinkTarget)).mode & 0o777, 0o700, "symlink target mode");
          }
          assert.deepEqual(
            (await resolveSessionRecord(record.acpxRecordId)).messages,
            record.messages,
          );
          const indexed = await session.findSession({
            agentCommand: record.agentCommand,
            cwd: record.cwd,
            name: "after",
          });
          assert.equal(indexed?.acpxRecordId, record.acpxRecordId);
        } finally {
          process.umask(previousUmask);
        }
      });
    },
  );
}

test("session discovery reads canonical records without creating a legacy index", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();
    const cwd = path.join(homeDir, "repo");
    const record = makeSessionRecord({
      acpxRecordId: "indexed-session",
      acpSessionId: "indexed-session",
      agentCommand: "agent-a",
      cwd,
    });

    const indexPath = path.join(homeDir, ".acpx", "sessions", "index.json");
    await writeSessionRecord(homeDir, record);
    assert.equal(await fileExists(indexPath), false);

    const initialSessions = await session.listSessions();
    assert.equal(
      initialSessions.some((entry) => entry.acpxRecordId === "indexed-session"),
      true,
    );
    assert.equal(await fileExists(indexPath), false);

    await fs.writeFile(indexPath, "{");
    const sessions = await session.listSessions();
    assert.equal(
      sessions.some((entry) => entry.acpxRecordId === "indexed-session"),
      true,
    );
    assert.equal(await fs.readFile(indexPath, "utf8"), "{");
  });
});

test("closeSession soft-closes and terminates matching process", async () => {
  await withTempHome(async (homeDir) => {
    const session = await loadSessionModule();

    const argv = [process.execPath, "-e", "setInterval(() => {}, 1000);"];
    const child = spawn(argv[0], argv.slice(1), {
      stdio: "ignore",
    });
    const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      await withTimeout(once(child, "spawn"), 5_000);
      const sessionId = "live-session";
      const cwd = path.join(homeDir, "repo");
      await writeSessionRecord(
        homeDir,
        makeSessionRecord({
          acpxRecordId: sessionId,
          acpSessionId: sessionId,
          ...normalizeAgentCommandInput(argv),
          cwd,
          pid: child.pid,
        }),
      );
      const filePath = sessionFilePath(homeDir, sessionId);
      const closed = await session.closeSession(sessionId);
      assert.equal(closed.closed, true);
      assert.equal(typeof closed.closedAt, "string");
      assert.equal(closed.pid, undefined);
      assert.equal(await fileExists(filePath), true);

      const stored = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
      assert.equal(stored.closed, true);
      assert.equal(typeof stored.closed_at, "string");

      await withTimeout(childClosed, 3_000);
    } finally {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill("SIGKILL");
      }
      await withTimeout(childClosed, 5_000);
    }
  });
});

test("normalizeQueueOwnerTtlMs applies default and edge-case normalization", async () => {
  await withTempHome(async () => {
    const session = await loadSessionModule();
    assert.equal(session.normalizeQueueOwnerTtlMs(undefined), session.DEFAULT_QUEUE_OWNER_TTL_MS);
    assert.equal(session.normalizeQueueOwnerTtlMs(0), 0);
    assert.equal(session.normalizeQueueOwnerTtlMs(-1), session.DEFAULT_QUEUE_OWNER_TTL_MS);
    assert.equal(session.normalizeQueueOwnerTtlMs(Number.NaN), session.DEFAULT_QUEUE_OWNER_TTL_MS);
    assert.equal(
      session.normalizeQueueOwnerTtlMs(Number.POSITIVE_INFINITY),
      session.DEFAULT_QUEUE_OWNER_TTL_MS,
    );
    assert.equal(
      session.normalizeQueueOwnerTtlMs(Number.NEGATIVE_INFINITY),
      session.DEFAULT_QUEUE_OWNER_TTL_MS,
    );
    assert.equal(session.normalizeQueueOwnerTtlMs(1.6), 2);
    assert.equal(session.normalizeQueueOwnerTtlMs(15_000), 15_000);
  });
});

async function loadSessionModule(): Promise<SessionModule> {
  const cacheBuster = `${Date.now()}-${Math.random()}`;
  return (await import(`${SESSION_MODULE_URL.href}?session_test=${cacheBuster}`)) as SessionModule;
}

async function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  await withTempHomeFixture("acpx-test-home-", run);
}

function makeSessionRecord(
  overrides: Parameters<typeof makeSessionRecordFixture>[0],
): ReturnType<typeof makeSessionRecordFixture> {
  return makeSessionRecordFixture(overrides, { defaultName: false, defaultAcpx: false });
}
