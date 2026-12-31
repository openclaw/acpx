import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveAgentCommandParts, splitCommandLine } from "../src/acp/client-process.js";
import { AGENT_ARGV_REGISTRY } from "../src/agent-registry.js";
import {
  assertSessionEnvironmentIsolated,
  initGlobalConfigFile,
  loadResolvedConfig,
  toConfigDisplay,
} from "../src/cli/config.js";
import { loadPermissionPolicySpec } from "../src/permission-policy.js";

test("config preserves prototype property names through loading and display", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      '{"agents":{"__proto__":{"argv":["global-agent"]},"constructor":{"command":"custom-constructor"}}}',
    );
    await fs.writeFile(
      path.join(cwd, ".acpxrc.json"),
      '{"agents":{" __proto__ ":{"argv":["project-agent","literal argument"]}}}',
    );
    const config = await loadResolvedConfig(cwd);
    assert.equal(Object.hasOwn(config.agents, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(config.agents), Object.prototype);
    // This is a configured agent name, not the legacy prototype accessor.
    // eslint-disable-next-line no-proto
    assert.deepEqual(config.agents["__proto__"].argv, ["project-agent", "literal argument"]);
    const displayed = toConfigDisplay(config);
    assert.equal(Object.getPrototypeOf(displayed.agents), Object.prototype);
    assert.deepEqual(JSON.parse(JSON.stringify(displayed.agents)), {
      ["__proto__"]: { argv: ["project-agent", "literal argument"] },
      constructor: { command: "custom-constructor" },
    });
  });
});

test("loadResolvedConfig merges global and project config with project priority", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          defaultAgent: "codex",
          defaultPermissions: "deny-all",
          nonInteractivePermissions: "fail",
          authPolicy: "fail",
          ttl: 15,
          timeout: 30,
          queueMaxDepth: 9,
          format: "json",
          agents: {
            custom: { command: "global-custom" },
          },
          auth: {
            global_method: "global-token",
          },
          mcpServers: [
            {
              name: "global-http",
              type: "http",
              url: "https://global.example/mcp",
            },
          ],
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
          defaultPermissions: "approve-all",
          nonInteractivePermissions: "deny",
          authPolicy: "skip",
          ttl: 42,
          timeout: null,
          queueMaxDepth: 5,
          format: "quiet",
          agents: {
            custom: { command: "project-custom" },
            extra: {
              command: "./bin/extra",
              envAllow: [],
              envBlock: ["GH_TOKEN"],
              env: { INJECTED: "from-config" },
            },
          },
          auth: {
            global_method: "project-override",
            project_method: "project-token",
          },
          mcpServers: [
            {
              name: "project-stdio",
              type: "stdio",
              command: "./bin/project-mcp",
              args: ["--serve"],
              env: [{ name: "TOKEN", value: "secret" }],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    assert.equal(config.defaultAgent, "codex");
    assert.equal(config.defaultPermissions, "approve-all");
    assert.equal(config.nonInteractivePermissions, "deny");
    assert.equal(config.authPolicy, "skip");
    assert.equal(config.ttlMs, 42_000);
    assert.equal(config.timeoutMs, undefined);
    assert.equal(config.queueMaxDepth, 5);
    assert.equal(config.format, "quiet");
    assert.deepEqual(config.agents, {
      custom: { command: "project-custom" },
      extra: {
        command: "./bin/extra",
        envAllow: [],
        envBlock: ["GH_TOKEN"],
        env: { INJECTED: "from-config" },
      },
    });
    assert.deepEqual(config.auth, {
      global_method: "project-override",
      project_method: "project-token",
    });
    assert.deepEqual(config.mcpServers, [
      {
        name: "project-stdio",
        command: "./bin/project-mcp",
        args: ["--serve"],
        env: [{ name: "TOKEN", value: "secret" }],
        _meta: undefined,
      },
    ]);
    assert.equal(config.hasGlobalConfig, true);
    assert.equal(config.hasProjectConfig, true);
  });
});

