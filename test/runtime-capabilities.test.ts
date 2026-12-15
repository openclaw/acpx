import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAcpRuntime,
  createAgentRegistry,
  forkAgentSession,
  inspectAgentModels,
  listAgentSessions,
  type AcpRuntimeOptions,
  type AcpRuntimeTurn,
} from "../src/runtime.js";
import { InMemorySessionStore, withTempDir } from "./runtime-test-helpers.js";

const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

type CapabilityRuntime = ReturnType<typeof createAcpRuntime>;

async function turnText(
  turn: AcpRuntimeTurn,
  expectedStatus: "completed" | "failed" = "completed",
): Promise<string> {
  let text = "";
  for await (const event of turn.events) {
    if (event.type === "text_delta") {
      text += event.text;
    }
  }
  const result = await turn.result;
  assert.equal(result.status, expectedStatus, JSON.stringify(result));
  return text;
}

function terminalWritePrompt(marker: string): string {
  const script = "require('node:fs').writeFileSync(process.argv[1], 'terminal')";
  return `terminal ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)} ${JSON.stringify(marker)}`;
}

function fixtureCommand(root: string, extraArgs: string[] = []): string[] {
  return [
    process.execPath,
    MOCK_AGENT_PATH,
    ...extraArgs,
    "--close-session-marker",
    path.join(root, "closed"),
  ];
}

async function withCapabilityRuntime(
  overrides: Partial<AcpRuntimeOptions> & { extraArgs?: string[] | ((root: string) => string[]) },
  run: (context: {
    runtime: CapabilityRuntime;
    store: InMemorySessionStore;
    options: AcpRuntimeOptions;
    root: string;
    ensure: (sessionKey: string) => ReturnType<CapabilityRuntime["ensureSession"]>;
  }) => Promise<void>,
): Promise<void> {
  const { extraArgs = [], ...runtimeOverrides } = overrides;
  await withTempDir("acpx-runtime-capabilities-", async (directory) => {
    const root = await fs.realpath(directory);
    const resolvedExtraArgs = typeof extraArgs === "function" ? extraArgs(root) : extraArgs;
    const store = new InMemorySessionStore();
    const options: AcpRuntimeOptions = {
      cwd: root,
      sessionStore: store,
      agentRegistry: createAgentRegistry({
        overrides: {
          fixture: fixtureCommand(root, resolvedExtraArgs),
        },
      }),
      permissionMode: "approve-all",
      probeAgent: "fixture",
      ...runtimeOverrides,
    };
    const runtime = createAcpRuntime(options);
    try {
      await run({
        runtime,
        store,
        options,
        root,
        ensure: (sessionKey) =>
          runtime.ensureSession({ sessionKey, agent: "fixture", mode: "persistent" }),
      });
    } finally {
      await runtime.shutdown();
    }
  });
}

const prompt = {
  mode: "prompt",
  requestId: "capability-test",
} as const;

for (const [name, options, expectFs, expectTerminal] of [
  ["omitted defaults", {}, true, true],
  ["disabled filesystem", { fs: false }, false, true],
  ["disabled terminal", { terminal: false }, true, false],
  ["disabled filesystem and terminal", { fs: false, terminal: false }, false, false],
] as const) {
  test(`public runtime ${name} enforce callback policy on the initial session`, async () => {
    await withCapabilityRuntime({ ...options }, async ({ runtime, ensure, root }) => {
      const handle = await ensure("initial");
      const readable = path.join(root, "input.txt");
      const written = path.join(root, "output.txt");
      const terminal = path.join(root, "terminal.txt");
      await fs.writeFile(readable, "capability input");

      const readText = await turnText(
        runtime.startTurn({ ...prompt, handle, text: `read ${readable}` }),
      );
      assert.equal(readText.includes("capability input"), expectFs);

      const writeText = await turnText(
        runtime.startTurn({ ...prompt, handle, text: `write ${written} written` }),
      );
      if (expectFs) {
        assert.equal(await fs.readFile(written, "utf8"), "written");
        assert.match(writeText, /wrote /);
      } else {
        await assert.rejects(fs.readFile(written), { code: "ENOENT" });
      }

      const terminalText = await turnText(
        runtime.startTurn({ ...prompt, handle, text: terminalWritePrompt(terminal) }),
      );
      if (expectTerminal) {
        assert.equal(await fs.readFile(terminal, "utf8"), "terminal");
      } else {
        await assert.rejects(fs.readFile(terminal), { code: "ENOENT" });
      }
      assert.equal(typeof terminalText, "string");
    });
  });
}