test("non-string agent environment entries are reported by field and position", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    for (const [agent, reason] of [
      [{ envAllow: ["KEPT", 42] }, /agents\.work\.envAllow\[1\] in .*: expected a string$/u],
      [{ envBlock: [null] }, /agents\.work\.envBlock\[0\] in .*: expected a string$/u],
      [
        { env: { MODE: "ci", COUNT: 2 } },
        /agents\.work\.env in .*: entry 1 \(zero-based, in parsed object order\) is not a string$/u,
      ],
      // Integer-like names come first in parsed object order.
      [
        { env: { MODE: "ci", "2": false } },
        /agents\.work\.env in .*: entry 0 \(zero-based, in parsed object order\) is not a string$/u,
      ],
      [
        { env: { SECRET_NAME: { nested: "secret" } } },
        /agents\.work\.env in .*: entry 0 \(zero-based, in parsed object order\) is not a string$/u,
      ],
    ] as const) {
      await fs.writeFile(
        path.join(cwd, ".acpxrc.json"),
        JSON.stringify({ agents: { work: { command: "my-agent", ...agent } } }),
      );
      await assert.rejects(loadResolvedConfig(cwd), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, reason);
        // The reason after the source path never includes entry names or values.
        const detail = error.message.slice(error.message.lastIndexOf(": "));
        assert.doesNotMatch(detail, /42|null|COUNT|MODE|secret/iu);
        return true;
      });
    }
  });
});

test("agents sharing a session command need equivalent environment policies", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const load = async (agents: Record<string, unknown>) => {
      await fs.writeFile(path.join(cwd, ".acpxrc.json"), JSON.stringify({ agents }));
      // Loading never rejects; only session use of an affected agent does.
      return (await loadResolvedConfig(cwd)).agents;
    };
    // Configured and built-in names resolve by name; other names run as raw commands.
    const check =
      (agents: Awaited<ReturnType<typeof load>>, name: string, command = name) =>
      () =>
        assertSessionEnvironmentIsolated(agents, name, command);
    const isolated = { argv: ["./bin/agent"], env: { TOKEN: "work" } };

    let agents = await load({
      work: isolated,
      personal: { argv: ["./bin/agent"], env: { TOKEN: "home" } },
      other: { argv: ["./bin/other"] },
    });
    assert.throws(check(agents, "work"), /Agents "work" and "personal" .*agents\.work sets/u);
    assert.throws(check(agents, "personal"), /Agents "personal" and "work"/u);
    // Unrelated agents keep working.
    assert.doesNotThrow(check(agents, "other"));
    assert.doesNotThrow(check(agents, "codex"));

    // Both directions: the agent without its own environment is rejected too.
    agents = await load({ work: isolated, plain: { argv: ["./bin/agent"] } });
    assert.throws(check(agents, "work"), /Agents "work" and "plain"/u);
    assert.throws(check(agents, "plain"), /Agents "work" and "plain" .*agents\.work sets/u);

    // A built-in agent with the same command would share the session too.
    const claude = AGENT_ARGV_REGISTRY.claude;
    agents = await load({ "claude-work": { argv: claude, envAllow: [] } });
    assert.throws(check(agents, "claude-work"), /Agents "claude-work" and "claude"/u);
    assert.throws(check(agents, "claude"), /agents\.claude-work sets/u);

    // An upgrade can add a built-in with an existing profile's command.
    const vtcode = {
      argv: ["vtcode", "acp"],
      env: { VT_ACP_ENABLED: "1", VT_ACP_ZED_ENABLED: "1" },
    };
    agents = await load({ "work-vt": vtcode });
    assert.throws(check(agents, "work-vt"), /Agents "work-vt" and "vtcode"/u);
    agents = await load({ "work-vt": vtcode, vtcode });
    assert.doesNotThrow(check(agents, "work-vt"));
    assert.doesNotThrow(check(agents, "vtcode"));
    assert.equal(agents["work-vt"].command, agents.vtcode.command);

    // An earlier built-in default command is filed under the current one.
    agents = await load({ "gemini-work": { command: "gemini", envAllow: [] } });
    assert.throws(check(agents, "gemini-work"), /Agents "gemini-work" and "gemini"/u);

    // An alias does not replace the built-in it names.
    agents = await load({ "factory-droid": { argv: AGENT_ARGV_REGISTRY.droid, envAllow: [] } });
    assert.throws(check(agents, "factory-droid"), /Agents "factory-droid" and "droid"/u);

    // A positional raw command that a configured agent with an environment uses.
    agents = await load({ work: { command: "my-agent", envAllow: [] } });
    assert.throws(check(agents, "my-agent"), /Agents "work" and "my-agent"/u);
    assert.doesNotThrow(check(agents, "other-agent"));

    // Equivalent policies may share: allow and block lists compare as sets, an
    // empty block list equals none, and a later overlay entry wins.
    const command = { argv: ["./bin/agent"] };
    agents = await load({
      work: { ...command, envAllow: ["B", "A"], env: { TOKEN: "x" } },
      review: { ...command, envAllow: ["A", "B", "A"], envBlock: [], env: { TOKEN: "x" } },
    });
    assert.doesNotThrow(check(agents, "work"));
    assert.doesNotThrow(check(agents, "review"));
    agents = await load({ work: { ...command, envBlock: [] }, plain: command });
    assert.doesNotThrow(check(agents, "work"));
    assert.doesNotThrow(check(agents, "plain"));
    // A raw command inherits everything, which equals an empty block list.
    agents = await load({ work: { command: "my-agent", envBlock: [] } });
    assert.doesNotThrow(check(agents, "my-agent"));

    // Policies compare as configured: an empty allow list (essentials only)
    // differs from an omitted one (everything), and overlay values count.
    agents = await load({ work: { ...command, envAllow: [] }, plain: command });
    assert.throws(check(agents, "plain"), /Agents "work" and "plain" .*agents\.work sets/u);
    agents = await load({
      work: { ...command, env: { TOKEN: "a" } },
      review: { ...command, env: { TOKEN: "b" } },
    });
    assert.throws(check(agents, "work"), /Agents "work" and "review" use the same command/u);
    agents = await load({
      work: { ...command, envAllow: ["A"] },
      review: { ...command, envAllow: ["A"], envBlock: ["A"] },
    });
    assert.throws(check(agents, "review"), /Agents "review" and "work"/u);

    // A raw command that agents with different policies use stays ambiguous.
    agents = await load({
      plain: { command: "my-agent", envBlock: [] },
      work: { command: "my-agent", envAllow: [] },
    });
    assert.throws(check(agents, "my-agent"), /Agents "work" and "my-agent"/u);

    // Replacing the built-in under its own name, or using a distinct command, is fine.
    agents = await load({ claude: { argv: claude, envAllow: [] }, work: isolated });
    assert.doesNotThrow(check(agents, "claude"));
    assert.doesNotThrow(check(agents, "work"));
  });
});

test("project scalar values skip invalid shadowed global values", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    const globalPath = path.join(homeDir, ".acpx", "config.json");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.dirname(globalPath), { recursive: true });
    const project = {
      defaultAgent: "custom",
      defaultPermissions: "deny-all",
      nonInteractivePermissions: "fail",
      authPolicy: "fail",
      ttl: 2,
      queueMaxDepth: 3,
      format: "quiet",
      disableExec: false,
    };
    await fs.writeFile(
      globalPath,
      JSON.stringify(Object.fromEntries(Object.keys(project).map((key) => [key, {}]))),
    );
    await fs.writeFile(path.join(cwd, ".acpxrc.json"), JSON.stringify(project));
    const resolved = await loadResolvedConfig(cwd);
    assert.deepEqual(toConfigDisplay(resolved), {
      ...project,
      timeout: null,
      agents: {},
      authMethods: [],
    });
  });
});