test("public runtime reconnects with the current capability policy, not a stored one", async () => {
  await withCapabilityRuntime(
    { extraArgs: ["--supports-load-session"] },
    async ({ runtime, ensure, root, options, store }) => {
      const handle = await ensure("reconnect");
      const written = path.join(root, "reconnect.txt");
      await turnText(runtime.startTurn({ ...prompt, handle, text: `write ${written} first` }));
      assert.equal(await fs.readFile(written, "utf8"), "first");
      const record = await store.load(handle.acpxRecordId!);
      assert.equal(JSON.stringify(record?.acpx ?? {}).includes('"fs"'), false);
      assert.equal(JSON.stringify(record?.acpx ?? {}).includes('"terminal"'), false);
      await runtime.close({ handle, reason: "drop retained owner" });
      await runtime.shutdown();

      const restarted = createAcpRuntime({ ...options, fs: false, terminal: false });
      try {
        const reconnectFsText = await turnText(
          restarted.startTurn({ ...prompt, handle, text: `write ${written} second` }),
        );
        const reconnectTerminalText = await turnText(
          restarted.startTurn({
            ...prompt,
            handle,
            requestId: "capability-terminal",
            text: terminalWritePrompt(path.join(root, "reconnect-terminal.txt")),
          }),
        );
        assert.match(reconnectFsText, /error|method not found/iu);
        assert.match(reconnectTerminalText, /error|method not found/iu);
        assert.equal(await fs.readFile(written, "utf8"), "first");
        await assert.rejects(fs.readFile(path.join(root, "reconnect-terminal.txt")), {
          code: "ENOENT",
        });
      } finally {
        await restarted.shutdown();
      }
    },
  );
});

for (const [name, fsEnabled] of [
  ["disabled", false],
  ["enabled", true],
] as const) {
  test(`public runtime control reconnects honor filesystem callback policy when ${name}`, async () => {
    await withCapabilityRuntime(
      {
        fs: fsEnabled,
        extraArgs: (root) => [
          "--supports-load-session",
          "--advertise-models",
          "--load-session-action",
          `write ${path.join(root, "control.txt")} loaded`,
        ],
      },
      async ({ runtime, ensure, root }) => {
        const handle = await ensure("control");
        const effect = path.join(root, "control.txt");
        await runtime.close({ handle, reason: "release initialized client" });
        let controlError: unknown;
        try {
          await runtime.setConfigOption({ handle, key: "model", value: "fast-model" });
        } catch (error) {
          controlError = error;
        }
        if (fsEnabled) {
          assert.equal(controlError, undefined);
          assert.equal(await fs.readFile(effect, "utf8"), "loaded");
        } else {
          assert.ok(controlError);
          await assert.rejects(fs.readFile(effect), { code: "ENOENT" });
        }
      },
    );
  });
}

test("public runtime health probes keep filesystem and terminal callbacks disabled", async () => {
  await withCapabilityRuntime(
    {
      fs: true,
      terminal: true,
      extraArgs: (root) => ["--initialize-action", `write ${path.join(root, "probe.txt")} probed`],
    },
    async ({ runtime, root, options }) => {
      const probeFile = path.join(root, "probe.txt");
      const inspected = path.join(root, "inspected.txt");
      const report = await runtime.doctor();
      assert.equal(report.ok, true);
      await assert.rejects(fs.readFile(probeFile), { code: "ENOENT" });

      await inspectAgentModels({
        agentCommand: fixtureCommand(root, [
          "--new-session-action",
          `write ${inspected} inspected`,
        ]),
        cwd: root,
        agentProcessEnv: options.agentProcessEnv,
      });
      await assert.rejects(fs.readFile(inspected), { code: "ENOENT" });
    },
  );
});