test("loadResolvedConfig normalizes timer values through the CLI timer boundary", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    const configPath = path.join(homeDir, ".acpx", "config.json");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.dirname(configPath), { recursive: true });

    await fs.writeFile(configPath, `${JSON.stringify({ ttl: 0.0001, timeout: 0.0001 })}\n`);
    const config = await loadResolvedConfig(cwd);
    assert.equal(config.ttlMs, 1);
    assert.equal(config.timeoutMs, 1);
    assert.equal(toConfigDisplay(config).ttl, 0.001);
    assert.equal(toConfigDisplay(config).timeout, 0.001);

    await fs.writeFile(configPath, `${JSON.stringify({ ttl: 2_147_483.648 })}\n`);
    await assert.rejects(loadResolvedConfig(cwd), /ttl.*maximum supported timer delay/u);

    await fs.writeFile(configPath, `${JSON.stringify({ timeout: 2_147_483.648 })}\n`);
    await assert.rejects(loadResolvedConfig(cwd), /timeout.*maximum supported timer delay/u);
  });
});

test("loadResolvedConfig rejects invalid mcpServers config", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          mcpServers: [{ name: "bad-http", type: "http", url: 123 }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await assert.rejects(async () => await loadResolvedConfig(cwd), {
      message: /Invalid mcpServers\[0\] in .*\.url: expected non-empty string/,
    });
  });
});

test("loadResolvedConfig uses an explicit MCP config path without project config", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    const mcpConfigPath = path.join(homeDir, "job", "mcp.json");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.dirname(mcpConfigPath), { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          mcpServers: [{ name: "global", type: "http", url: "https://global.example/mcp" }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await fs.writeFile(
      mcpConfigPath,
      `${JSON.stringify(
        {
          mcpServers: [{ name: "job", type: "stdio", command: "./bin/job-mcp" }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd, {
      mcpConfigPath: path.relative(cwd, mcpConfigPath),
    });
    assert.deepEqual(config.mcpServers, [
      {
        name: "job",
        command: "./bin/job-mcp",
        args: [],
        env: [],
        _meta: undefined,
      },
    ]);
    assert.equal(config.mcpConfigPath, mcpConfigPath);
    assert.match(config.mcpConfigFingerprint ?? "", /^[a-f0-9]{64}$/);
    assert.equal((config.mcpConfigFingerprint ?? "").includes("job-mcp"), false);
  });
});

test("loadResolvedConfig rejects a missing explicit MCP config path", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    await assert.rejects(
      () =>
        loadResolvedConfig(cwd, {
          mcpConfigPath: "missing-mcp.json",
        }),
      /MCP config file not found: .*missing-mcp\.json/,
    );
  });
});

test("loadResolvedConfig treats config paths under a regular file as absent", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const fileCwd = path.join(homeDir, "workspace-file");
    await fs.writeFile(fileCwd, "not a directory\n");

    const config = await loadResolvedConfig(fileCwd);
    assert.equal(config.projectPath, path.join(fileCwd, ".acpxrc.json"));
    assert.equal(config.hasProjectConfig, false);

    await assert.rejects(
      () => loadResolvedConfig(homeDir, { mcpConfigPath: "workspace-file/mcp.json" }),
      /MCP config file not found: .*workspace-file[\\/]mcp\.json/,
    );
  });
});

test("config and policy paths that are directories name the path", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    const globalPath = path.join(homeDir, ".acpx", "config.json");
    const projectPath = path.join(cwd, ".acpxrc.json");
    const dirPath = path.join(cwd, "dir.json");
    for (const target of [globalPath, projectPath, dirPath]) {
      await fs.mkdir(target, { recursive: true });
    }

    await assert.rejects(() => loadResolvedConfig(homeDir), {
      code: "EISDIR",
      message: `Config file is not a file: ${globalPath}`,
    });
    await fs.rm(globalPath, { recursive: true });
    await assert.rejects(() => loadResolvedConfig(cwd), {
      code: "EISDIR",
      message: `Config file is not a file: ${projectPath}`,
    });
    await fs.rm(projectPath, { recursive: true });
    await assert.rejects(() => loadResolvedConfig(cwd, { mcpConfigPath: "dir.json" }), {
      code: "EISDIR",
      message: `MCP config file is not a file: ${dirPath}`,
    });
    await assert.rejects(() => loadPermissionPolicySpec("dir.json", cwd), {
      code: "EISDIR",
      message: `Permission policy file is not a file: ${dirPath}`,
    });
  });
});

test("loadPermissionPolicySpec names the source of invalid JSON", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const policyPath = path.join(homeDir, "policy.json");
    await fs.writeFile(policyPath, '{"autoApprove": ["read"],}');

    for (const [spec, source] of [
      ["policy.json", policyPath],
      ['{"autoApprove": ["read"],}', "--permission-policy"],
    ] as const) {
      await assert.rejects(
        () => loadPermissionPolicySpec(spec, homeDir),
        (error: unknown) =>
          error instanceof SyntaxError &&
          error.message.startsWith(`${source}: permission policy is not valid JSON: `) &&
          error.cause instanceof SyntaxError &&
          error.message.endsWith(error.cause.message),
      );
    }
  });
});

test("initGlobalConfigFile creates the config once and then reports existing file", async (t) => {
  const previousUmask = process.umask(0o002);
  t.after(() => process.umask(previousUmask));
  await withTempEnv(async ({ homeDir }) => {
    const first = await initGlobalConfigFile();
    assert.equal(first.created, true);
    assert.equal(first.path, path.join(homeDir, ".acpx", "config.json"));
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(first.path)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(path.dirname(first.path))).mode & 0o777, 0o700);
    }

    const second = await initGlobalConfigFile();
    assert.equal(second.created, false);
    assert.equal(second.path, first.path);

    const payload = JSON.parse(await fs.readFile(first.path, "utf8")) as {
      defaultAgent: string;
      defaultPermissions: string;
      nonInteractivePermissions: string;
      authPolicy: string;
      queueMaxDepth: number;
    };
    assert.equal(payload.defaultAgent, "codex");
    assert.equal(payload.defaultPermissions, "approve-all");
    assert.equal(payload.nonInteractivePermissions, "deny");
    assert.equal(payload.authPolicy, "skip");
    assert.equal(payload.queueMaxDepth, 16);
  });
});

test("initGlobalConfigFile is atomic under concurrent initialization", async () => {
  await withTempEnv(async () => {
    const results = await Promise.all([initGlobalConfigFile(), initGlobalConfigFile()]);
    assert.deepEqual(
      results
        .map((result) => result.created)
        .toSorted((left, right) => Number(left) - Number(right)),
      [false, true],
    );
  });
});

test("loadResolvedConfig defaults disableExec to false", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });

    const config = await loadResolvedConfig(cwd);
    assert.equal(config.disableExec, false);
  });
});

test("loadResolvedConfig parses disableExec from global config", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ disableExec: true }, null, 2)}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    assert.equal(config.disableExec, true);
  });
});

test("loadResolvedConfig parses disableExec from project config with priority", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ disableExec: true }, null, 2)}\n`,
      "utf8",
    );

    await fs.writeFile(
      path.join(cwd, ".acpxrc.json"),
      `${JSON.stringify({ disableExec: false }, null, 2)}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    assert.equal(config.disableExec, false);
  });
});

test("loadResolvedConfig rejects invalid disableExec value", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ disableExec: "yes" }, null, 2)}\n`,
      "utf8",
    );

    await assert.rejects(async () => {
      await loadResolvedConfig(cwd);
    }, /Invalid config disableExec.*expected boolean/);
  });
});

test("loadResolvedConfig merges agent args into the command safely", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            custom: {
              command: "node",
              args: [
                "/usr/local/bin/my agent",
                "--profile",
                "with spaces",
                'quote"me',
                "C:\\Program Files\\Agent",
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    assert.deepEqual(config.agents, {
      custom: {
        command:
          'node "/usr/local/bin/my agent" "--profile" "with spaces" "quote\\"me" "C:\\\\Program Files\\\\Agent"',
        argv: [
          "node",
          "/usr/local/bin/my agent",
          "--profile",
          "with spaces",
          'quote"me',
          "C:\\Program Files\\Agent",
        ],
      },
    });
  });
});