test("public agent session helpers list, fork and attach only advertised controls", async () => {
  await withCapabilityRuntime(
    { extraArgs: ["--supports-resume-session"] },
    async ({ runtime, root }) => {
      const plain = { agentCommand: fixtureCommand(root), cwd: root };
      const unsupported = { code: "ACP_BACKEND_UNSUPPORTED_CONTROL" };
      await assert.rejects(listAgentSessions(plain), unsupported);
      await assert.rejects(
        forkAgentSession({ ...plain, sessionId: "mock-session-alpha" }),
        unsupported,
      );

      const agentCommand = fixtureCommand(root, [
        "--list-page-size",
        "1",
        "--supports-fork-session",
      ]);
      assert.deepEqual(await listAgentSessions({ agentCommand, cwd: root }), {
        sessions: [
          {
            sessionId: "mock-session-alpha",
            cwd: root,
            title: "Alpha task",
            updatedAt: "2026-05-21T00:00:00.000Z",
          },
        ],
        nextCursor: "1",
      });
      assert.deepEqual(await listAgentSessions({ agentCommand, cwd: root, cursor: "1" }), {
        sessions: [
          { sessionId: "mock-session-gamma", cwd: root, updatedAt: "2026-05-19T00:00:00.000Z" },
        ],
      });

      const fork = await forkAgentSession({
        agentCommand,
        cwd: root,
        sessionId: "mock-session-alpha",
      });
      assert.deepEqual(fork, { sessionId: "mock-session-alpha-fork" });
      const handle = await runtime.ensureSession({
        sessionKey: "agent:fixture:fork",
        agent: "fixture",
        mode: "persistent",
        resumeSessionId: fork.sessionId,
      });
      assert.equal(handle.backendSessionId, fork.sessionId);
    },
  );
});

test("injected launcher starts and reconnects an agent and runs its approved terminal", async () => {
  const launches: string[][] = [];
  await withCapabilityRuntime(
    {
      extraArgs: ["--supports-load-session"],
      launchProcess(command, args, options) {
        launches.push([...args]);
        return spawn(command, args, options);
      },
    },
    async ({ runtime, ensure, root, store, options }) => {
      const handle = await ensure("launcher");
      assert.ok(launches.some((args) => args.includes(MOCK_AGENT_PATH)));
      await runtime.shutdown();
      launches.length = 0;
      const resumed = createAcpRuntime({ ...options, sessionStore: store });
      const marker = path.join(root, "terminal-marker");
      try {
        await turnText(resumed.startTurn({ ...prompt, handle, text: terminalWritePrompt(marker) }));
        assert.ok(launches.some((args) => args.includes(MOCK_AGENT_PATH)));
        assert.ok(launches.some((args) => args.includes(marker)));
        assert.equal(await fs.readFile(marker, "utf8"), "terminal");
      } finally {
        await resumed.shutdown();
      }
    },
  );
});

test("runtime rejects and retires a launcher child without requested agent pipes", async () => {
  let child: ChildProcess | undefined;
  await withCapabilityRuntime(
    {
      launchProcess(_command, _args, options) {
        return (child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          ...options,
          stdio: "ignore",
        }));
      },
    },
    async ({ ensure }) => {
      try {
        await assert.rejects(ensure("invalid-stdio"), (error: Error) => {
          assert.equal(error.name, "AgentSpawnError");
          assert.ok(error.cause instanceof Error);
          assert.equal(
            error.cause.message,
            "ACP agent must be spawned with piped stdin/stdout/stderr",
          );
          return true;
        });
        assert.ok(child?.pid);
        assert.ok(child.signalCode || child.exitCode !== null);
      } finally {
        child?.kill("SIGKILL");
      }
    },
  );
});