test("splitCommandLine preserves empty quoted arguments", () => {
  assert.deepEqual(splitCommandLine('node cli.js "" \'\' "--flag="'), {
    command: "node",
    args: ["cli.js", "", "", "--flag="],
  });
});

test("loadResolvedConfig migrates JSON-doubled legacy args to literal argv", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      '{"agents":{"custom":{"command":"C:\\\\tools\\\\bin\\\\agent.sh","args":["\\\\\\\\.\\\\pipe\\\\acpx-agent"]}}}\n',
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    assert.deepEqual(config.agents.custom?.argv, [
      "C:\\tools\\bin\\agent.sh",
      "\\\\.\\pipe\\acpx-agent",
    ]);
  });
});

test("structured argv rejects the Windows .sh ENOENT repro with explicit guidance", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({
        agents: {
          custom: {
            argv: ["C:\\tools\\bin\\agent.sh", "--pipe", "\\\\.\\pipe\\acpx-agent"],
          },
        },
      })}\n`,
      "utf8",
    );

    const config = await loadResolvedConfig(cwd);
    const custom = config.agents.custom;
    assert.ok(custom);
    assert.throws(
      () => resolveAgentCommandParts(custom.command, custom.argv, "win32"),
      /Windows cannot launch shell script executable "C:\\tools\\bin\\agent\.sh" directly.*explicit interpreter argv.*acpx does not infer interpreters/su,
    );
    assert.deepEqual(
      resolveAgentCommandParts(
        'bash "C:\\\\tools\\\\bin\\\\agent.sh"',
        ["bash", "C:\\tools\\bin\\agent.sh", "--pipe", "\\\\.\\pipe\\acpx-agent"],
        "win32",
      ),
      {
        command: "bash",
        args: ["C:\\tools\\bin\\agent.sh", "--pipe", "\\\\.\\pipe\\acpx-agent"],
      },
    );
  });
});

test("raw Windows command strings fail with argv migration guidance", () => {
  assert.throws(
    () => resolveAgentCommandParts("C:\\tools\\bin\\agent.sh --profile ci", undefined, "win32"),
    /Raw agent command strings are not supported on Windows.*argv array.*agents\.<name>\.args/su,
  );
});

test("splitCommandLine rejects empty quoted commands", () => {
  assert.throws(() => splitCommandLine('""'), {
    message: "Invalid --agent command: empty command",
  });
});

test("loadResolvedConfig rejects invalid agent args", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          agents: {
            custom: {
              command: "/usr/local/bin/my-agent",
              args: ["acp", 123],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await assert.rejects(
      () => loadResolvedConfig(cwd),
      /Invalid config agents\.custom\.args\[1\].*expected string/u,
    );
  });
});

test("loadResolvedConfig rejects ambiguous or quoted legacy command plus args", async () => {
  await withTempEnv(async ({ homeDir }) => {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    for (const command of ["node ./server.js", '"C:\\Program Files\\agent.exe"', '"node"']) {
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        `${JSON.stringify({ agents: { custom: { command, args: ["acp"] } } })}\n`,
        "utf8",
      );

      await assert.rejects(
        () => loadResolvedConfig(cwd),
        /command must be an unquoted executable with no whitespace when args is present; migrate the complete launch to argv/u,
      );
    }
  });
});

async function withTempEnv(run: (ctx: { homeDir: string }) => Promise<void>): Promise<void> {
  const originalHome = process.env.HOME;

  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-config-home-"));
  process.env.HOME = homeDir;

  try {
    await run({ homeDir });
  } finally {
    if (originalHome == null) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }

    await fs.rm(homeDir, { recursive: true, force: true });
  }
}
