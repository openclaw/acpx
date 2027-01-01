import assert from "node:assert/strict";
import childProcess, { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAcpJsonRpcMessage } from "../src/acp/jsonrpc.js";
import { withTimeout } from "../src/async-control.js";
import { observeProcessIncarnation, probeProcessIdentity } from "../src/process-identity.js";
import type { PromptInput } from "../src/prompt-content.js";
import { runPromptTurn } from "../src/runtime/engine/prompt-turn.js";
import {
  createSessionConversation,
  recordPromptSubmission,
  recordSessionUpdate,
} from "../src/session/conversation-model.js";
import { parseSessionRecord } from "../src/session/persistence.js";
import type { SessionRecord } from "../src/types.js";
import {
  extractAgentMessageChunkText,
  extractJsonRpcId,
  parseJsonRpcOutputLines,
} from "./jsonrpc-test-helpers.js";
import { queuePaths } from "./queue-test-helpers.js";

const CLI_PATH = fileURLToPath(
  new URL(`../src/cli${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const QUEUE_CLEANUP_PATH = fileURLToPath(
  new URL("./fixtures/retire-integration-queue-owners.js", import.meta.url),
);
const FLOW_FIXTURE_PATH = fileURLToPath(new URL("./fixtures/flow-branch.flow.js", import.meta.url));
const FLOW_SHELL_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-shell.flow.js", import.meta.url),
);
const FLOW_INTERRUPT_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-interrupt.flow.js", import.meta.url),
);
const FLOW_ACP_DISCONNECT_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-acp-disconnect.flow.js", import.meta.url),
);
const FLOW_WAIT_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-wait.flow.js", import.meta.url),
);
const FLOW_SESSION_TURN_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-session-turn.flow.js", import.meta.url),
);
const FLOW_WORKDIR_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/flow-workdir.flow.js", import.meta.url),
);
const MOCK_AGENT_COMMAND = `node ${JSON.stringify(MOCK_AGENT_PATH)}`;
const LOAD_CAPABLE_MOCK_AGENT_COMMAND = `${MOCK_AGENT_COMMAND} --supports-load-session`;
const RESUME_CAPABLE_MOCK_AGENT_COMMAND = `${MOCK_AGENT_COMMAND} --supports-resume-session`;

const unsafeCodeCharEscapes = Object.freeze({
  "<": "\\u003C",
  ">": "\\u003E",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
});

type CliRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type CliRunOptions = {
  timeoutMs?: number;
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  promptGate?: { directory: string; startupTimeoutMs: number };
};

const CLI_RETIREMENT_TIMEOUT_MS = 5_000;
// Only withTempHome consumes a marker; individual children must never clear it.
const retainedCliHomes = new Set<string>();

type TestOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function observeTestOutcome<T>(run: () => Promise<T>): Promise<TestOutcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function unwrapTestOutcomes<T>(body: TestOutcome<T>, cleanup: TestOutcome<void>): T {
  if (!body.ok && !cleanup.ok) {
    throw new AggregateError([body.error, cleanup.error], "Test body and cleanup failed", {
      cause: body.error,
    });
  }
  if (!body.ok) {
    throw body.error;
  }
  if (!cleanup.ok) {
    throw cleanup.error;
  }
  return body.value;
}

for (const stage of ["initialize", "session/new", "session/prompt"] as const) {
  test(
    "integration: interrupted exec exits 130 during " + stage,
    { skip: process.platform === "win32", timeout: 20_000 },
    async () => {
      await withTempHome(async (homeDir) => {
        const requestLog = path.join(homeDir, "requests.jsonl");
        const setupOption =
          stage === "initialize" ? " --initialize-action" : " --new-session-action";
        const command =
          stage === "session/prompt"
            ? MOCK_AGENT_COMMAND
            : MOCK_AGENT_COMMAND + setupOption + ' "sleep 60000"';
        const child = spawn(
          process.execPath,
          [
            CLI_PATH,
            "--cwd",
            homeDir,
            "--agent",
            command,
            "--format",
            "json",
            "exec",
            "stream-sleep 60000 interrupt-ready",
          ],
          {
            env: { ...process.env, HOME: homeDir, ACPX_TEST_REQUEST_LOG: requestLog },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            child.once("close", (code, signal) => resolve({ code, signal }));
          },
        );
        const readRequests = async () =>
          (await fs.readFile(requestLog, "utf8"))
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { pid: number; method?: string });
        let peerPid: number | undefined;
        try {
          peerPid = await waitFor(async () => {
            if (child.exitCode !== null || child.signalCode !== null) {
              throw new Error("exec exited before signal: " + stderr);
            }
            const request = (await readRequests()).find((entry) => entry.method === stage);
            const ready = stage !== "session/prompt" || stdout.includes("interrupt-ready");
            return request && ready ? request.pid : null;
          }, 10_000);
          assert.equal(child.kill("SIGINT"), true);
          await waitFor(
            async () => (child.exitCode !== null || child.signalCode !== null ? true : null),
            5_000,
          );
          const result = await exited;
          assert.equal(result.code, 130, stderr);
          assert.equal(result.signal, null);
          const requests = await readRequests();
          assert.equal(
            requests.filter((entry) => entry.method === "session/cancel").length,
            stage === "session/prompt" ? 1 : 0,
          );
          if (stage !== "session/prompt") {
            assert.equal(
              requests.some((entry) => entry.method === "session/prompt"),
              false,
            );
          }
          assert.doesNotMatch(stdout, /stream-sleep done/);
          assert.equal(await waitForPidExit(peerPid, 5_000), true, "owned peer must exit");
        } finally {
          await stopChildProcess(child, 5_000, "interrupted exec");
          if (peerPid !== undefined && isPidAlive(peerPid)) {
            process.kill(peerPid, "SIGKILL");
            assert.equal(await waitForPidExit(peerPid, 5_000), true);
          }
        }
      });
    },
  );
}

test("integration: exec echo baseline", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli([...baseExecArgs(cwd), "echo hello"], homeDir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const format of ["text", "quiet", "json"] as const) {
  test(`integration: ${format} output survives malformed agent updates`, async () => {
    await withTempHome(async (homeDir) => {
      const peerPath = path.join(homeDir, "malformed-agent.mjs");
      await fs.writeFile(
        peerPath,
        `
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...value})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    send({id:request.id,result:{protocolVersion:1,agentCapabilities:{}}});
  } else if (request.method === 'session/new') {
    send({id:request.id,result:{sessionId:'malformed-proof'}});
  } else if (request.method === 'session/prompt') {
    for (const update of [
      {sessionUpdate:'agent_message_chunk'},
      {sessionUpdate:'agent_thought_chunk',content:null},
      {sessionUpdate:'agent_message_chunk',content:{type:'text',text:1}},
      {sessionUpdate:'plan'},
      {sessionUpdate:'plan',entries:[null]},
      {sessionUpdate:'agent_message_chunk',content:{type:'text',text:'survived malformed updates'}},
    ]) send({method:'session/update',params:{sessionId:'malformed-proof',update}});
    send({id:request.id,result:{stopReason:'end_turn'}});
  }
}).on('close', () => process.exit(0));
`,
      );
      const result = await runCli(
        [
          "--cwd",
          homeDir,
          "--agent",
          `${JSON.stringify(process.execPath)} ${JSON.stringify(peerPath)}`,
          "--format",
          format,
          "exec",
          "proof",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /survived malformed updates/);
      if (format === "json") {
        const updates = parseJsonRpcOutputLines(result.stdout).filter(
          (message) => "method" in message && message.method === "session/update",
        );
        assert.equal(updates.length, 6);
        assert.match(result.stdout, /"stopReason":"end_turn"/);
      } else {
        assert.doesNotMatch(result.stdout, /\[client\] session\/update/);
        if (format === "quiet") {
          assert.equal(result.stdout, "survived malformed updates\n");
        } else {
          assert.match(result.stdout, /\[done\] end_turn/);
        }
      }
    });
  });
}

for (const completion of ["complete", "timeout", "cancel"] as const) {
  test(`integration: session turn ownership preserves a live flow during CLI ${completion}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd);
      const base = [...baseLoadCapableAgentArgs(cwd), "--format", "json", "--ttl", "1"];
      const releaseFile = path.join(homeDir, "release-flow-turn");
      const flow = runCli([...base, "flow", "run", FLOW_SESSION_TURN_FIXTURE_PATH], homeDir, {
        env: { ACPX_TEST_SESSION_TURN_RELEASE: releaseFile },
        timeoutMs: 30_000,
      });
      let queued: Promise<CliRunResult> | undefined;
      let name: string | undefined;
      try {
        const entry = await waitFor(async () => {
          const sessionDir = path.join(homeDir, ".acpx", "sessions");
          for (const file of await fs.readdir(sessionDir)) {
            if (!file.endsWith(".json") || file === "index.json") {
              continue;
            }
            const record = parseSessionRecord(
              JSON.parse(await fs.readFile(path.join(sessionDir, file), "utf8")),
            );
            if (record?.name?.startsWith("fixture-session-turn")) {
              return { name: record.name, file, acpxRecordId: record.acpxRecordId };
            }
          }
          return null;
        }, 5_000);
        name = entry.name;
        const recordPath = path.join(homeDir, ".acpx", "sessions", entry.file);
        await waitFor(async () => {
          const record = JSON.parse(await fs.readFile(recordPath, "utf8")) as SessionRecord;
          return record.messages.some(
            (message) =>
              typeof message === "object" &&
              "Agent" in message &&
              JSON.stringify(message.Agent.content).includes("flow-held"),
          )
            ? true
            : null;
        }, 5_000);
        const timeoutArgs = completion === "timeout" ? ["--timeout", "0.2"] : [];
        queued = runCli(
          [...base, ...timeoutArgs, "prompt", "-s", name, `echo cli-${completion}`],
          homeDir,
        );
        if (completion === "complete") {
          await waitFor(
            async () =>
              await fs.stat(queuePaths(homeDir, entry.acpxRecordId).lockPath).then(
                () => true,
                () => null,
              ),
            5_000,
          );
          await fs.writeFile(releaseFile, "release");
        }
        if (completion === "cancel") {
          await waitFor(async () => {
            const cancelled = await runCli([...base, "cancel", "-s", entry.name], homeDir);
            if (cancelled.code !== 0) {
              return null;
            }
            return (JSON.parse(cancelled.stdout) as { cancelled: boolean }).cancelled ? true : null;
          }, 5_000);
        }
        const queuedResult = await queued;
        await fs.writeFile(releaseFile, "release");
        const flowResult = await flow;
        assert.equal(flowResult.code, 0, flowResult.stderr);
        const record = await fs.readFile(recordPath, "utf8");
        assert.match(record, /stream-wait-file done: flow-held/);
        if (completion === "complete") {
          assert.equal(queuedResult.code, 0, queuedResult.stderr);
          assert.match(record, /cli-complete/);
          const saved = JSON.parse(record) as { last_seq: number };
          const events = await fs.readFile(recordPath.replace(/\.json$/, ".stream.ndjson"), "utf8");
          assert.equal(
            saved.last_seq,
            events
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as unknown)
              .filter(isAcpJsonRpcMessage).length,
          );
        } else {
          assert.doesNotMatch(record, new RegExp(`cli-${completion}`));
          if (completion === "timeout") {
            assert.notEqual(queuedResult.code, 0);
          } else {
            assert.equal(queuedResult.code, 0, queuedResult.stderr);
            assert.equal(queuedResult.stdout, "", "canceled waiters must not send ACP requests");
          }
        }
      } finally {
        await fs.writeFile(releaseFile, "release");
        await Promise.allSettled([flow, queued]);
        if (name) {
          await runCli([...base, "sessions", "close", name], homeDir);
        }
      }
    });
  });
}

for (const launcher of [
  { name: "cursor-agent", prefix: ["acp"], invalid: [[], ["ACP"]] },
  {
    name: "droid",
    prefix: ["exec", "--output-format", "acp"],
    invalid: [[], ["exec", "acp"], ["--output-format", "exec", "acp"]],
  },
  { name: "uvx", prefix: ["fast-agent-mcp", "acp"], invalid: [[], ["acp", "fast-agent-mcp"]] },
  { name: "iflow", prefix: ["--experimental-acp"], invalid: [[], ["--acp"]] },
  {
    name: "devin",
    prefix: ["--model", "swe-1-6", "acp"],
    invalid: [[], ["--model"], ["--acp", "--model"]],
  },
  {
    name: "qodercli",
    prefix: [
      "--acp",
      "--max-turns",
      "4",
      "--allowed-tools",
      "Read,Grep",
      "--disallowed-tools",
      "Bash",
    ],
    invalid: [[], ["--max-turns", "4"], ["--acp", "--max-turns"], ["--acp", "--allowed-tools="]],
  },
] as const) {
  test(`integration: ${launcher.name} launcher validates and preserves argv`, async () => {
    await withTempHome(async (homeDir) => {
      const binDir = path.join(homeDir, "launcher bin");
      await fs.mkdir(binDir);
      const argLogPath = path.join(homeDir, "launcher args.jsonl");
      await writeFakeHarnessAgent(binDir, launcher.name, argLogPath);
      const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
      const received: string[][] = [];
      const invoke = async (args: readonly string[]) => {
        received.push([...args]);
        const invocation = await configuredHarnessInvocation(homeDir, [launcher.name, ...args]);
        return await runCli(
          [
            "--verbose",
            "--cwd",
            homeDir,
            "--format",
            "quiet",
            ...invocation,
            "exec",
            "echo launcher-ready",
          ],
          homeDir,
          { env },
        );
      };

      const prefixes: readonly string[][] = [
        [...launcher.prefix],
        ...(launcher.name === "devin" ? [["--model", "swe-1-6", "--experimental-acp"]] : []),
        ...(launcher.name === "qodercli"
          ? [["--acp", "--max-turns=4", "--allowed-tools=Read,Grep", "--disallowed-tools=Bash"]]
          : []),
      ];
      for (const [index, prefix] of prefixes.entries()) {
        const pidPath = path.join(homeDir, `mock pid with spaces! ${index}.txt`);
        const result = await invoke([...prefix, "--pid-file", pidPath, "--supports-load-session"]);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.signal, null);
        assert.equal(result.stdout.trim(), "launcher-ready");
        assert.match(await fs.readFile(pidPath, "utf8"), /^\d+\n$/u);
      }

      for (const invalid of launcher.invalid) {
        const rejected = await invoke(invalid);
        assert.equal(rejected.code, 1, JSON.stringify(invalid));
        assert.equal(rejected.signal, null);
        assert.equal(rejected.stdout, "");
        assert.match(rejected.stderr, /(?:Invalid|Missing) .* (?:launcher|ACP)/u);
      }

      const unknown = await invoke([...launcher.prefix, "--unknown-launcher-option"]);
      assert.equal(unknown.code, 1);
      assert.equal(unknown.signal, null);
      assert.equal(unknown.stdout, "");
      assert.match(unknown.stderr, /Unknown mock-agent option: --unknown-launcher-option/u);
      const logged: unknown[] = (await fs.readFile(argLogPath, "utf8"))
        .trimEnd()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as unknown);
      assert.deepEqual(logged, received, "launcher must preserve each original argument token");
    });
  });
}

test("integration: built-in cursor agent resolves to cursor-agent acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-cursor-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "cursor-agent");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "cursor", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run --no-fs disables advertised filesystem capabilities", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseLoadCapableAgentArgs(cwd),
          "--format",
          "json",
          "--no-fs",
          "flow",
          "run",
          FLOW_FIXTURE_PATH,
          "--input-json",
          JSON.stringify({ next: "yes_path" }),
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as { runDir?: string };
      assert.equal(typeof payload.runDir, "string", result.stdout);

      const manifest = JSON.parse(
        await fs.readFile(path.join(payload.runDir ?? "", "manifest.json"), "utf8"),
      ) as { sessions?: Array<{ eventsPath?: string }> };
      const eventsPath = manifest.sessions?.[0]?.eventsPath;
      assert.equal(typeof eventsPath, "string");

      const events = (await fs.readFile(path.join(payload.runDir ?? "", eventsPath ?? ""), "utf8"))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              message?: {
                method?: string;
                params?: {
                  clientCapabilities?: {
                    fs?: { readTextFile?: unknown; writeTextFile?: unknown };
                  };
                };
              };
            },
        );
      const initializeRequest = events.find((event) => event.message?.method === "initialize");

      assert(initializeRequest, JSON.stringify(events, null, 2));
      assert.deepEqual(initializeRequest.message?.params?.clientCapabilities?.fs, {
        readTextFile: false,
        writeTextFile: false,
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run executes multiple ACP steps in one session and branches", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseLoadCapableAgentArgs(cwd),
          "--format",
          "json",
          "--ttl",
          "1",
          "flow",
          "run",
          FLOW_FIXTURE_PATH,
          "--input-json",
          JSON.stringify({ next: "yes_path" }),
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: Record<string, unknown>;
        sessionBindings?: Record<string, { acpxRecordId: string }>;
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      assert.deepEqual(payload.outputs?.yes_path, { ok: true });
      assert.equal(payload.outputs?.no_path, undefined);
      assert.equal(
        Object.keys(payload.sessionBindings ?? {}).length,
        1,
        JSON.stringify(payload, null, 2),
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run supports dynamic ACP working directories", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseLoadCapableAgentArgs(cwd),
          "--format",
          "json",
          "--ttl",
          "1",
          "flow",
          "run",
          FLOW_WORKDIR_FIXTURE_PATH,
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: {
          prepare?: { workdir: string };
          finalize?: { cwd: string };
        };
        sessionBindings?: Record<string, { cwd: string }>;
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      const workdir = payload.outputs?.prepare?.workdir;
      const finalCwd = payload.outputs?.finalize?.cwd;
      assert.equal(typeof workdir, "string");
      assert.equal(typeof finalCwd, "string");
      assert.equal(await fs.realpath(String(finalCwd)), await fs.realpath(String(workdir)));
      const bindings = Object.values(payload.sessionBindings ?? {});
      assert.equal(bindings.length, 1);
      assert.equal(await fs.realpath(bindings[0]?.cwd ?? ""), await fs.realpath(String(workdir)));
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run executes function and shell actions from --input-file", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const inputPath = path.join(cwd, "input.json");

    try {
      await fs.writeFile(inputPath, JSON.stringify({ text: "smoke" }), "utf8");

      const result = await runCli(
        [
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "flow",
          "run",
          FLOW_SHELL_FIXTURE_PATH,
          "--input-file",
          inputPath,
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: {
          prepare?: { text: string };
          finalize?: { value: string; cwd: string };
        };
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      assert.equal(payload.outputs?.prepare?.text, "SMOKE");
      assert.equal(payload.outputs?.finalize?.value, "SMOKE");
      assert.equal(await fs.realpath(payload.outputs?.finalize?.cwd ?? ""), await fs.realpath(cwd));
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run finalizes interrupted bundles on SIGHUP", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(homeDir, "cwd-"));

    const child = spawn(
      process.execPath,
      [
        CLI_PATH,
        ...baseAgentArgs(cwd),
        "--format",
        "json",
        "flow",
        "run",
        FLOW_INTERRUPT_FIXTURE_PATH,
      ],
      {
        env: {
          ...process.env,
          HOME: homeDir,
        },
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await withObservedChild(child, homeDir, async (waitForClose) => {
      const outputRoot = path.join(homeDir, ".acpx", "flows", "runs");
      const runDir = await waitForFlowRunDir(outputRoot, "fixture-interrupt");
      await waitFor(async () => {
        const state = await readFlowRunJson(runDir);
        if (state.currentNode === "slow" && state.status === "running") {
          return state;
        }
        return null;
      }, 5_000);

      child.kill("SIGHUP");
      const result = await waitForClose();
      assert.equal(result.code, 130, result.stderr);

      const finalState = await waitFor(async () => {
        const state = await readFlowRunJson(runDir);
        if (state.status === "failed" && state.error === "Interrupted") {
          return state;
        }
        return null;
      }, 5_000);

      assert.equal(finalState.currentNode, "slow");
      assert.equal(finalState.currentAttemptId, "slow#1");
      const statusDetail =
        typeof finalState.statusDetail === "string" ? finalState.statusDetail : "";
      assert.match(statusDetail, /Failed in slow: Interrupted/);

      const traceEvents = (await fs.readFile(path.join(runDir, "trace.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type?: string; payload?: { error?: string } });
      const finalEvent = traceEvents.at(-1);
      assert.equal(finalEvent?.type, "run_failed");
      assert.equal(finalEvent?.payload?.error, "Interrupted");
    });
  });
});

test("integration: flow run fails ACP nodes promptly when the agent disconnects mid-prompt", async () => {
  await withTempHome(async (homeDir) => {
    // One deletion owner covers the CLI's cwd and every gate/run file.
    const cwd = await fs.mkdtemp(path.join(homeDir, "cwd-"));
    const directory = await fs.mkdtemp(path.join(homeDir, "disconnect-gate-"));
    const result = await runCli(
      [
        ...baseLoadCapableAgentArgs(cwd),
        "--format",
        "json",
        "flow",
        "run",
        FLOW_ACP_DISCONNECT_FIXTURE_PATH,
      ],
      homeDir,
      {
        cwd,
        timeoutMs: 5_000,
        promptGate: { directory, startupTimeoutMs: 15_000 },
      },
    );

    assert.equal(result.signal, null, result.stderr);
    assert.notEqual(result.code, null, result.stderr);
    assert.notEqual(result.code, 0, result.stdout);
    // runCli validates the intended-exit witness inside its owned gated body before returning.
    // The safety guard's exit 92 cannot satisfy this test through a generic disconnect alone.
    const outputRoot = path.join(homeDir, ".acpx", "flows", "runs");
    // After native CLI close, failure publication must already be complete.
    const runName = (await fs.readdir(outputRoot)).find((entry) =>
      entry.includes("fixture-acp-disconnect"),
    );
    assert.ok(runName, "the closed CLI must already have published its run directory");
    const finalState = await readFlowRunJson(path.join(outputRoot, runName));
    assert.equal(finalState.status, "failed");
    assert.equal(
      (finalState.results as Record<string, { outcome?: string }>).slow?.outcome,
      "failed",
    );
    assert.match(
      (finalState.results as Record<string, { error?: string }>).slow?.error ?? result.stderr,
      /agent disconnected/i,
    );
  });
});

test("integration: flow run fails fast when a flow requires an explicit approve-all grant", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-permission-cwd-"));
    const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-permission-"));
    const flowPath = path.join(flowDir, "requires-approve-all.flow.ts");

    try {
      await fs.writeFile(
        flowPath,
        [
          'import { compute, defineFlow } from "acpx/flows";',
          "",
          "export default defineFlow({",
          '  name: "requires-explicit-approve-all",',
          "  permissions: {",
          '    requiredMode: "approve-all",',
          "    requireExplicitGrant: true,",
          '    reason: "This flow writes to the repo and needs full ACP permissions.",',
          "  },",
          '  startAt: "done",',
          "  nodes: {",
          "    done: compute({",
          "      run: () => ({ ok: true }),",
          "    }),",
          "  },",
          "  edges: [],",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );

      const result = await runCli(
        ["--agent", MOCK_AGENT_COMMAND, "--cwd", cwd, "flow", "run", flowPath],
        homeDir,
      );

      assert.equal(result.code, 2);
      assert.match(result.stderr, /requires an explicit approve-all grant/i);
      assert.match(result.stderr, /Rerun with --approve-all/i);
    } finally {
      await fs.rm(flowDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run requires defineFlow before permission gating", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-permission-cwd-"));
    const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-permission-"));
    const flowPath = path.join(flowDir, "plain-export.flow.ts");

    try {
      await fs.writeFile(
        flowPath,
        [
          "export default {",
          '  name: "plain-export",',
          "  permissions: {",
          '    requiredMode: "approve-all",',
          "    requireExplicitGrant: true,",
          '    reason: "This flow writes to the repo and needs full ACP permissions.",',
          "  },",
          '  startAt: "done",',
          "  nodes: {",
          '    done: { nodeType: "compute", run: () => ({ ok: true }) },',
          "  },",
          "  edges: [],",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );

      const result = await runCli(["--cwd", cwd, "flow", "run", flowPath], homeDir);

      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /Flow module must export default defineFlow\(\{\.\.\.\}\) from "acpx\/flows"/,
      );
      assert.doesNotMatch(result.stderr, /requires an explicit approve-all grant/i);
      assert.doesNotMatch(result.stderr, /Rerun with --approve-all/i);
    } finally {
      await fs.rm(flowDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run preserves approve-all through persistent ACP writes", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-write-cwd-"));
    const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-write-"));
    const flowPath = path.join(flowDir, "write-through-session.flow.ts");
    const writePath = path.join(cwd, "flow-write.txt");

    try {
      await fs.writeFile(
        flowPath,
        [
          'import { acp, defineFlow } from "acpx/flows";',
          "",
          "export default defineFlow({",
          '  name: "write-through-session",',
          "  permissions: {",
          '    requiredMode: "approve-all",',
          "    requireExplicitGrant: true,",
          '    reason: "This flow writes files through ACP.",',
          "  },",
          '  startAt: "write_file",',
          "  nodes: {",
          "    write_file: acp({",
          `      prompt: () => ${jsStringLiteral(`write ${writePath} hello`)},`,
          "      parse: (text) => ({ reply: text }),",
          "    }),",
          "    env_check: acp({",
          "      session: { isolated: true },",
          '      prompt: () => "env KEPT DROPPED INJECTED",',
          "      parse: (text) => JSON.parse(text),",
          "    }),",
          "  },",
          '  edges: [{ from: "write_file", to: "env_check" }],',
          "});",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        JSON.stringify({
          defaultAgent: "isolated",
          agents: {
            isolated: {
              command: LOAD_CAPABLE_MOCK_AGENT_COMMAND,
              envAllow: ["KEPT"],
              env: { INJECTED: "injected", UNPRINTED: "flow-secret-value" },
            },
          },
        }),
      );

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "json", "--ttl", "1", "flow", "run", flowPath],
        homeDir,
        { env: { KEPT: "kept", DROPPED: "dropped" } },
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: {
          write_file?: {
            reply?: string;
          };
          env_check?: unknown;
        };
      };
      assert.deepEqual(payload.outputs?.env_check, { KEPT: "kept", INJECTED: "injected" });
      const stored = await fs.readdir(path.join(homeDir, ".acpx"), { recursive: true });
      for (const entry of stored.filter((name) => name !== "config.json")) {
        const file = path.join(homeDir, ".acpx", entry);
        if ((await fs.stat(file)).isFile()) {
          assert.doesNotMatch(await fs.readFile(file, "utf8"), /flow-secret-value/, entry);
        }
      }

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      assert.match(payload.outputs?.write_file?.reply ?? "", /wrote /i);
      assert.equal(await fs.readFile(writePath, "utf8"), "hello");
    } finally {
      await fs.rm(flowDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run applies permission policy to ACP permission requests", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-policy-cwd-"));
    const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-policy-"));
    const flowPath = path.join(flowDir, "permission-policy.flow.ts");

    try {
      await fs.writeFile(
        flowPath,
        [
          'import { acp, defineFlow } from "acpx/flows";',
          "",
          "export default defineFlow({",
          '  name: "permission-policy-flow",',
          "  permissions: {",
          '    requiredMode: "approve-all",',
          "    requireExplicitGrant: true,",
          '    reason: "This flow intentionally requests a write-like ACP permission.",',
          "  },",
          '  startAt: "permission",',
          "  nodes: {",
          "    permission: acp({",
          '      prompt: () => "permission execute Bash",',
          "      parse: (text) => ({ reply: text }),",
          "    }),",
          "  },",
          "  edges: [],",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );

      const result = await runCli(
        [
          "--agent",
          LOAD_CAPABLE_MOCK_AGENT_COMMAND,
          "--approve-all",
          "--policy",
          '{"autoDeny":["execute"]}',
          "--cwd",
          cwd,
          "--format",
          "json",
          "flow",
          "run",
          flowPath,
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: {
          permission?: {
            reply?: string;
          };
        };
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      assert.equal(payload.outputs?.permission?.reply, "permission selected:reject");
    } finally {
      await fs.rm(flowDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

function jsStringLiteral(value: string): string {
  return escapeUnsafeCodeChars(JSON.stringify(value));
}

function escapeUnsafeCodeChars(value: string): string {
  return value.replace(
    /[<>\u2028\u2029]/g,
    (char) => unsafeCodeCharEscapes[char as keyof typeof unsafeCodeCharEscapes],
  );
}

test('integration: flow run resolves "acpx/flows" imports for external flow files', async () => {
  for (const extension of ["ts", "cts", "mts", "mjs"]) {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-import-"));
      const flowPath = path.join(flowDir, `external.flow.${extension}`);

      try {
        await fs.writeFile(
          flowPath,
          [
            'import { compute, defineFlow } from "acpx/flows";',
            "",
            "export default defineFlow({",
            '  name: "external-flow-import",',
            '  startAt: "done",',
            "  nodes: {",
            "    done: compute({",
            '      run: () => ({ ok: true, source: "external" }),',
            "    }),",
            "  },",
            "  edges: [],",
            "});",
            "",
          ].join("\n"),
          "utf8",
        );

        const result = await runCli(
          ["--approve-all", "--cwd", cwd, "--format", "json", "flow", "run", flowPath],
          homeDir,
        );

        assert.equal(result.code, 0, `${extension}: ${result.stderr}`);
        assert.deepEqual(await fs.readdir(flowDir), [path.basename(flowPath)]);
        const payload = JSON.parse(result.stdout.trim()) as {
          action?: string;
          status?: string;
          outputs?: {
            done?: {
              ok?: boolean;
              source?: string;
            };
          };
        };

        assert.equal(payload.action, "flow_run_result");
        assert.equal(payload.status, "completed");
        assert.deepEqual(payload.outputs?.done, {
          ok: true,
          source: "external",
        });
      } finally {
        await fs.rm(flowDir, { recursive: true, force: true });
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  }
});

test("integration: flow run supports staged defineFlow assembly in external modules", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-staged-"));
    const flowPath = path.join(flowDir, "staged.flow.ts");

    try {
      await fs.writeFile(
        flowPath,
        [
          'import { compute, defineFlow } from "acpx/flows";',
          "",
          "const nodes = {};",
          "const flow = defineFlow({",
          '  name: "staged-flow-import",',
          '  startAt: "done",',
          "  nodes,",
          "  edges: [],",
          "});",
          "",
          "nodes.done = compute({",
          '  run: () => ({ ok: true, source: "staged" }),',
          "});",
          "",
          "export default flow;",
          "",
        ].join("\n"),
        "utf8",
      );

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "json", "flow", "run", flowPath],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        outputs?: {
          done?: {
            ok?: boolean;
            source?: string;
          };
        };
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "completed");
      assert.deepEqual(payload.outputs?.done, {
        ok: true,
        source: "staged",
      });
    } finally {
      await fs.rm(flowDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: flow run reports waiting checkpoints in json mode", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "flow",
          "run",
          FLOW_WAIT_FIXTURE_PATH,
          "--input-json",
          JSON.stringify({ ticket: "pr-174" }),
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      const payload = JSON.parse(result.stdout.trim()) as {
        action?: string;
        status?: string;
        waitingOn?: string;
        outputs?: {
          prepare?: { ticket: string };
          wait_for_human?: { checkpoint: string; summary: string };
          unreachable?: unknown;
        };
      };

      assert.equal(payload.action, "flow_run_result");
      assert.equal(payload.status, "waiting");
      assert.equal(payload.waitingOn, "wait_for_human");
      assert.equal(payload.outputs?.prepare?.ticket, "pr-174");
      assert.equal(payload.outputs?.wait_for_human?.checkpoint, "wait_for_human");
      assert.equal(payload.outputs?.wait_for_human?.summary, "review pr-174");
      assert.equal(payload.outputs?.unreachable, undefined);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in deepseek-harness resolves to dsh --profile acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-dsh-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "dsh");

      const result = await runCli(
        [
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "quiet",
          "deepseek-harness",
          "exec",
          "echo hello",
        ],
        homeDir,
        { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}` } },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), "hello");
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in vibe agent launches its native ACP server", async () => {
  await withTempHome(async (homeDir) => {
    const binDir = path.join(homeDir, "vibe bin");
    await fs.mkdir(binDir);
    await writeFakeHarnessAgent(binDir, "vibe-acp");
    const result = await runCli(
      ["--approve-all", "--cwd", homeDir, "--format", "quiet", "vibe", "exec", "echo hello"],
      homeDir,
      { env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` } },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "hello");
  });
});

test("integration: built-in goose agent launches its native ACP server", async () => {
  await withTempHome(async (homeDir) => {
    const binDir = path.join(homeDir, "goose bin");
    await fs.mkdir(binDir);
    await writeFakeHarnessAgent(binDir, "goose");
    const result = await runCli(
      ["--approve-all", "--cwd", homeDir, "--format", "quiet", "goose", "exec", "echo hello"],
      homeDir,
      { env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` } },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "hello");
  });
});

for (const installed of [true, false]) {
  const launch = installed ? "the installed CLI" : "npx without an installed CLI";
  test(`integration: built-in opencode launches ${launch}`, async () => {
    await withTempHome(async (homeDir) => {
      const binDir = path.join(homeDir, "opencode bin");
      await fs.mkdir(binDir);
      const opencodeLog = path.join(homeDir, "opencode args.jsonl");
      const npxLog = path.join(homeDir, "npx args.jsonl");
      if (installed) {
        await writeFakeHarnessAgent(binDir, "opencode", opencodeLog);
      }
      await writeFakeHarnessAgent(binDir, "npx", npxLog);
      const result = await runCli(
        ["--approve-all", "--cwd", homeDir, "--format", "quiet", "opencode", "exec", "echo hello"],
        homeDir,
        // Only the fixture launchers (they start node by absolute path), so a host-installed
        // opencode cannot be found.
        { env: { PATH: binDir } },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), "hello");
      const [usedLog, unusedLog, args] = installed
        ? [opencodeLog, npxLog, ["acp"]]
        : [npxLog, opencodeLog, ["-y", "--package=opencode-ai", "--", "opencode", "acp"]];
      assert.deepEqual(
        (await fs.readFile(usedLog, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
        [args],
      );
      await assert.rejects(fs.access(unusedLog));
    });
  });
}

const EXPLICIT_OPENCODE_NPX_ARGV = [
  "npx",
  "-y",
  "--package=opencode-ai@latest",
  "--",
  "opencode",
  "acp",
];

for (const via of ["config argv", "--agent"] as const) {
  test(
    `integration: explicit opencode npx command from ${via} launches unchanged`,
    // Raw --agent command strings are not supported on Windows.
    { skip: via === "--agent" && process.platform === "win32" },
    async () => {
      await withTempHome(async (homeDir) => {
        const binDir = path.join(homeDir, "opencode bin");
        await fs.mkdir(binDir);
        const opencodeLog = path.join(homeDir, "opencode args.jsonl");
        const npxLog = path.join(homeDir, "npx args.jsonl");
        // Both launchers exist, so only the command choice decides which one runs.
        await writeFakeHarnessAgent(binDir, "opencode", opencodeLog);
        await writeFakeHarnessAgent(binDir, "npx", npxLog);
        let target: string[];
        if (via === "config argv") {
          await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
          await fs.writeFile(
            path.join(homeDir, ".acpx", "config.json"),
            `${JSON.stringify({ agents: { opencode: { argv: EXPLICIT_OPENCODE_NPX_ARGV } } })}\n`,
          );
          target = ["opencode", "exec", "echo hello"];
        } else {
          target = ["--agent", EXPLICIT_OPENCODE_NPX_ARGV.join(" "), "exec", "echo hello"];
        }
        const result = await runCli(
          ["--approve-all", "--cwd", homeDir, "--format", "quiet", ...target],
          homeDir,
          { env: { PATH: binDir } },
        );
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout.trim(), "hello");
        assert.deepEqual(
          (await fs.readFile(npxLog, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
          [EXPLICIT_OPENCODE_NPX_ARGV.slice(1)],
        );
        await assert.rejects(fs.access(opencodeLog));
      });
    },
  );
}

test("integration: built-in droid agent resolves to droid exec --output-format acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-droid-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "droid");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "droid", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: factory-droid alias resolves to droid exec --output-format acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-droid-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "droid");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "factory-droid", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in fast-agent resolves to uvx fast-agent-mcp acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-fast-agent-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "uvx");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "fast-agent", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in grok-build agent resolves to grok agent stdio", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-grok-build-"));

    try {
      await writeFakeGrokBuildAgent(fakeBinDir);

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "grok-build", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const [agent, acpArg] of [
  ["fx", "acp"],
  ["junie", "--acp=true"],
  ["mcode", "acp"],
  ["pool", "acp"],
  ["zeroclaw", "acp"],
] as const) {
  test(`integration: built-in ${agent} resolves to ${agent} ${acpArg}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-native-"));
      try {
        await writeFakeNativeAcpAgent(fakeBinDir, agent, acpArg);
        const result = await runCli(
          ["--approve-all", "--cwd", cwd, "--format", "quiet", agent, "exec", "echo hello"],
          homeDir,
          { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}` } },
        );
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /hello/);
      } finally {
        await fs.rm(fakeBinDir, { recursive: true, force: true });
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  });
}

test("integration: built-in ante agent resolves to ante acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-ante-"));
    const argLogPath = path.join(homeDir, "ante-args.jsonl");

    try {
      await writeFakeHarnessAgent(fakeBinDir, "ante", argLogPath);
      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "ante", "exec", "echo hello"],
        homeDir,
        { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}` } },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
      const launches = (await fs.readFile(argLogPath, "utf8"))
        .trimEnd()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as unknown);
      assert.deepEqual(launches, [["acp"]]);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in iflow agent resolves to iflow --experimental-acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-iflow-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "iflow");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "iflow", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in qoder agent resolves to qodercli --acp", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-qoder-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "qodercli");

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "qoder", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const command of ["qodercli", "qoder"] as const) {
  test(`integration: ${command} session reuse preserves persisted startup flags`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-qoder-"));
      const argLogPath = path.join(fakeBinDir, "qoder-args.log");

      try {
        await writeFakeHarnessAgent(fakeBinDir, command, argLogPath);
        const { createSession } = await import("../src/session/session.js");
        const { runSessionSetModeDirect } =
          await import("../src/session/execution/prompt-runner.js");
        const previousHome = process.env.HOME;
        const previousUserProfile = process.env.USERPROFILE;
        const previousPath = process.env.PATH;
        process.env.HOME = homeDir;
        if (process.platform === "win32") {
          process.env.USERPROFILE = homeDir;
        }
        process.env.PATH = `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`;

        try {
          const record = await createSession({
            agentCommand: `${command} --acp`,
            agentArgv: [command, "--acp"],
            cwd,
            permissionMode: "approve-reads",
            timeoutMs: 10_000,
            sessionOptions: {
              allowedTools: ["Read", "Grep"],
              maxTurns: 4,
            },
          });

          const result = await runSessionSetModeDirect({
            sessionRecordId: record.acpxRecordId,
            modeId: "plan",
            timeoutMs: 10_000,
          });
          assert.equal(result.record.acpxRecordId, record.acpxRecordId);
          await fs.access(
            path.join(
              homeDir,
              ".acpx",
              "sessions",
              `${encodeURIComponent(record.acpxRecordId)}.json`,
            ),
          );
        } finally {
          if (previousHome === undefined) {
            delete process.env.HOME;
          } else {
            process.env.HOME = previousHome;
          }
          if (process.platform === "win32") {
            if (previousUserProfile === undefined) {
              delete process.env.USERPROFILE;
            } else {
              process.env.USERPROFILE = previousUserProfile;
            }
          }
          process.env.PATH = previousPath;
        }

        const invocations: unknown[] = (await fs.readFile(argLogPath, "utf8"))
          .trimEnd()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line) as unknown);
        assert.ok(invocations.length >= 2, "expected initial and reused qoder invocations");
        const expected = ["--acp", "--max-turns=4", "--allowed-tools=READ,GREP"];
        assert.deepEqual(invocations[0], expected, "initial qoder startup flags");
        assert.deepEqual(invocations.at(-1), expected, "reused qoder startup flags");
      } finally {
        await fs.rm(fakeBinDir, { recursive: true, force: true });
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  });
}

test("integration: exec forwards model, allowed-tools, and max-turns in session/new _meta", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const claudeCompatibleAgentCommand = `${MOCK_AGENT_COMMAND} --claude-agent-acp`;

    try {
      const created = await runCli(
        ["--agent", claudeCompatibleAgentCommand, "--approve-all", "--cwd", cwd, "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const result = await runCli(
        [
          "--agent",
          claudeCompatibleAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--model",
          "sonnet",
          "--allowed-tools",
          "Read,Grep",
          "--max-turns",
          "7",
          "exec",
          "echo hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const createRequest = payloads.find((payload) => payload.method === "session/new") as
        | { params?: { _meta?: unknown } }
        | undefined;
      assert(createRequest, result.stdout);
      assert.deepEqual(createRequest.params?._meta, {
        claudeCode: {
          options: {
            model: "sonnet",
            allowedTools: ["Read", "Grep"],
            maxTurns: 7,
            settingSources: ["project", "local"],
          },
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec --no-terminal disables advertised terminal capability", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--no-terminal", "exec", "echo hello"],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const initializeRequest = payloads.find((payload) => payload.method === "initialize") as
        | { params?: { clientCapabilities?: { terminal?: unknown } } }
        | undefined;
      assert(initializeRequest, result.stdout);
      assert.equal(initializeRequest.params?.clientCapabilities?.terminal, false);
      const marker = path.join(cwd, "terminal-ran");
      const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
      const rejected = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--no-terminal",
          "exec",
          `terminal ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
        ],
        homeDir,
      );
      assert.ok(
        parseJsonRpcOutputLines(rejected.stdout).some(
          (message) =>
            isAcpJsonRpcMessage(message) && "error" in message && message.error.code === -32601,
        ),
        rejected.stdout,
      );
      await assert.rejects(fs.stat(marker), { code: "ENOENT" });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec --no-fs disables advertised filesystem capabilities", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--no-fs", "exec", "echo hello"],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const initializeRequest = payloads.find((payload) => payload.method === "initialize") as
        | {
            params?: {
              clientCapabilities?: {
                fs?: { readTextFile?: unknown; writeTextFile?: unknown };
              };
            };
          }
        | undefined;
      assert(initializeRequest, result.stdout);
      assert.deepEqual(initializeRequest.params?.clientCapabilities?.fs, {
        readTextFile: false,
        writeTextFile: false,
      });
      const file = path.join(cwd, "disabled-fs.txt");
      const contents = "SYNTHETIC_DISABLED_FS_9063";
      await fs.writeFile(file, contents);
      for (const prompt of [`read ${file}`, `write ${file} changed`]) {
        const rejected = await runCli(
          [...baseAgentArgs(cwd), "--format", "json", "--no-fs", "exec", prompt],
          homeDir,
        );
        assert.ok(
          parseJsonRpcOutputLines(rejected.stdout).some(
            (message) =>
              isAcpJsonRpcMessage(message) && "error" in message && message.error.code === -32601,
          ),
          rejected.stdout,
        );
        assert.doesNotMatch(rejected.stdout, new RegExp(contents, "u"));
        assert.equal(await fs.readFile(file, "utf8"), contents);
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: non-Devin ACP launch advertises standard acpx client capabilities", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "exec", "echo hello"],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const initializeRequest = payloads.find((payload) => payload.method === "initialize") as
        | {
            params?: {
              clientCapabilities?: {
                _meta?: unknown;
                elicitation?: unknown;
                fs?: { readTextFile?: unknown; writeTextFile?: unknown };
                terminal?: unknown;
              };
              clientInfo?: { name?: unknown; version?: unknown };
            };
          }
        | undefined;
      assert(initializeRequest, result.stdout);
      assert.equal(initializeRequest.params?.clientInfo?.name, "acpx");
      assert.equal(initializeRequest.params?.clientCapabilities?.terminal, true);
      assert.deepEqual(initializeRequest.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: true,
      });
      assert.equal(initializeRequest.params?.clientCapabilities?._meta, undefined);
      assert.equal(initializeRequest.params?.clientCapabilities?.elicitation, undefined);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec accepts agent extension notifications", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "exec",
          "extension-notification _cognition.ai/output hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /extension notification accepted: _cognition\.ai\/output/);
      assert.doesNotMatch(result.stderr, /Method not found/);
      assert.doesNotMatch(result.stderr, /Error handling notification/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: non-Devin ACP launch rejects Devin diagnostics extension requests", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "exec",
          "extension-request _cognition.ai/request_diagnostics hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(
        result.stdout,
        /extension request accepted: _cognition\.ai\/request_diagnostics/,
      );
      assert.match(result.stdout, /^error:/i);
      assert.equal(result.stderr, "");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec answers Devin diagnostics extension requests", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-devin-"));

    try {
      await writeFakeHarnessAgent(fakeBinDir, "devin");
      const invocation =
        process.platform === "win32"
          ? await configuredHarnessInvocation(homeDir, ["devin", "--model", "swe-1-6", "acp"])
          : ["--agent", "devin --model swe-1-6 acp"];

      const result = await runCli(
        [
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "quiet",
          ...invocation,
          "exec",
          "extension-request _cognition.ai/request_diagnostics hello",
        ],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        /extension request accepted: _cognition\.ai\/request_diagnostics \{\}/,
      );
      assert.doesNotMatch(result.stderr, /Method not found/);
      assert.doesNotMatch(result.stderr, /Error handling request/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const invocation of [
  {
    name: process.platform === "win32" ? "configured argv" : "raw command",
    args: ["--agent", "devin --model swe-1-6 --acp"],
    argv: ["devin", "--model", "swe-1-6", "--acp"],
  },
  { name: "built-in shortcut", args: ["devin"] },
]) {
  test(`integration: Devin ${invocation.name} advertises scoped Windsurf client info`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-devin-"));

      try {
        await writeFakeHarnessAgent(fakeBinDir, "devin");
        const args =
          process.platform === "win32" && invocation.argv
            ? await configuredHarnessInvocation(homeDir, invocation.argv)
            : invocation.args;

        const result = await runCli(
          ["--approve-all", "--cwd", cwd, "--format", "json", ...args, "exec", "echo hello"],
          homeDir,
          {
            env: {
              ACPX_DEVIN_WINDSURF_VERSION: "9.9.9-test",
              PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          },
        );
        assert.equal(result.code, 0, result.stderr);

        const payloads = parseJsonRpcOutputLines(result.stdout);
        const initializeRequest = payloads.find((payload) => payload.method === "initialize") as
          | {
              params?: {
                clientCapabilities?: {
                  _meta?: Record<string, unknown> | null;
                  elicitation?: unknown;
                  fs?: { readTextFile?: unknown; writeTextFile?: unknown };
                  terminal?: unknown;
                };
                clientInfo?: {
                  name?: unknown;
                  version?: unknown;
                };
              };
            }
          | undefined;
        assert(initializeRequest, result.stdout);
        assert.deepEqual(initializeRequest.params?.clientInfo, {
          name: "windsurf",
          version: "9.9.9-test",
        });
        assert.equal(initializeRequest.params?.clientCapabilities?.terminal, true);
        assert.deepEqual(initializeRequest.params?.clientCapabilities?.fs, {
          readTextFile: true,
          writeTextFile: true,
        });
        assert.deepEqual(initializeRequest.params?.clientCapabilities?._meta, {
          "cognition.ai/requestDiagnostics": true,
        });
        assert.equal(initializeRequest.params?.clientCapabilities?.elicitation, undefined);
      } finally {
        await fs.rm(fakeBinDir, { recursive: true, force: true });
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  });
}

test("integration: exec --model sets the advertised model config option", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models`;

    try {
      const result = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--model",
          "fast-model",
          "exec",
          "echo hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const setModelRequest = payloads.find(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "model",
      ) as { params?: { configId?: string; value?: string } } | undefined;
      assert(setModelRequest, "expected model session config request in JSON-RPC output");
      assert.equal(setModelRequest.params?.value, "fast-model");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec applies config options after the model and before the prompt", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const configAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-config-options`;

    try {
      const result = await runCli(
        [
          "--agent",
          configAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--model",
          "fast-model",
          "exec",
          "--config-option",
          "reasoning_effort=high",
          "--config-option",
          "reasoning_effort=xhigh",
          "echo hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const modelIndex = payloads.findIndex(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "model",
      );
      const highEffortIndex = payloads.findIndex(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown; value?: unknown } | undefined)?.configId ===
            "reasoning_effort" &&
          (payload.params as { value?: unknown } | undefined)?.value === "high",
      );
      const xhighEffortIndex = payloads.findIndex(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown; value?: unknown } | undefined)?.configId ===
            "reasoning_effort" &&
          (payload.params as { value?: unknown } | undefined)?.value === "xhigh",
      );
      const promptIndex = payloads.findIndex((payload) => payload.method === "session/prompt");
      assert(modelIndex >= 0, "expected model config request");
      assert(highEffortIndex > modelIndex, "expected first config option after model selection");
      assert(
        xhighEffortIndex > highEffortIndex,
        "expected repeated config options in command-line order",
      );
      assert(promptIndex > xhighEffortIndex, "expected prompt after all config option selections");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec stops before prompting when a config option is rejected", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const rejectingAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-config-options --set-session-config-invalid-params`;

    try {
      const result = await runCli(
        [
          "--agent",
          rejectingAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "exec",
          "--config-option",
          "reasoning_effort=xhigh",
          "echo hello",
        ],
        homeDir,
      );
      assert.notEqual(result.code, 0, "expected non-zero exit");

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const rejectedRequest = payloads.find(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "reasoning_effort",
      ) as { id?: unknown } | undefined;
      assert(rejectedRequest, "expected rejected config option request");
      const rejection = payloads.find(
        (payload) => payload.id === rejectedRequest.id && "error" in payload,
      ) as
        | {
            error?: { code?: unknown; message?: unknown; data?: { details?: unknown } };
          }
        | undefined;
      assert.equal(rejection?.error?.code, -32603);
      assert.equal(rejection?.error?.message, "Internal error");
      assert.equal(rejection?.error?.data?.details, "Invalid params");
      assert.equal(
        payloads.some((payload) => payload.method === "session/prompt"),
        false,
        "prompt must not start after a rejected config option",
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec --model fails when agent does not advertise models", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--model", "sonnet", "exec", "echo hello"],
        homeDir,
      );
      assert.notEqual(result.code, 0, "expected non-zero exit");
      assert.match(`${result.stderr}\n${result.stdout}`, /did not advertise model support/);

      const payloads = parseJsonRpcOutputLines(result.stdout);

      const createRequest = payloads.find((payload) => payload.method === "session/new") as
        | { params?: { _meta?: Record<string, unknown> } }
        | undefined;
      assert(createRequest, "expected session/new request");
      assert.deepEqual((createRequest.params?._meta as Record<string, unknown>)?.claudeCode, {
        options: { model: "sonnet" },
      });

      const setModelRequest = payloads.find(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "model",
      );
      assert.equal(setModelRequest, undefined, "model session config should not be changed");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec --model rejects models not advertised by the agent", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models`;

    try {
      const result = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--model",
          "missing-model",
          "exec",
          "echo hello",
        ],
        homeDir,
      );
      assert.notEqual(result.code, 0, "expected non-zero exit");
      assert.match(`${result.stderr}\n${result.stdout}`, /did not advertise that model/);
      assert.match(`${result.stderr}\n${result.stdout}`, /default-model, fast-model, smart-model/);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const setModelRequest = payloads.find(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "model",
      );
      assert.equal(setModelRequest, undefined, "model session config should not be changed");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const reconnect of ["load", "resume"] as const) {
  test(`integration: Claude ACP prompt forwards saved model missing from session/${reconnect} advertisement`, async () => {
    await withTempHome(async (homeDir) => {
      const fakeBinDir = path.join(homeDir, "bin");
      await fs.mkdir(fakeBinDir);
      const fakeClaude = await writeFakeClaudeAgent(fakeBinDir);
      const modelAgentCommand = `${JSON.stringify(fakeClaude)} --supports-${reconnect}-session --advertise-models --omit-reconnect-model gpt-5.4`;
      const base = ["--agent", modelAgentCommand, "--approve-all", "--cwd", homeDir];
      let sessionCreated = false;

      const body = await observeTestOutcome(async () => {
        const created = await runCli(
          [...base, "--format", "json", "--model", "gpt-5.4", "sessions", "new"],
          homeDir,
        );
        assert.equal(created.code, 0, created.stderr);
        sessionCreated = true;
        const { acpxSessionId } = JSON.parse(created.stdout.trim()) as { acpxSessionId: string };
        assert.equal(typeof acpxSessionId, "string");

        const result = await runCli([...base, "--format", "json", "prompt", "echo hello"], homeDir);
        assert.equal(result.code, 0, result.stderr);
        const payloads = parseJsonRpcOutputLines(result.stdout);
        const reconnectRequests = payloads.filter(
          (payload) =>
            payload.method === `session/${reconnect}` && extractJsonRpcId(payload) !== undefined,
        );
        assert.equal(reconnectRequests.length, 1, "expected the saved session to reconnect once");
        const reconnectRequest = reconnectRequests[0];
        assert.equal(
          (reconnectRequest.params as { sessionId?: string } | undefined)?.sessionId,
          acpxSessionId,
        );
        assert.equal(
          payloads.some((payload) => payload.method === "session/new"),
          false,
        );

        const reconnectResponseIndex = payloads.findIndex(
          (payload) =>
            extractJsonRpcId(payload) === extractJsonRpcId(reconnectRequest) &&
            !Object.hasOwn(payload, "method") &&
            !Object.hasOwn(payload, "error") &&
            Object.hasOwn(payload, "result"),
        );
        assert(reconnectResponseIndex >= 0, `expected a successful session/${reconnect} response`);
        const reconnectResult = payloads[reconnectResponseIndex].result as {
          configOptions?: Array<{
            id?: string;
            type?: string;
            options?: Array<{ value?: string }>;
          }>;
        };
        const modelConfig = reconnectResult.configOptions?.find((option) => option.id === "model");
        assert.equal(modelConfig?.type, "select");
        assert.deepEqual(
          modelConfig?.options?.map((option) => option.value),
          ["default-model", "fast-model", "smart-model", "gpt-5.2"],
          `session/${reconnect} advertisement must omit the saved gpt-5.4 model`,
        );

        const setModelIndex = payloads.findIndex(
          (payload) =>
            payload.method === "session/set_config_option" &&
            (payload.params as { configId?: unknown } | undefined)?.configId === "model",
        );
        assert(setModelIndex > reconnectResponseIndex, "expected model replay after reconnect");
        const setModelRequest = payloads[setModelIndex];
        assert.deepEqual(setModelRequest.params, {
          sessionId: acpxSessionId,
          configId: "model",
          value: "gpt-5.4",
        });
        const setModelRequestId = extractJsonRpcId(setModelRequest);
        assert.notEqual(setModelRequestId, undefined);
        const setModelResponseIndex = payloads.findIndex(
          (payload) =>
            extractJsonRpcId(payload) === setModelRequestId &&
            !Object.hasOwn(payload, "method") &&
            !Object.hasOwn(payload, "error") &&
            Object.hasOwn(payload, "result"),
        );
        assert(
          setModelResponseIndex > setModelIndex,
          "expected the adapter to accept model replay",
        );
        const promptIndex = payloads.findIndex((payload) => payload.method === "session/prompt");
        assert(promptIndex > setModelResponseIndex, "expected prompt after accepted model replay");
        assert.equal(
          payloads.some((payload) => extractAgentMessageChunkText(payload) === "hello"),
          true,
        );
      });

      const cleanup = await observeTestOutcome(async () => {
        if (sessionCreated) {
          const closed = await runCli([...base, "sessions", "close"], homeDir, {
            timeoutMs: 10_000,
          });
          assert.equal(closed.code, 0, closed.stderr);
        }
      });
      if (!cleanup.ok) {
        retainedCliHomes.add(homeDir);
      }
      unwrapTestOutcomes(body, cleanup);
    });
  });
}

test("integration: prompt --model updates existing session model before prompt", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --model-config-id llm --omit-reconnect-config-options`;

    try {
      const created = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const { acpxRecordId } = JSON.parse(created.stdout.trim()) as { acpxRecordId: string };
      const effort = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "set",
          "reasoning_effort",
          "high",
        ],
        homeDir,
      );
      assert.equal(effort.code, 0, effort.stderr);

      const result = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--model",
          "fast-model",
          "prompt",
          "echo hello",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const setModelRequest = payloads.find(
        (payload) =>
          payload.method === "session/set_config_option" &&
          (payload.params as { configId?: unknown } | undefined)?.configId === "llm",
      ) as { params?: { configId?: string; value?: string } } | undefined;
      assert(setModelRequest, "expected model session config before the persistent prompt");
      assert.equal(setModelRequest.params?.configId, "llm");
      assert.equal(setModelRequest.params?.value, "fast-model");

      const status = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "--format", "json", "status"],
        homeDir,
      );
      assert.equal(status.code, 0, status.stderr);
      assert.equal((JSON.parse(status.stdout.trim()) as { model?: string }).model, "fast-model");
      const stored = JSON.parse(
        await fs.readFile(
          path.join(homeDir, ".acpx", "sessions", `${encodeURIComponent(acpxRecordId)}.json`),
          "utf8",
        ),
      ) as {
        acpx?: { desired_config_options?: Record<string, string> };
      };
      assert.equal(stored.acpx?.desired_config_options?.reasoning_effort, "medium");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: status preserves model actually reported after set model", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models --report-model-as fast-model`;

    try {
      const created = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const setResult = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "set", "model", "gpt-5.4"],
        homeDir,
      );
      assert.equal(setResult.code, 0, setResult.stderr);

      const status = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "--format", "json", "status"],
        homeDir,
      );
      assert.equal(status.code, 0, status.stderr);
      assert.equal((JSON.parse(status.stdout.trim()) as { model?: string }).model, "fast-model");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: exec --model fails when the model config update fails", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const failModelAgentCommand = `${MOCK_AGENT_COMMAND} --set-session-model-fails`;

    try {
      const result = await runCli(
        [
          "--agent",
          failModelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "quiet",
          "--model",
          "fast-model",
          "exec",
          "echo hello",
        ],
        homeDir,
      );
      assert.notEqual(result.code, 0, "expected non-zero exit");
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /setSessionModel failed|session\/set_config_option/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: sessions new --model fails when the model config update fails", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const failModelAgentCommand = `${MOCK_AGENT_COMMAND} --set-session-model-fails`;

    try {
      const result = await runCli(
        [
          "--agent",
          failModelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--model",
          "fast-model",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.notEqual(result.code, 0, "expected non-zero exit");
      assert.match(result.stderr, /setSessionModel failed|session\/set_config_option/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: model selection targets the model control when provider shares its category", async () => {
  await withTempHome(async (homeDir) => {
    const result = await runCli(
      [
        "--agent",
        `${MOCK_AGENT_COMMAND} --advertise-model-provider`,
        "--cwd",
        homeDir,
        "--format",
        "json",
        "--model",
        "smart-model",
        "exec",
        "echo selected-model",
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);
    const messages = parseJsonRpcOutputLines(result.stdout);
    const modelRequests = messages.filter(
      (message) => message.method === "session/set_config_option",
    );
    assert.equal(modelRequests.length, 1);
    assert.partialDeepStrictEqual(modelRequests[0].params, {
      configId: "model",
      value: "smart-model",
    });
    assert.match(result.stdout, /selected-model/);
  });
});

test("integration: set model routes through the advertised config option and succeeds", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models`;

    try {
      // Create session
      const created = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      // Switch model mid-session through the advertised model config option.
      const setResult = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "set",
          "model",
          "gpt-5.4",
        ],
        homeDir,
      );
      assert.equal(setResult.code, 0, setResult.stderr);
      const payload = JSON.parse(setResult.stdout.trim()) as {
        action?: string;
        modelId?: string;
      };
      assert.equal(payload.action, "model_set");
      assert.equal(payload.modelId, "gpt-5.4");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: legacy model metadata preserves session/set_model compatibility", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --advertise-legacy-models`;

    try {
      const created = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--model",
          "alternate-model",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const status = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "--format", "json", "status"],
        homeDir,
      );
      assert.equal(status.code, 0, status.stderr);
      assert.equal(
        (JSON.parse(status.stdout.trim()) as { model?: string }).model,
        "alternate-model",
      );

      const setResult = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "set",
          "model",
          "default-model",
        ],
        homeDir,
      );
      assert.equal(setResult.code, 0, setResult.stderr);
      assert.equal(
        (JSON.parse(setResult.stdout.trim()) as { modelId?: string }).modelId,
        "default-model",
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: set model rejects with clear error on ACP invalid params", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const invalidModelAgentCommand = `${MOCK_AGENT_COMMAND} --set-session-model-invalid-params`;

    try {
      // Create session
      const created = await runCli(
        ["--agent", invalidModelAgentCommand, "--approve-all", "--cwd", cwd, "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      // Attempt model switch — should fail with enriched error
      const setResult = await runCli(
        [
          "--agent",
          invalidModelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "set",
          "model",
          "fast-model",
        ],
        homeDir,
      );
      assert.notEqual(setResult.code, 0, "expected non-zero exit");
      assert.match(setResult.stderr, /rejected session\/set_config_option/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: status shows model after session creation with --model", async () => {
  for (const reportedModel of ["smart-model", "fast-model"]) {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models --report-model-as ${reportedModel}`;

      try {
        const created = await runCli(
          [
            "--agent",
            modelAgentCommand,
            "--approve-all",
            "--cwd",
            cwd,
            "--format",
            "json",
            "--model",
            "smart-model",
            "sessions",
            "new",
          ],
          homeDir,
        );
        assert.equal(created.code, 0, created.stderr);
        const { acpxRecordId } = JSON.parse(created.stdout) as { acpxRecordId: string };
        const saved = JSON.parse(
          await fs.readFile(
            path.join(homeDir, ".acpx", "sessions", `${encodeURIComponent(acpxRecordId)}.json`),
            "utf8",
          ),
        ) as { acpx?: { session_options?: { model?: string } } };
        assert.equal(saved.acpx?.session_options?.model, "smart-model");

        const status = await runCli(
          [
            "--agent",
            modelAgentCommand,
            "--approve-all",
            "--cwd",
            cwd,
            "--format",
            "json",
            "status",
          ],
          homeDir,
        );
        assert.equal(status.code, 0, status.stderr);

        const statusPayload = JSON.parse(status.stdout.trim()) as {
          model?: string;
          mode?: string;
          availableModels?: string[];
        };
        assert.equal(statusPayload.model, reportedModel);
        assert(Array.isArray(statusPayload.availableModels), "expected availableModels array");

        const statusText = await runCli(
          ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "status"],
          homeDir,
        );
        assert.equal(statusText.code, 0, statusText.stderr);
        assert.ok(statusText.stdout.includes(`model: ${reportedModel}`));
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  }
});

test("integration: status shows updated model after set model", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const modelAgentCommand = `${MOCK_AGENT_COMMAND} --advertise-models`;

    try {
      // Create session with --model
      const created = await runCli(
        [
          "--agent",
          modelAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--model",
          "fast-model",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const warmPrompt = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "prompt", "echo warm"],
        homeDir,
      );
      assert.equal(warmPrompt.code, 0, warmPrompt.stderr);

      // Switch model
      const setResult = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "set", "model", "gpt-5.4"],
        homeDir,
      );
      assert.equal(setResult.code, 0, setResult.stderr);

      const followUp = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "prompt", "echo follow-up"],
        homeDir,
      );
      assert.equal(followUp.code, 0, followUp.stderr);

      // Check status JSON — should show updated model
      const status = await runCli(
        ["--agent", modelAgentCommand, "--approve-all", "--cwd", cwd, "--format", "json", "status"],
        homeDir,
      );
      assert.equal(status.code, 0, status.stderr);

      const statusPayload = JSON.parse(status.stdout.trim()) as { model?: string };
      assert.equal(statusPayload.model, "gpt-5.4");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: sessions list uses agent session/list pagination and metadata", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const listAgentCommand = `${MOCK_AGENT_COMMAND} --supports-list-sessions --list-page-size 1`;

    try {
      const firstPage = await runCli(
        [
          "--agent",
          listAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "list",
          "--filter-cwd",
          ".",
        ],
        homeDir,
      );
      assert.equal(firstPage.code, 0, firstPage.stderr);
      const firstPayload = JSON.parse(firstPage.stdout.trim()) as {
        _meta?: { source?: string };
        source?: string;
        cwd?: string;
        nextCursor?: string | null;
        sessions?: Array<{
          sessionId?: string;
          cwd?: string;
          title?: string | null;
          _meta?: { messageCount?: number };
        }>;
      };
      assert.equal(firstPayload._meta?.source, "mock-agent-list");
      assert.equal(firstPayload.source, "agent");
      assert.equal(firstPayload.cwd, cwd);
      assert.equal(firstPayload.nextCursor, "1");
      assert.equal(firstPayload.sessions?.length, 1);
      assert.equal(firstPayload.sessions?.[0]?.sessionId, "mock-session-alpha");
      assert.equal(firstPayload.sessions?.[0]?.cwd, cwd);
      assert.equal(firstPayload.sessions?.[0]?.title, "Alpha task");
      assert.equal(firstPayload.sessions?.[0]?._meta?.messageCount, 2);

      const secondPage = await runCli(
        [
          "--agent",
          listAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "list",
          "--filter-cwd",
          ".",
          "--cursor",
          "1",
        ],
        homeDir,
      );
      assert.equal(secondPage.code, 0, secondPage.stderr);
      const secondPayload = JSON.parse(secondPage.stdout.trim()) as {
        cursor?: string;
        nextCursor?: string | null;
        sessions?: Array<{ sessionId?: string }>;
      };
      assert.equal(secondPayload.cursor, "1");
      assert.equal(secondPayload.nextCursor ?? null, null);
      assert.equal(secondPayload.sessions?.length, 1);
      assert.equal(secondPayload.sessions?.[0]?.sessionId, "mock-session-gamma");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: sessions list falls back to local records when agent lacks session/list", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as { acpxRecordId?: string };

      const listed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "list"],
        homeDir,
      );
      assert.equal(listed.code, 0, listed.stderr);
      const listedPayload = JSON.parse(listed.stdout.trim()) as Array<{
        acpxRecordId?: string;
        cwd?: string;
      }>;
      assert.equal(Array.isArray(listedPayload), true);
      assert.equal(
        listedPayload.some(
          (session) => session.acpxRecordId === createdPayload.acpxRecordId && session.cwd === cwd,
        ),
        true,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: perf metrics capture writes ndjson records for CLI runs", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const metricsPath = path.join(homeDir, "perf", "metrics.ndjson");

    try {
      const result = await runCli([...baseExecArgs(cwd), "echo hello"], homeDir, {
        env: {
          ACPX_PERF_METRICS_FILE: metricsPath,
        },
      });
      assert.equal(result.code, 0, result.stderr);

      const payload = await fs.readFile(metricsPath, "utf8");
      const records = payload
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as { role?: string; metrics?: { timings?: Record<string, unknown> } },
        );

      assert.equal(records.length >= 1, true);
      assert.equal(
        records.some((record) => record.role === "cli"),
        true,
      );
      assert.equal(
        records.some(
          (record) =>
            record.metrics &&
            typeof record.metrics === "object" &&
            record.metrics.timings &&
            Object.keys(record.metrics.timings).length > 0,
        ),
        true,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: perf metrics capture checkpoints queue-owner turns before owner exit", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const metricsPath = path.join(homeDir, "perf", "metrics.ndjson");

    try {
      const created = await runCli([...baseAgentArgs(cwd), "sessions", "new"], homeDir, {
        env: {
          ACPX_PERF_METRICS_FILE: metricsPath,
        },
      });
      assert.equal(created.code, 0, created.stderr);

      const prompted = await runCli(
        [...baseAgentArgs(cwd), "--format", "quiet", "--ttl", "5", "prompt", "echo warm"],
        homeDir,
        {
          env: {
            ACPX_PERF_METRICS_FILE: metricsPath,
          },
        },
      );
      assert.equal(prompted.code, 0, prompted.stderr);
      assert.match(prompted.stdout, /warm/);

      const queueOwnerRecord = await waitForValue(async () => {
        const records = await readPerfRecords(metricsPath);
        return records.find(
          (record) =>
            record.role === "queue_owner" &&
            record.reason === "checkpoint" &&
            typeof record.metrics === "object" &&
            typeof record.metrics?.timings === "object" &&
            Object.keys(record.metrics.timings ?? {}).length > 0,
        );
      });
      assert(queueOwnerRecord, "expected queue owner checkpoint record before owner exit");
      assert.equal((readPerfTimingCount(queueOwnerRecord, "session.write_record") ?? 0) >= 2, true);

      const status = await runCli([...baseAgentArgs(cwd), "--format", "json", "status"], homeDir);
      assert.equal(status.code, 0, status.stderr);
      const statusPayload = JSON.parse(status.stdout.trim()) as { status?: string };
      assert.equal(statusPayload.status, "alive");

      const closed = await runCli([...baseAgentArgs(cwd), "sessions", "close"], homeDir);
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: perf report tolerates malformed lines and keeps role and gauge summaries", async () => {
  const metricsPath = path.join(os.tmpdir(), `acpx-perf-report-${Date.now()}.ndjson`);

  try {
    await fs.writeFile(
      metricsPath,
      [
        JSON.stringify({
          role: "cli",
          metrics: {
            counters: {
              sample: 1,
            },
            timings: {
              "runtime.exec.start": {
                count: 1,
                totalMs: 12.5,
                maxMs: 12.5,
              },
            },
          },
        }),
        "not-json",
        JSON.stringify({
          role: "queue_owner",
          metrics: {
            gauges: {
              "queue.owner.depth": 2,
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const result = await runPerfReport(metricsPath);
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as {
      droppedLines?: number;
      gauges?: Record<string, unknown>;
      byRole?: Record<string, { gauges?: Record<string, unknown>; timings?: unknown[] }>;
    };
    assert.equal(payload.droppedLines, 1);
    assert.equal(typeof payload.gauges?.["queue.owner.depth"], "object");
    assert.equal(Array.isArray(payload.byRole?.queue_owner?.timings), true);
    assert.equal(typeof payload.byRole?.queue_owner?.gauges?.["queue.owner.depth"], "object");
  } finally {
    await fs.rm(metricsPath, { force: true });
  }
});

test("integration: perf metrics capture preserves SIGTERM termination semantics", async () => {
  await withTempHome(async (homeDir) => {
    const metricsPath = path.join(homeDir, "metrics.ndjson");
    const readyMessage = "perf-metrics-ready\n";
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          "import { installPerfMetricsCapture } from './dist-test/src/perf-metrics-capture.js';",
          "import { recordPerfDuration } from './dist-test/src/perf-metrics.js';",
          `installPerfMetricsCapture({ filePath: ${JSON.stringify(metricsPath)} });`,
          "recordPerfDuration('signal.test', 1);",
          "setInterval(() => {}, 1000);",
          `process.stdout.write(${JSON.stringify(readyMessage)});`,
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await withObservedChild(child, homeDir, async (waitForClose) => {
      let removeReadinessListeners = () => {};
      const ready = new Promise<void>((resolve, reject) => {
        let stdout = "";
        const onData = (chunk: string) => {
          stdout += chunk;
          if (stdout.includes(readyMessage)) {
            resolve();
          }
        };
        const onError = (error: unknown) => reject(error);
        const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
          reject(
            new Error(`Metrics fixture closed before readiness (code=${code}, signal=${signal})`),
          );
        child.stdout.on("data", onData);
        child.once("error", onError);
        child.once("close", onClose);
        removeReadinessListeners = () => {
          child.stdout.off("data", onData);
          child.off("error", onError);
          child.off("close", onClose);
        };
      });
      try {
        await withinCliDeadline(
          10_000,
          () => new Error("Metrics fixture readiness timed out after 10000ms"),
          () => ready,
        );
      } finally {
        removeReadinessListeners();
      }

      child.kill("SIGTERM");
      const result = await waitForClose();
      assert.ok(result.stdout.includes(readyMessage), "fixture must be ready before signaling");
      assert.equal(result.code === 143 || result.signal === "SIGTERM", true);
      const records = await readPerfRecords(metricsPath);
      assert.equal(records.length >= 1, true);
    });
  });
});

test("integration: configured mcpServers are sent to session/new and session/load", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const loadCapableAgentCommand = `${MOCK_AGENT_COMMAND} --supports-load-session`;
    const loadCapableAgentArgs = [
      "--agent",
      loadCapableAgentCommand,
      "--approve-all",
      "--cwd",
      cwd,
    ];
    let sessionId: string | undefined;

    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify(
        {
          mcpServers: [
            {
              name: "linear-http",
              type: "http",
              url: "https://example.com/mcp",
            },
            {
              name: "local-stdio",
              type: "stdio",
              command: "./bin/local-mcp",
              args: ["--serve"],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const expectedMcpServers = [
      {
        name: "linear-http",
        type: "http",
        url: "https://example.com/mcp",
        headers: [],
      },
      {
        name: "local-stdio",
        command: "./bin/local-mcp",
        args: ["--serve"],
        env: [],
      },
    ];

    try {
      const execResult = await runCli(
        [...loadCapableAgentArgs, "--format", "json", "exec", "echo mcp-new"],
        homeDir,
      );
      assert.equal(execResult.code, 0, execResult.stderr);
      const execMessages = parseJsonRpcOutputLines(execResult.stdout);
      const newSessionRequest = execMessages.find(
        (message) => message.method === "session/new" && extractJsonRpcId(message) !== undefined,
      );
      assert(newSessionRequest, `expected session/new request in output:\n${execResult.stdout}`);
      assert.deepEqual(
        (newSessionRequest.params as { mcpServers?: unknown } | undefined)?.mcpServers,
        expectedMcpServers,
      );

      const created = await runCli(
        [...loadCapableAgentArgs, "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      sessionId = createdPayload.acpxRecordId;
      assert.equal(typeof sessionId, "string");

      const promptResult = await runCli(
        [...loadCapableAgentArgs, "--format", "json", "prompt", "echo mcp-load"],
        homeDir,
      );
      assert.equal(promptResult.code, 0, promptResult.stderr);

      const promptMessages = parseJsonRpcOutputLines(promptResult.stdout);
      const loadSessionRequest = promptMessages.find(
        (message) => message.method === "session/load" && extractJsonRpcId(message) !== undefined,
      );
      assert(
        loadSessionRequest,
        `expected session/load request in output:\n${promptResult.stdout}`,
      );
      assert.deepEqual(
        (loadSessionRequest.params as { mcpServers?: unknown } | undefined)?.mcpServers,
        expectedMcpServers,
      );
    } finally {
      if (sessionId) {
        await runCli([...loadCapableAgentArgs, "--format", "json", "sessions", "close"], homeDir);
      }
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: --mcp-config loads session-scoped MCP servers", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-mcp-config-cwd-"));
    const mcpConfigPath = path.join(homeDir, "job-mcp.json");
    await fs.writeFile(
      mcpConfigPath,
      `${JSON.stringify(
        {
          mcpServers: [
            {
              name: "job-stdio",
              type: "stdio",
              command: "./bin/job-mcp",
              args: ["--serve"],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    try {
      const result = await runCli(
        [
          "--agent",
          MOCK_AGENT_COMMAND,
          "--approve-all",
          "--cwd",
          cwd,
          "--mcp-config",
          mcpConfigPath,
          "--format",
          "json",
          "exec",
          "echo mcp-config",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      const messages = parseJsonRpcOutputLines(result.stdout);
      const newSessionRequest = messages.find(
        (message) => message.method === "session/new" && extractJsonRpcId(message) !== undefined,
      );
      assert(newSessionRequest, `expected session/new request in output:\n${result.stdout}`);
      assert.deepEqual(
        (newSessionRequest.params as { mcpServers?: unknown } | undefined)?.mcpServers,
        [
          {
            name: "job-stdio",
            command: "./bin/job-mcp",
            args: ["--serve"],
            env: [],
          },
        ],
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: prompt text after the command does not trigger --mcp-config loading", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-mcp-config-prompt-cwd-"));
    try {
      const result = await runCli(
        [
          "--agent",
          MOCK_AGENT_COMMAND,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "exec",
          "--",
          "--mcp-config",
          "missing-mcp.json",
        ],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /unrecognized prompt: --mcp-config missing-mcp\.json/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: same-session load recovery hides the handled resume error", async () => {
  await withTempHome(async (home) => {
    const marker = path.join(home, "native-session");
    const agent = `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --resume-session-not-found --session-id-marker ${JSON.stringify(marker)}`;
    const base = ["--agent", agent, "--cwd", home, "--format", "json", "--ttl", "0.01"];
    const created = await runCli([...base, "sessions", "new"], home);
    assert.equal(created.code, 0, created.stderr);
    const { acpxSessionId, acpxRecordId } = JSON.parse(created.stdout) as {
      acpxSessionId: string;
      acpxRecordId: string;
    };
    const prompt = await runCli([...base, "prompt", "echo recovered"], home);
    assert.equal(prompt.code, 0, prompt.stderr);
    const messages = parseJsonRpcOutputLines(prompt.stdout);
    assert(!messages.some((message) => "error" in message), prompt.stdout);
    const load = messages.find((message) => message.method === "session/load");
    assert.equal((load?.params as { sessionId?: string })?.sessionId, acpxSessionId);

    const { lockPath } = queuePaths(home, acpxRecordId);
    await waitFor(async () => (fsSync.existsSync(lockPath) ? null : true), 10_000);
    await fs.writeFile(marker, "deleted");
    const failed = await runCli([...base, "prompt", "echo must-not-send"], home);
    assert.notEqual(failed.code, 0, failed.stdout);
    assert.doesNotMatch(failed.stdout, /"session\/(?:new|prompt)"/);
    const frames = parseJsonRpcOutputLines(failed.stdout);
    const retry = frames.find((message) => message.method === "session/load");
    assert(retry);
    const errors = frames.filter((message) => "error" in message);
    assert.deepEqual(errors.map(extractJsonRpcId), [extractJsonRpcId(retry)]);
    const shown = await runCli([...base, "sessions", "show"], home);
    assert.equal((JSON.parse(shown.stdout) as SessionRecord).acpSessionId, acpxSessionId);
  });
});

test("integration: cancel releases a stalled load retry without a queue timeout", async () => {
  await checkRetryCancellation("session/load");
});

test("integration: cancel releases a stalled model selection after a load retry", async () => {
  await checkRetryCancellation("session/set_config_option");
});

async function checkRetryCancellation(method: "session/load" | "session/set_config_option") {
  await withTempHome(async (home) => {
    const log = path.join(home, "requests.jsonl");
    const release = path.join(home, "release");
    const arg = JSON.stringify(`stream-wait-file ${release}`);
    const selectModel = method === "session/set_config_option";
    const action = selectModel ? "--advertise-models" : `--load-session-action ${arg}`;
    const agent = `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --resume-session-not-found ${action}`;
    const cli = (...args: string[]) =>
      runCli(["--agent", agent, "--cwd", home, "--format", "json", "--ttl", "1", ...args], home, {
        env: { ACPX_TEST_REQUEST_LOG: log, ACPX_TEST_MODEL_RELEASE: release },
      });
    const created = await cli("sessions", "new");
    assert.equal(created.code, 0, created.stderr);
    const args = selectModel ? ["--model", "fast-model"] : [];
    const pending = cli(...args, "prompt", "echo must-not-send");
    try {
      await waitFor(async () => {
        const requests = parseJsonRpcOutputLines(await fs.readFile(log, "utf8"));
        return requests.some((request) => request.method === method) ? true : null;
      }, 5_000);
      const cancel = await cli("cancel");
      assert.equal(JSON.parse(cancel.stdout).cancelled, true);
      const result = await withTimeout(pending, 5_000);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(await fs.readFile(log, "utf8"), /"session\/prompt"/);
    } finally {
      await fs.writeFile(release, "release");
      await pending;
    }
  });
}

test("integration: prompt reconnect uses session/resume when advertised", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const resumeAgentArgs = [
      "--agent",
      RESUME_CAPABLE_MOCK_AGENT_COMMAND,
      "--approve-all",
      "--cwd",
      cwd,
    ];

    try {
      const created = await runCli(
        [...resumeAgentArgs, "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
        acpxSessionId?: string;
      };
      assert.equal(typeof createdPayload.acpxRecordId, "string");
      assert.equal(typeof createdPayload.acpxSessionId, "string");
      assert.notEqual(createdPayload.acpxRecordId, createdPayload.acpxSessionId);

      const prompt = await runCli(
        [...resumeAgentArgs, "--format", "json", "prompt", "echo resume-method"],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);

      const messages = parseJsonRpcOutputLines(prompt.stdout);
      const resumeRequest = messages.find(
        (message) => message.method === "session/resume" && extractJsonRpcId(message) !== undefined,
      );
      assert(resumeRequest, `expected session/resume request in output:\n${prompt.stdout}`);
      assert.equal(
        (resumeRequest.params as { sessionId?: unknown } | undefined)?.sessionId,
        createdPayload.acpxSessionId,
      );
      assert.equal(
        messages.some(
          (message) => message.method === "session/load" && extractJsonRpcId(message) !== undefined,
        ),
        false,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: timeout emits structured TIMEOUT json error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--timeout", "0.05", "exec", "sleep 500"],
        homeDir,
      );
      assert.equal(result.code, 3, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              jsonrpc?: string;
              error?: { code?: number; data?: { acpxCode?: string } };
            },
        );
      assert(payloads.length > 0, "expected at least one JSON payload");
      const timeoutError = payloads.find(
        (payload) => payload.jsonrpc === "2.0" && payload.error?.data?.acpxCode === "TIMEOUT",
      );
      assert(timeoutError, `expected timeout error payload in output:\n${result.stdout}`);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: gemini ACP startup timeout is surfaced as actionable error for gemini.cmd too", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-gemini-"));
    const fakeGeminiPath = path.join(fakeBinDir, "gemini.cmd");
    const previousTimeout = process.env.ACPX_GEMINI_ACP_STARTUP_TIMEOUT_MS;

    try {
      await fs.writeFile(
        fakeGeminiPath,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "0.33.0"\n  exit 0\nfi\nsleep 60\n',
        {
          encoding: "utf8",
          mode: 0o755,
        },
      );
      process.env.ACPX_GEMINI_ACP_STARTUP_TIMEOUT_MS = "100";

      const result = await runCli(
        [
          "--agent",
          `${JSON.stringify(fakeGeminiPath)} --acp`,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "exec",
          "say exactly: hi",
        ],
        homeDir,
        { timeoutMs: 10_000 },
      );

      assert.equal(result.code, 3, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              error?: { message?: string; data?: { acpxCode?: string; detailCode?: string } };
            },
        );
      const timeoutError = payloads.find(
        (payload) => payload.error?.data?.detailCode === "GEMINI_ACP_STARTUP_TIMEOUT",
      );
      assert(timeoutError, result.stdout);
      assert.equal(timeoutError.error?.data?.acpxCode, "TIMEOUT");
      assert.equal(timeoutError.error?.data?.detailCode, "GEMINI_ACP_STARTUP_TIMEOUT");
      assert.match(timeoutError.error?.message ?? "", /Gemini CLI ACP startup timed out/i);
      assert.match(timeoutError.error?.message ?? "", /API-key-based auth/i);
    } finally {
      if (previousTimeout == null) {
        delete process.env.ACPX_GEMINI_ACP_STARTUP_TIMEOUT_MS;
      } else {
        process.env.ACPX_GEMINI_ACP_STARTUP_TIMEOUT_MS = previousTimeout;
      }
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in gemini falls back to --experimental-acp for Gemini CLI before 0.33.0", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-gemini-"));
    const fakeGeminiPath = path.join(fakeBinDir, "gemini");

    try {
      await fs.writeFile(
        fakeGeminiPath,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          '  echo "0.32.9"',
          "  exit 0",
          "fi",
          'if [ "$1" = "--experimental-acp" ]; then',
          "  shift",
          `  exec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"`,
          "fi",
          'echo "unexpected gemini flag: $1" 1>&2',
          "exit 2",
          "",
        ].join("\n"),
        {
          encoding: "utf8",
          mode: 0o755,
        },
      );

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "gemini", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: built-in gemini keeps --acp for Gemini CLI 0.33.0 and newer", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-gemini-"));
    const fakeGeminiPath = path.join(fakeBinDir, "gemini");

    try {
      await fs.writeFile(
        fakeGeminiPath,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          '  echo "0.33.0-preview.11"',
          "  exit 0",
          "fi",
          'if [ "$1" = "--acp" ]; then',
          "  shift",
          `  exec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"`,
          "fi",
          'echo "unexpected gemini flag: $1" 1>&2',
          "exit 2",
          "",
        ].join("\n"),
        {
          encoding: "utf8",
          mode: 0o755,
        },
      );

      const result = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "quiet", "gemini", "exec", "echo hello"],
        homeDir,
        {
          env: {
            PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        },
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: copilot ACP unsupported binary is surfaced as actionable error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-copilot-"));
    const fakeCopilotPath = path.join(fakeBinDir, "copilot");

    try {
      await fs.writeFile(
        fakeCopilotPath,
        '#!/bin/sh\nif [ "$1" = "--help" ]; then\n  echo \'Usage: copilot [options]\'\n  exit 0\nfi\necho "error: unknown option \'$1\'" 1>&2\nexit 0\n',
        {
          encoding: "utf8",
          mode: 0o755,
        },
      );

      const result = await runCli(
        [
          "--agent",
          `${JSON.stringify(fakeCopilotPath)} --acp --stdio`,
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "new",
          "--name",
          "copilot-timeout",
        ],
        homeDir,
        { timeoutMs: 10_000 },
      );

      assert.equal(result.code, 1, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              error?: { message?: string; data?: { acpxCode?: string; detailCode?: string } };
            },
        );
      const unsupportedError = payloads.find(
        (payload) => payload.error?.data?.detailCode === "COPILOT_ACP_UNSUPPORTED",
      );
      assert(unsupportedError, result.stdout);
      assert.equal(unsupportedError.error?.data?.acpxCode, "RUNTIME");
      assert.equal(unsupportedError.error?.data?.detailCode, "COPILOT_ACP_UNSUPPORTED");
      assert.match(
        unsupportedError.error?.message ?? "",
        /Copilot CLI release that supports --acp --stdio/i,
      );
      assert.match(unsupportedError.error?.message ?? "", /Upgrade GitHub Copilot CLI/i);
    } finally {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: claude ACP session creation timeout is surfaced as actionable error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-fake-claude-acp-"));
    const fakeClaudeAcpPath = path.join(fakeBinDir, "claude-agent-acp");
    const previousTimeout = process.env.ACPX_CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS;

    try {
      await fs.writeFile(
        fakeClaudeAcpPath,
        `#!/bin/sh\nexec node ${JSON.stringify(MOCK_AGENT_PATH)} --hang-on-new-session "$@"\n`,
        {
          encoding: "utf8",
          mode: 0o755,
        },
      );
      process.env.ACPX_CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS = "100";

      const result = await runCli(
        [
          "--agent",
          JSON.stringify(fakeClaudeAcpPath),
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "new",
          "--name",
          "claude-timeout",
        ],
        homeDir,
        { timeoutMs: 10_000 },
      );

      assert.equal(result.code, 3, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              error?: { message?: string; data?: { acpxCode?: string; detailCode?: string } };
            },
        );
      const timeoutError = payloads.find(
        (payload) => payload.error?.data?.detailCode === "CLAUDE_ACP_SESSION_CREATE_TIMEOUT",
      );
      assert(timeoutError, result.stdout);
      assert.equal(timeoutError.error?.data?.acpxCode, "TIMEOUT");
      assert.equal(timeoutError.error?.data?.detailCode, "CLAUDE_ACP_SESSION_CREATE_TIMEOUT");
      assert.match(timeoutError.error?.message ?? "", /Claude ACP session creation timed out/i);
      assert.match(timeoutError.error?.message ?? "", /nonInteractivePermissions=deny/i);
      assert.match(timeoutError.error?.message ?? "", /acpx claude exec/i);
    } finally {
      if (previousTimeout == null) {
        delete process.env.ACPX_CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS;
      } else {
        process.env.ACPX_CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS = previousTimeout;
      }
      await fs.rm(fakeBinDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: non-interactive fail emits structured permission error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const writePath = path.join(cwd, "blocked.txt");

    try {
      const result = await runCli(
        [
          "--agent",
          MOCK_AGENT_COMMAND,
          "--approve-reads",
          "--non-interactive-permissions",
          "fail",
          "--cwd",
          cwd,
          "--format",
          "json",
          "exec",
          `write ${writePath} hello`,
        ],
        homeDir,
      );

      assert.equal(result.code, 5, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { jsonrpc?: string; error?: { code?: unknown } });
      assert(payloads.length > 0, "expected at least one JSON payload");
      const permissionError = payloads.find(
        (payload) => payload.jsonrpc === "2.0" && typeof payload.error?.code === "number",
      );
      assert(permissionError, `expected ACP error response in output:\n${result.stdout}`);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: permission policy emits structured escalation event", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const policyPath = path.join(cwd, "permission-policy.json");

    try {
      await fs.writeFile(policyPath, JSON.stringify({ escalate: ["execute"] }), "utf8");
      const result = await runCli(
        [
          "--agent",
          MOCK_AGENT_COMMAND,
          "--permission-policy",
          policyPath,
          "--cwd",
          cwd,
          "--format",
          "json",
          "exec",
          "permission execute Bash",
        ],
        homeDir,
      );

      assert.equal(result.code, 5, result.stderr);
      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { result?: unknown; type?: string });
      assert.equal(
        payloads.some((payload) => payload.type === "permission_escalation"),
        false,
        result.stdout,
      );
      const escalation = payloads
        .map((payload) => {
          const resultPayload =
            payload.result && typeof payload.result === "object"
              ? (payload.result as { _meta?: unknown })
              : undefined;
          const meta =
            resultPayload?._meta && typeof resultPayload._meta === "object"
              ? (resultPayload._meta as { acpx?: unknown })
              : undefined;
          const acpx =
            meta?.acpx && typeof meta.acpx === "object"
              ? (meta.acpx as { permissionEscalation?: unknown })
              : undefined;
          return acpx?.permissionEscalation as
            | { toolKind?: string; toolName?: string; toolTitle?: string }
            | undefined;
        })
        .find(Boolean);
      assert.deepEqual(
        {
          toolKind: escalation?.toolKind,
          toolName: escalation?.toolName,
          toolTitle: escalation?.toolTitle,
        },
        { toolKind: "execute", toolName: "Bash", toolTitle: "Bash" },
        result.stdout,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: json-strict suppresses runtime stderr diagnostics", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const writePath = path.join(cwd, "blocked.txt");

    try {
      const result = await runCli(
        [
          "--agent",
          MOCK_AGENT_COMMAND,
          "--approve-reads",
          "--non-interactive-permissions",
          "fail",
          "--cwd",
          cwd,
          "--format",
          "json",
          "--json-strict",
          "exec",
          `write ${writePath} hello`,
        ],
        homeDir,
      );

      assert.equal(result.code, 5);
      assert.equal(result.stderr.trim(), "");

      const payloads = result.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { jsonrpc?: string; error?: { code?: unknown } });
      assert(payloads.length > 0, "expected at least one JSON payload");
      const permissionError = payloads.find(
        (payload) => payload.jsonrpc === "2.0" && typeof payload.error?.code === "number",
      );
      assert(permissionError, `expected ACP error response in output:\n${result.stdout}`);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: json-strict exec success emits JSON-RPC lines only", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--json-strict", "exec", "echo strict-success"],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr.trim(), "");
      const payloads = parseJsonRpcOutputLines(result.stdout);
      assert(
        payloads.some((payload) => Object.hasOwn(payload, "result")),
        "expected at least one JSON-RPC result payload",
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: non-JSON agent stdout is reported only outside json-strict and quiet", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      // Adapters such as opencode with notification plugins write terminal escapes to stdout.
      const agentPath = path.join(cwd, "noisy-agent.mjs");
      await fs.writeFile(
        agentPath,
        `process.stdout.write("noisy banner\\n");\nawait import(${JSON.stringify(pathToFileURL(MOCK_AGENT_PATH).href)});\n`,
      );
      const agentArgs = ["--agent", `node ${JSON.stringify(agentPath)}`, "--cwd", cwd];
      for (const [format, reported] of [
        [["--format", "json", "--json-strict"], false],
        [["--format", "quiet"], false],
        [["--format", "text"], true],
      ] as const) {
        const result = await runCli([...agentArgs, ...format, "exec", "echo noisy-ok"], homeDir);
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /noisy-ok/);
        if (reported) {
          assert.match(result.stderr, /Failed to parse JSON message: noisy banner/);
        } else {
          assert.equal(result.stderr, "");
        }
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: json-strict exec retries without emitting stderr notices", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--json-strict",
          "--prompt-retries",
          "1",
          "exec",
          "retryable-error-once",
        ],
        homeDir,
      );

      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr.trim(), "");

      const payloads = parseJsonRpcOutputLines(result.stdout);
      const promptRequests = payloads.filter((payload) => payload.method === "session/prompt");
      assert.equal(promptRequests.length, 2, result.stdout);
      assert.equal(
        payloads.some(
          (payload) => extractAgentMessageChunkText(payload) === "recovered after retry",
        ),
        true,
        result.stdout,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: queued prompt honors per-request prompt retries on warm owner", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const warmup = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "--ttl",
          "3600",
          "prompt",
          "say exactly: warm-owner-no-retries",
        ],
        homeDir,
      );
      assert.equal(warmup.code, 0, warmup.stderr);
      assert.match(warmup.stdout, /warm-owner-no-retries/);

      const retryingPrompt = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--json-strict",
          "--prompt-retries",
          "1",
          "prompt",
          "retryable-error-once",
        ],
        homeDir,
      );
      assert.equal(retryingPrompt.code, 0, retryingPrompt.stderr);
      assert.equal(retryingPrompt.stderr.trim(), "");

      const payloads = parseJsonRpcOutputLines(retryingPrompt.stdout);
      const promptRequests = payloads.filter((payload) => payload.method === "session/prompt");
      assert.equal(promptRequests.length, 2, retryingPrompt.stdout);
      assert.equal(
        payloads.some(
          (payload) => extractAgentMessageChunkText(payload) === "recovered after retry",
        ),
        true,
        retryingPrompt.stdout,
      );
    } finally {
      await runCli([...baseAgentArgs(cwd), "--format", "json", "sessions", "close"], homeDir).catch(
        () => {},
      );
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: queued prompt without retry flag ignores warm owner startup retries", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const warmup = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "--ttl",
          "3600",
          "--prompt-retries",
          "1",
          "prompt",
          "say exactly: warm-owner-with-retries",
        ],
        homeDir,
      );
      assert.equal(warmup.code, 0, warmup.stderr);
      assert.match(warmup.stdout, /warm-owner-with-retries/);

      const noRetryPrompt = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--json-strict",
          "prompt",
          "retryable-error-once",
        ],
        homeDir,
      );
      assert.equal(noRetryPrompt.code, 1, noRetryPrompt.stderr);
      assert.equal(noRetryPrompt.stderr.trim(), "");

      const payloads = parseJsonRpcOutputLines(noRetryPrompt.stdout);
      const promptRequests = payloads.filter((payload) => payload.method === "session/prompt");
      assert.equal(promptRequests.length, 1, noRetryPrompt.stdout);
      assert.equal(
        payloads.some(
          (payload) => extractAgentMessageChunkText(payload) === "recovered after retry",
        ),
        false,
        noRetryPrompt.stdout,
      );
    } finally {
      await runCli([...baseAgentArgs(cwd), "--format", "json", "sessions", "close"], homeDir).catch(
        () => {},
      );
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: fs/read_text_file through mock agent", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const readPath = path.join(cwd, "acpx-test-read.txt");
    await fs.writeFile(readPath, "mock read content", "utf8");

    try {
      const result = await runCli([...baseExecArgs(cwd), `read ${readPath}`], homeDir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /mock read content/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: missing file reads return the ACP resource-not-found error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const readPath = path.join(cwd, "missing.txt");

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--json-strict", "exec", `read ${readPath}`],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      const messages = parseJsonRpcOutputLines(result.stdout);
      const request = messages.find((message) => message.method === "fs/read_text_file");
      assert.ok(request);
      const response = messages.find((message) => message.id === request.id && "error" in message);
      const uri = pathToFileURL(readPath).href;
      assert.deepEqual(response?.error, {
        code: -32002,
        message: `Resource not found: ${uri}`,
        data: { uri },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: --suppress-reads hides read file body in text format", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const readPath = path.join(cwd, "acpx-test-read-tools.txt");
    await fs.writeFile(readPath, "mock read content", "utf8");

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--suppress-reads", "exec", `read-tool ${readPath}`],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /\[tool\] Read/);
      assert.match(result.stdout, /\[read output suppressed\]/);
      assert.doesNotMatch(result.stdout, /mock read content/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: --suppress-reads hides read file body in json format", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const readPath = path.join(cwd, "acpx-test-read-json.txt");
    await fs.writeFile(readPath, "mock read content", "utf8");

    try {
      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "--suppress-reads", "exec", `read ${readPath}`],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      const payloads = parseJsonRpcOutputLines(result.stdout);
      const readResponse = payloads.find((payload) => {
        if (!("result" in payload)) {
          return false;
        }
        return typeof (payload.result as { content?: unknown } | undefined)?.content === "string";
      });
      assert.equal(
        (readResponse?.result as { content?: string } | undefined)?.content,
        "[read output suppressed]",
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: late post-success tool updates are rendered before prompt exits", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const result = await runCli(
        [...baseAgentArgs(cwd), "--format", "text", "prompt", "late-tool 40 follow-up"],
        homeDir,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /writing now/);
      assert.match(result.stdout, /\[tool\] LateTool/);
      assert.match(result.stdout, /follow-up/);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: fs/write_text_file through mock agent", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const writePath = path.join(cwd, "acpx-test-write.txt");

    try {
      const result = await runCli([...baseExecArgs(cwd), `write ${writePath} hello`], homeDir);
      assert.equal(result.code, 0, result.stderr);
      const content = await fs.readFile(writePath, "utf8");
      assert.equal(content, "hello");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: fs/read_text_file outside cwd is denied", async () => {
  await withTempHome(async (homeDir) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-fs-boundary-"));
    const cwd = path.join(root, "workspace");
    const insidePath = path.join(cwd, "inside.txt");
    const outsidePath = path.join(root, "outside.txt");
    const insideSentinel = "allowed inside read sentinel";
    const outsideSentinel = "forbidden outside read sentinel";

    try {
      await fs.mkdir(cwd);
      await fs.writeFile(insidePath, insideSentinel, "utf8");
      await fs.writeFile(outsidePath, outsideSentinel, "utf8");
      assert.equal(await fs.readFile(outsidePath, "utf8"), outsideSentinel);

      for (const readPath of [insidePath, outsidePath]) {
        const result = await runCli(
          [...baseAgentArgs(cwd), "--format", "json", "--json-strict", "exec", `read ${readPath}`],
          homeDir,
        );
        assert.equal(result.code, 0, result.stderr);
        const messages = parseJsonRpcOutputLines(result.stdout);
        const requestIndex = messages.findIndex(
          (message) => message.method === "fs/read_text_file",
        );
        const request = messages[requestIndex];
        assert.ok(request);
        assert.equal((request.params as { path?: unknown })?.path, readPath);
        const requestId = extractJsonRpcId(request);
        assert.notEqual(requestId, undefined);
        // Client and agent request IDs can overlap before this read request.
        const response = messages
          .slice(requestIndex + 1)
          .find(
            (message) => message.id === requestId && ("result" in message || "error" in message),
          );
        if (readPath === insidePath) {
          assert.deepEqual(response?.result, { content: insideSentinel });
        } else {
          assert.ok(!result.stdout.includes(outsideSentinel), result.stdout);
          assert.deepEqual(response?.error, {
            code: -32603,
            message: "Internal error",
            data: { details: `Path is outside allowed cwd subtree: ${path.resolve(outsidePath)}` },
          });
        }
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

test("integration: terminal lifecycle create/output/wait/release", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const result = await runCli([...baseExecArgs(cwd), "terminal echo hello"], homeDir);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /hello/);
      assert.match(result.stdout, /exit: 0/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: terminal kill leaves no orphan sleep process", async (t) => {
  await withTempHome(async (homeDir) => {
    const sleepSeconds = 4137;
    let before: Set<number>;
    try {
      before = await listSleepPids(sleepSeconds);
    } catch (error) {
      if (isProcessListUnavailable(error)) {
        t.skip("process listing unavailable");
        return;
      }
      throw error;
    }

    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const body = await observeTestOutcome(async () => {
      const result = await runCli(
        [...baseExecArgs(cwd), `kill-terminal sleep ${sleepSeconds}`],
        homeDir,
        {
          timeoutMs: 25_000,
        },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^killed terminal\r?$/m);
      const exitStatus = result.stdout.match(
        /^exit: (null|-?\d+) signal: (null|SIG[A-Z0-9]+)\r?$/m,
      );
      assert.ok(exitStatus, result.stdout);
      assert.ok(
        exitStatus[1] !== "null" || exitStatus[2] !== "null",
        "terminal kill must report a completed exit status",
      );
    });
    let processListUnavailable = false;
    const cleanup = await observeTestOutcome(async () => {
      const processes = await observeTestOutcome(async () => {
        try {
          await assertNoNewSleepProcesses(before, sleepSeconds);
        } catch (error) {
          if (body.ok && isProcessListUnavailable(error)) {
            processListUnavailable = true;
            return;
          }
          throw error;
        }
      });
      const directory = await observeTestOutcome(async () => {
        await fs.rm(cwd, { recursive: true, force: true });
      });
      unwrapTestOutcomes(processes, directory);
    });
    unwrapTestOutcomes(body, cleanup);
    if (processListUnavailable) {
      t.skip("process listing unavailable");
    }
  });
});

test("integration: prompt reuses warm queue owner and agent pid across turns", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdEvent = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      const sessionId = createdEvent.acpxRecordId;
      assert.equal(typeof sessionId, "string");
      const sessionRecordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(sessionId as string)}.json`,
      );

      const first = await runCli(
        [...baseAgentArgs(cwd), "--format", "quiet", "prompt", "echo first"],
        homeDir,
      );
      assert.equal(first.code, 0, first.stderr);
      assert.ok(first.stdout.trim().length > 0, "first quiet prompt output should not be empty");
      const firstRecord = JSON.parse(await fs.readFile(sessionRecordPath, "utf8")) as {
        pid?: number;
      };
      assert.equal(Number.isInteger(firstRecord.pid) && (firstRecord.pid ?? 0) > 0, true);

      const { lockPath } = queuePaths(homeDir, sessionId as string);
      const lockOne = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
        pid?: number;
      };
      assert.equal(typeof lockOne.pid, "number");

      const second = await runCli(
        [...baseAgentArgs(cwd), "--format", "quiet", "prompt", "echo second"],
        homeDir,
      );
      assert.equal(second.code, 0, second.stderr);
      assert.ok(second.stdout.trim().length > 0, "second quiet prompt output should not be empty");
      const secondRecord = JSON.parse(await fs.readFile(sessionRecordPath, "utf8")) as {
        pid?: number;
      };
      assert.equal(secondRecord.pid, firstRecord.pid);

      const lockTwo = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
        pid?: number;
      };
      assert.equal(lockTwo.pid, lockOne.pid);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
      if (typeof lockTwo.pid !== "number") {
        throw new Error("queue owner lock missing pid");
      }
      assert.equal(await waitForPidExit(lockTwo.pid, 5_000), true);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const fails of [false, true]) {
  test(`integration helper native: HOME cleanup retires warm processes after ${fails ? "failure" : "success"}`, async (t) => {
    await withTempHome(async (sentinelHome) => {
      const sentinel = await startWarmFixtureSession(sentinelHome);
      let fixtureHome: string | undefined;
      let fixture: Awaited<ReturnType<typeof startWarmFixtureSession>> | undefined;
      let checkedRemoval = false;
      const bodyError = new Error("synthetic fixture body failure");
      const originalRm = fs.rm;
      const hook = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
        if (args[0] === fixtureHome && fixture) {
          // Check at the deletion boundary. On the unchanged fixture this throws
          // before rm, preserving the exact lease for the proof's rescue cleanup.
          for (const witness of [fixture.owner, fixture.agent]) {
            assert.equal(await observeProcessIncarnation(witness.pid, witness.identity), "gone");
          }
          checkedRemoval = true;
        }
        await originalRm(...args);
      });
      const body = await observeTestOutcome(async () => {
        const result = await observeTestOutcome(() =>
          withTempHome(async (homeDir) => {
            fixtureHome = homeDir;
            fixture = await startWarmFixtureSession(homeDir);
            const second = await runCli(
              [...baseAgentArgs(homeDir), "prompt", "echo second"],
              homeDir,
            );
            assert.equal(second.code, 0, second.stderr);
            assert.equal(
              (await readQueueOwnerLock(homeDir, fixture.sessionId)).pid,
              fixture.owner.pid,
            );
            const record = JSON.parse(
              await fs.readFile(
                path.join(homeDir, ".acpx", "sessions", `${fixture.sessionId}.json`),
                "utf8",
              ),
            ) as { pid: number };
            assert.equal(record.pid, fixture.agent.pid, "the body must retain the warm agent");
            if (fails) {
              throw bodyError;
            }
          }),
        );
        if (fails) {
          assert.equal(result.ok, false);
          if (!result.ok) {
            assert.equal(result.error, bodyError);
          }
        } else if (!result.ok) {
          throw result.error;
        }
        assert.equal(checkedRemoval, true);
        for (const witness of [sentinel.owner, sentinel.agent]) {
          assert.equal(await observeProcessIncarnation(witness.pid, witness.identity), "matching");
        }
      });
      hook.mock.restore();
      const cleanup = await observeTestOutcome(async () => {
        const fixtureCleanup = await observeTestOutcome(async () => {
          if (fixtureHome && fsSync.existsSync(fixtureHome)) {
            const result = await runCliWithEntry(QUEUE_CLEANUP_PATH, [], fixtureHome, {
              timeoutMs: 30_000,
            });
            assert.equal(result.code, 0, result.stderr);
            await fs.rm(fixtureHome, { recursive: true, force: true });
          }
        });
        // Rescue both homes independently of the helper under test, including
        // when the fixture rescue fails on the unchanged teardown.
        const sentinelCleanup = await observeTestOutcome(async () => {
          const result = await runCliWithEntry(QUEUE_CLEANUP_PATH, [], sentinelHome, {
            timeoutMs: 30_000,
          });
          assert.equal(result.code, 0, result.stderr);
        });
        unwrapTestOutcomes(fixtureCleanup, sentinelCleanup);
      });
      unwrapTestOutcomes(body, cleanup);
    });
  });
}

test("integration helper native: failed queue retirement retains HOME and body failure", async () => {
  let fixtureHome: string | undefined;
  const bodyError = new Error("synthetic fixture body failure");
  try {
    await assert.rejects(
      withTempHome(async (homeDir) => {
        fixtureHome = homeDir;
        const { lockPath } = queuePaths(homeDir, "invalid-fixture-owner");
        await fs.mkdir(path.dirname(lockPath), { recursive: true });
        await fs.writeFile(lockPath, JSON.stringify({ sessionId: "invalid-fixture-owner" }));
        throw bodyError;
      }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], bodyError);
        assert.match(String(error.errors[1]), /Queue cleanup failed; retained HOME/);
        assert.ok(fixtureHome && fsSync.existsSync(fixtureHome));
        return true;
      },
    );
  } finally {
    if (fixtureHome) {
      // This fixture contains an invalid synthetic lease and never starts a process.
      await fs.rm(fixtureHome, { recursive: true, force: true });
    }
  }
});

test("integration: warm queue owner does not retain per-request permission policy", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const first = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--policy",
          '{"escalate":["execute"]}',
          "--format",
          "quiet",
          "--ttl",
          "5",
          "prompt",
          "permission execute Bash",
        ],
        homeDir,
      );
      assert.equal(first.code, 5, first.stderr);
      assert.match(first.stdout, /permission selected:reject/);

      const second = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "--ttl",
          "5",
          "prompt",
          "permission execute Bash",
        ],
        homeDir,
      );
      assert.equal(second.code, 0, second.stderr);
      assert.match(second.stdout, /permission selected:allow/);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: config agent command with flags is split correctly and stores protocol version", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        `${JSON.stringify(
          {
            agents: {
              codex: {
                command: `node ${JSON.stringify(MOCK_AGENT_PATH)} --supports-load-session`,
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const created = await runCli(
        ["--approve-all", "--cwd", cwd, "--format", "json", "codex", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      const sessionId = createdPayload.acpxRecordId;
      assert.equal(typeof sessionId, "string");

      const storedRecordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(sessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
        protocol_version?: unknown;
      };
      assert.equal(storedRecord.protocol_version, 1);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: prompt recovers when loadSession fails on empty session without emitting load error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const flakyLoadAgentCommand = `${MOCK_AGENT_COMMAND} --load-session-fails-on-empty`;

    try {
      const created = await runCli(
        [
          "--agent",
          flakyLoadAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdEvent = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
        acpxSessionId?: string;
      };
      const originalSessionId = createdEvent.acpxRecordId;
      const originalAcpSessionId = createdEvent.acpxSessionId;
      assert.equal(typeof originalSessionId, "string");
      assert.equal(typeof originalAcpSessionId, "string");

      const prompt = await runCli(
        [
          "--agent",
          flakyLoadAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "prompt",
          "echo recovered",
        ],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);

      const payloads = prompt.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { jsonrpc?: string; result?: { stopReason?: string } });
      assert.equal(
        payloads.some((payload) => Object.hasOwn(payload, "error")),
        false,
        prompt.stdout,
      );
      assert.equal(
        payloads.some((payload) => payload.result?.stopReason === "end_turn"),
        true,
        prompt.stdout,
      );

      const storedRecordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(originalSessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
        acp_session_id?: string;
        messages?: unknown[];
      };

      assert.notEqual(storedRecord.acp_session_id, originalAcpSessionId);
      const messages = Array.isArray(storedRecord.messages) ? storedRecord.messages : [];
      assert.equal(
        messages.some(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            "Agent" in (message as Record<string, unknown>),
        ),
        true,
      );

      const closed = await runCli(
        [
          "--agent",
          flakyLoadAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "close",
        ],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const command of ["prompt", "exec"]) {
  for (const prompt of ["partial-retryable-error", "late-retryable-error"]) {
    test(`integration: ${command} stops retries after ${prompt}`, async () => {
      await withTempHome(async (homeDir) => {
        const cwd = path.join(homeDir, "workspace");
        await fs.mkdir(cwd);
        try {
          if (command === "prompt") {
            const created = await runCli([...baseAgentArgs(cwd), "sessions", "new"], homeDir);
            assert.equal(created.code, 0, created.stderr);
          }
          const result = await runCli(
            [...baseAgentArgs(cwd), "--format", "json", "--prompt-retries", "1", command, prompt],
            homeDir,
          );
          assert.equal(result.code, 1, result.stderr);
          assert.equal(
            result.stderr.includes("retrying in"),
            command === "exec" && prompt === "late-retryable-error",
            result.stderr,
          );
          const payloads = parseJsonRpcOutputLines(result.stdout);
          const errorIndex = payloads.findIndex((payload) => Object.hasOwn(payload, "error"));
          const updateIndex = payloads.findIndex(
            (payload) => extractAgentMessageChunkText(payload) === "partial update",
          );
          assert.ok(errorIndex >= 0, result.stdout);
          assert.equal(updateIndex > errorIndex, prompt === "late-retryable-error", result.stdout);
          assert.equal(
            payloads.filter((payload) => payload.method === "session/prompt").length,
            1,
            result.stdout,
          );
          assert.equal(
            payloads.filter((payload) => extractAgentMessageChunkText(payload) === "partial update")
              .length,
            1,
            result.stdout,
          );
        } finally {
          if (command === "prompt") {
            await runCli([...baseAgentArgs(cwd), "sessions", "close"], homeDir);
          }
        }
      });
    });
  }
}

for (const command of ["exec", "prompt"] as const) {
  const prompt = "partial-retryable-error";
  test(`integration: quiet ${command} preserves text after ${prompt}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      await fs.mkdir(cwd);
      let warmText = "";
      try {
        if (command === "prompt") {
          const created = await runCli([...baseAgentArgs(cwd), "sessions", "new"], homeDir);
          assert.equal(created.code, 0, created.stderr);
          const warm = await runCli(
            [...baseAgentArgs(cwd), "--format", "quiet", "prompt", "echo warm"],
            homeDir,
          );
          assert.equal(warm.code, 0, warm.stderr);
          assert.match(warm.stdout, /warm/);
          warmText = warm.stdout;
        }
        const result = await runCli(
          [...baseAgentArgs(cwd), "--format", "quiet", "--prompt-retries", "0", command, prompt],
          homeDir,
        );
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.stdout, "partial update\n");
        const detail = command === "prompt" ? " QUEUE_RUNTIME_PROMPT_FAILED" : "";
        assert.equal(result.stderr, `[acpx] error: RUNTIME${detail} Internal error\n`);
        if (command === "prompt") {
          const closed = await runCli([...baseAgentArgs(cwd), "sessions", "close"], homeDir);
          assert.equal(closed.code, 0, closed.stderr);
          const replay = await runCli(
            [...baseAgentArgs(cwd), "--format", "quiet", "sessions", "watch"],
            homeDir,
          );
          assert.equal(replay.code, 0, replay.stderr);
          assert.equal(replay.stdout, `${warmText}partial update\n`);
          assert.equal(replay.stderr, "");
        }
      } finally {
        if (command === "prompt") {
          await runCli([...baseAgentArgs(cwd), "sessions", "close"], homeDir);
        }
      }
    });
  });
}

test("integration: prompt recovers when loadSession returns not found without emitting load error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const notFoundLoadAgentCommand = `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-not-found`;

    try {
      const created = await runCli(
        [
          "--agent",
          notFoundLoadAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "sessions",
          "new",
        ],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdEvent = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
        acpxSessionId?: string;
      };
      const originalSessionId = createdEvent.acpxRecordId;
      const originalAcpSessionId = createdEvent.acpxSessionId;
      assert.equal(typeof originalSessionId, "string");
      assert.equal(typeof originalAcpSessionId, "string");

      const prompt = await runCli(
        [
          "--agent",
          notFoundLoadAgentCommand,
          "--approve-all",
          "--cwd",
          cwd,
          "--format",
          "json",
          "prompt",
          "echo recovered",
        ],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);

      const payloads = prompt.stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { jsonrpc?: string; result?: { stopReason?: string } });

      assert.equal(
        payloads.some((payload) => Object.hasOwn(payload, "error")),
        false,
        prompt.stdout,
      );
      assert.equal(
        payloads.some((payload) => payload.result?.stopReason === "end_turn"),
        true,
        prompt.stdout,
      );

      const storedRecordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(originalSessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(storedRecordPath, "utf8")) as {
        acp_session_id?: string;
      };
      assert.notEqual(storedRecord.acp_session_id, originalAcpSessionId);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: load replay session/update notifications are suppressed from output and event log", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    const replayText = "replay-load-chunk";
    const freshText = "fresh-after-load";
    const replayLoadAgentCommand =
      `${MOCK_AGENT_COMMAND} --supports-load-session ` +
      `--replay-load-session-updates --load-replay-text ${replayText}`;
    const replayAgentArgs = ["--agent", replayLoadAgentCommand, "--approve-all", "--cwd", cwd];
    let sessionId: string | undefined;

    try {
      const created = await runCli(
        [...replayAgentArgs, "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      sessionId = createdPayload.acpxRecordId;
      assert.equal(typeof sessionId, "string");

      const prompt = await runCli(
        [...replayAgentArgs, "--format", "json", "prompt", `echo ${freshText}`],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);

      const outputMessages = parseJsonRpcOutputLines(prompt.stdout);
      const outputChunkTexts = new Set(
        outputMessages
          .map((message) => extractAgentMessageChunkText(message))
          .filter((text): text is string => typeof text === "string"),
      );

      assert.equal(outputChunkTexts.has(replayText), false, prompt.stdout);
      assert.equal(outputChunkTexts.has(freshText), true, prompt.stdout);

      const loadRequest = outputMessages.find((message) => {
        return message.method === "session/load" && extractJsonRpcId(message) !== undefined;
      });
      assert(loadRequest, `expected session/load request in output:\n${prompt.stdout}`);

      const loadRequestId = extractJsonRpcId(loadRequest);
      assert.notEqual(loadRequestId, undefined);
      assert.equal(
        outputMessages.some(
          (message) =>
            extractJsonRpcId(message) === loadRequestId && Object.hasOwn(message, "result"),
        ),
        true,
        prompt.stdout,
      );

      const recordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(sessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(recordPath, "utf8")) as {
        event_log?: {
          active_path?: string;
        };
      };
      const activeEventPath = storedRecord.event_log?.active_path;
      assert.equal(typeof activeEventPath, "string");

      const eventLog = await fs.readFile(activeEventPath as string, "utf8");
      const eventMessages = eventLog
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const eventChunkTexts = new Set(
        eventMessages
          .map((message) => extractAgentMessageChunkText(message))
          .filter((text): text is string => typeof text === "string"),
      );

      assert.equal(eventChunkTexts.has(replayText), false, eventLog);
      assert.equal(eventChunkTexts.has(freshText), true, eventLog);
    } finally {
      if (sessionId) {
        const lock = await readQueueOwnerLock(homeDir, sessionId).catch(() => undefined);
        await runCli([...replayAgentArgs, "--format", "json", "sessions", "close"], homeDir);
        if (lock) {
          await waitForPidExit(lock.pid, 5_000);
        }
      }
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: cancel yields cancelled stopReason without queue error", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
    let sessionId: string | undefined;

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      sessionId = createdPayload.acpxRecordId;
      assert.equal(typeof sessionId, "string");

      const promptChild = spawn(
        process.execPath,
        [
          CLI_PATH,
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "prompt",
          "stream-sleep 5000 cancellation-ready",
        ],
        {
          env: {
            ...process.env,
            HOME: homeDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      try {
        let markReady!: () => void;
        const ready = new Promise<void>((resolve) => {
          markReady = resolve;
        });
        const doneEventPromise = waitForPromptCompletion(promptChild, 20_000, "prompt", (event) => {
          if (extractAgentMessageChunkText(event) === "cancellation-ready") {
            markReady();
          }
        });
        await Promise.race([
          ready,
          doneEventPromise.then(() => {
            throw new Error("Prompt finished before readiness");
          }),
        ]);

        const cancelResult = await runCli(
          [...baseAgentArgs(cwd), "--format", "json", "cancel"],
          homeDir,
        );
        assert.equal(cancelResult.code, 0, cancelResult.stderr);
        const payload = JSON.parse(cancelResult.stdout.trim()) as {
          action?: string;
          cancelled?: boolean;
        };
        assert.equal(payload.action, "cancel_result");
        assert.equal(payload.cancelled, true, "cancel command must reach the admitted prompt");

        const promptResult = await doneEventPromise;
        assert.equal(
          promptResult.events.some((event) => event.result?.stopReason === "cancelled"),
          true,
          promptResult.stdout,
        );
        assert.equal(
          promptResult.events.some((event) => Object.hasOwn(event, "error")),
          false,
          promptResult.stdout,
        );
      } finally {
        await stopChildProcess(promptChild, 5_000, "prompt");
        if (sessionId) {
          const lock = await readQueueOwnerLock(homeDir, sessionId).catch(() => undefined);
          await runCli([...baseAgentArgs(cwd), "--format", "json", "sessions", "close"], homeDir);
          if (lock) {
            await waitForPidExit(lock.pid, 5_000);
          }
        }
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const advertised of [true, false]) {
  test(`integration: steer ${advertised ? "injects into the running turn of an agent advertising _session/steering" : "sends nothing to an agent without _session/steering"}`, async () => {
    await withTempHome(async (homeDir) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));
      const agentArgs = [
        "--agent",
        advertised ? `${MOCK_AGENT_COMMAND} --advertise-steering` : MOCK_AGENT_COMMAND,
        "--approve-all",
        "--cwd",
        cwd,
        "--format",
        "json",
      ];
      let sessionId: string | undefined;
      try {
        const created = await runCli([...agentArgs, "sessions", "new"], homeDir);
        assert.equal(created.code, 0, created.stderr);
        sessionId = (JSON.parse(created.stdout.trim()) as { acpxRecordId: string }).acpxRecordId;

        const idle = await runCli([...agentArgs, "steer", "too early"], homeDir);
        assert.equal(idle.code, 1, idle.stdout);
        assert.match(idle.stdout, /ACP_TURN_NOT_ACTIVE/);

        const promptChild = spawn(
          process.execPath,
          [CLI_PATH, ...agentArgs, "prompt", "wait-steer 5000"],
          { env: { ...process.env, HOME: homeDir }, stdio: ["ignore", "pipe", "pipe"] },
        );
        try {
          let markReady!: () => void;
          const ready = new Promise<void>((resolve) => {
            markReady = resolve;
          });
          const done = waitForPromptCompletion(promptChild, 20_000, "prompt", (event) => {
            if (extractAgentMessageChunkText(event) === "waiting for steer") {
              markReady();
            }
          });
          await Promise.race([
            ready,
            done.then(() => {
              throw new Error("Prompt finished before it waited for steering");
            }),
          ]);

          const steer = await runCli([...agentArgs, "steer", "go", "left"], homeDir);
          const reply = (await done).events
            .map((event) => extractAgentMessageChunkText(event) ?? "")
            .join("");
          const record = await fs.readFile(
            path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`),
            "utf8",
          );
          if (advertised) {
            assert.equal(steer.code, 0, steer.stdout);
            assert.deepEqual(JSON.parse(steer.stdout.trim()), {
              action: "steer_result",
              acpxRecordId: sessionId,
              steered: true,
            });
            assert.match(reply, /steered: go left/);
            const messages = parseSessionRecord(JSON.parse(record))?.messages ?? [];
            const userTexts = messages.flatMap((message) =>
              typeof message === "object" && "User" in message
                ? [JSON.stringify(message.User.content)]
                : [],
            );
            assert.equal(
              userTexts.some((text) => text.includes("go left")),
              true,
              "steering text is saved as a user message",
            );
          } else {
            assert.equal(steer.code, 1, steer.stdout);
            assert.match(steer.stdout, /ACP_STEERING_UNSUPPORTED/);
            assert.match(reply, /no steer/);
            assert.doesNotMatch(record, /go left/);
          }
        } finally {
          await stopChildProcess(promptChild, 5_000, "prompt");
        }
      } finally {
        if (sessionId) {
          const lock = await readQueueOwnerLock(homeDir, sessionId).catch(() => undefined);
          await runCli([...agentArgs, "sessions", "close"], homeDir);
          if (lock) {
            await waitForPidExit(lock.pid, 5_000);
          }
        }
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  });
}

for (const mode of ["queued-pid", "active-group"] as const) {
  test(
    `integration: foreground SIGINT targets only its own request (${mode})`,
    {
      skip: process.platform === "win32" ? "POSIX signal delivery" : false,
    },
    async () => {
      await withTempHome(async (homeDir) => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-foreground-signal-"));
        const requestLog = path.join(homeDir, "requests.jsonl");
        const args = ["--agent", LOAD_CAPABLE_MOCK_AGENT_COMMAND, "--cwd", cwd, "--format", "json"];
        const env = { ...process.env, HOME: homeDir, ACPX_TEST_REQUEST_LOG: requestLog };
        const children: ReturnType<typeof spawn>[] = [];
        let sessionId: string | undefined;
        const requests = async () =>
          (await fs.readFile(requestLog, "utf8"))
            .trim()
            .split("\n")
            .map(
              (line) =>
                JSON.parse(line) as { method?: string; params?: { prompt?: { text?: string }[] } },
            );
        const start = (prompt: string) => {
          const child = spawn(
            process.execPath,
            [CLI_PATH, ...args, "prompt", "-s", "signal", prompt],
            {
              env,
              detached: true,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          children.push(child);
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (data: Buffer) => {
            stdout += data.toString();
          });
          child.stderr.on("data", (data: Buffer) => {
            stderr += data.toString();
          });
          const done = new Promise<CliRunResult>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
          });
          void done.catch(() => {});
          return { child, done, stdout: () => stdout };
        };
        try {
          const created = await runCli([...args, "sessions", "new", "--name", "signal"], homeDir, {
            env,
          });
          assert.equal(created.code, 0, created.stderr);
          sessionId = (JSON.parse(created.stdout.trim()) as { acpxRecordId: string }).acpxRecordId;
          const primary = start("stream-sleep 60000 foreground-ready");
          await waitFor(
            async () => (primary.stdout().includes("foreground-ready") ? true : null),
            15_000,
          );
          const target = mode === "queued-pid" ? start("echo should-not-run") : primary;
          if (mode === "queued-pid") {
            const lockPath = queueOwnerLockPath(homeDir, sessionId);
            await waitFor(async () => {
              const lease = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
                queueDepth: number;
              };
              return lease.queueDepth === 1 ? true : null;
            }, 15_000);
          }
          assert.ok(target.child.pid);
          process.kill(mode === "active-group" ? -target.child.pid : target.child.pid, "SIGINT");
          const interrupted = await withTimeout(target.done, 10_000);
          assert.equal(interrupted.code, 130, interrupted.stderr);
          assert.equal(interrupted.signal, null);
          const cancels = (await requests()).filter((r) => r.method === "session/cancel");
          assert.equal(cancels.length, mode === "queued-pid" ? 0 : 1);
          if (mode === "queued-pid") {
            assert.equal(primary.child.exitCode, null, "other client's active turn must survive");
            const cancelled = await runCli([...args, "cancel", "-s", "signal"], homeDir, { env });
            assert.equal(cancelled.code, 0, cancelled.stderr);
            assert.equal((await withTimeout(primary.done, 10_000)).code, 0);
          }
          const successor = await runCli(
            [...args, "prompt", "-s", "signal", "echo successor"],
            homeDir,
            { env },
          );
          assert.equal(successor.code, 0, successor.stderr);
          assert.match(successor.stdout, /successor/);
          assert.equal(
            (await requests()).some(
              (r) =>
                r.method === "session/prompt" &&
                r.params?.prompt?.some((block) => block.text === "echo should-not-run"),
            ),
            false,
          );
        } finally {
          for (const child of children) {
            await stopChildProcess(child, 5_000, "foreground fixture");
          }
          if (sessionId) {
            const lock = await readQueueOwnerLock(homeDir, sessionId).catch(() => undefined);
            const closed = await runCli([...args, "sessions", "close", "signal"], homeDir, { env });
            assert.equal(closed.code, 0, closed.stderr);
            if (lock) {
              assert.equal(await waitForPidExit(lock.pid, 5_000), true);
            }
          }
          await fs.rm(cwd, { recursive: true, force: true });
        }
      });
    },
  );
}

test("integration: prompt exits after done while detached owner stays warm", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
        acpx_record_id?: string;
        acpSessionId?: string;
        acp_session_id?: string;
        sessionId?: string;
        session_id?: string;
      };
      const sessionId =
        createdPayload.acpxRecordId ??
        createdPayload.acpx_record_id ??
        createdPayload.acpSessionId ??
        createdPayload.acp_session_id ??
        createdPayload.sessionId ??
        createdPayload.session_id;
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error(`missing session id in sessions new output: `);
      }

      const firstPromptStartedAt = Date.now();
      const firstPrompt = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "--ttl",
          "3600",
          "prompt",
          "say exactly: warm-owner-ready",
        ],
        homeDir,
      );
      const firstPromptDurationMs = Date.now() - firstPromptStartedAt;
      assert.equal(firstPrompt.code, 0, firstPrompt.stderr);
      assert.match(firstPrompt.stdout, /warm-owner-ready/);
      assert.equal(
        firstPromptDurationMs < 8_000,
        true,
        `expected prompt to return quickly, got ${firstPromptDurationMs}ms`,
      );

      const lock = await readQueueOwnerLock(homeDir, sessionId);
      assert.equal(Number.isInteger(lock.pid) && lock.pid > 0, true);
      assert.equal(isPidAlive(lock.pid), true);

      const secondPrompt = await runCli(
        [...baseAgentArgs(cwd), "--format", "quiet", "prompt", "say exactly: second-turn"],
        homeDir,
      );
      assert.equal(secondPrompt.code, 0, secondPrompt.stderr);
      assert.match(secondPrompt.stdout, /second-turn/);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);

      assert.equal(await waitForPidExit(lock.pid, 5_000), true);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: prompt --expect-record rejects a replaced named record before submission", async () => {
  await withTempHome(async (homeDir) => {
    const harness = await configuredHarnessInvocation(homeDir, [
      process.execPath,
      MOCK_AGENT_PATH,
      "--supports-load-session",
    ]);
    const requestLog = path.join(homeDir, "requests.jsonl");
    const cli = (format: string, ...args: string[]) =>
      runCli(["--cwd", homeDir, "--format", format, ...harness, ...args], homeDir, {
        env: { ACPX_TEST_REQUEST_LOG: requestLog },
      });
    const create = async () => {
      const result = await cli("json", "sessions", "new", "--name", "shared");
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout) as { acpxRecordId: string; acpxSessionId: string };
    };
    const first = await create();
    const current = await create();
    assert.notEqual(first.acpxRecordId, current.acpxRecordId);
    const before = await fs.readFile(requestLog, "utf8");
    for (const id of [first.acpxRecordId, current.acpxSessionId, current.acpxRecordId.slice(-8)]) {
      const stale = await cli(
        "json",
        "prompt",
        "-s",
        "shared",
        "--expect-record",
        id,
        "--no-wait",
        "stale",
      );
      assert.equal(stale.code, 4, stale.stderr);
      assert.equal(JSON.parse(stale.stdout).error.data.detailCode, "SESSION_RECORD_MISMATCH");
    }
    assert.equal(await fs.readFile(requestLog, "utf8"), before);
    await assert.rejects(fs.stat(queuePaths(homeDir, current.acpxRecordId).lockPath), {
      code: "ENOENT",
    });
    const matched = await cli(
      "quiet",
      "prompt",
      "-s",
      "shared",
      "--expect-record",
      current.acpxRecordId,
      "say exactly: matched",
    );
    assert.equal(matched.code, 0, matched.stderr);
    assert.match(matched.stdout, /matched/);
    const prompts = (await fs.readFile(requestLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: { sessionId?: string } })
      .filter((entry) => entry.method === "session/prompt");
    assert.deepEqual(
      prompts.map((entry) => entry.params?.sessionId),
      [current.acpxSessionId],
    );
  });
});

test("integration: prompt --no-wait is processed by the detached queue owner", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const queued = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--ttl",
          "5",
          "prompt",
          "--no-wait",
          "say exactly: no-wait-done",
        ],
        homeDir,
      );
      assert.equal(queued.code, 0, queued.stderr);
      const queuedPayload = JSON.parse(queued.stdout.trim()) as {
        action?: string;
        acpxRecordId?: string;
      };
      assert.equal(queuedPayload.action, "prompt_queued");

      await waitFor(async () => {
        const history = await runCli(
          [...baseAgentArgs(cwd), "--format", "quiet", "sessions", "read"],
          homeDir,
        );
        assert.equal(history.code, 0, history.stderr);
        return history.stdout.includes("no-wait-done") ? history.stdout : null;
      }, 5_000);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: sessions history shows in-flight prompt after prompt starts", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(homeDir, "cwd-"));

    const created = await runCli(
      [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);

    const promptChild = spawn(
      process.execPath,
      [CLI_PATH, ...baseAgentArgs(cwd), "--format", "quiet", "prompt", "sleep 1500"],
      {
        env: {
          ...process.env,
          HOME: homeDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const promptClosed = new Promise<void>((resolve) => {
      promptChild.once("close", () => resolve());
    });

    await withObservedChild(promptChild, homeDir, async (waitForClose) => {
      const history = await waitFor(async () => {
        const result = await runCli(
          [...baseAgentArgs(cwd), "--format", "quiet", "sessions", "history"],
          homeDir,
        );
        assert.equal(result.code, 0, result.stderr);
        return result.stdout.includes("sleep 1500") ? result.stdout : null;
      }, 5_000);

      assert.match(history, /sleep 1500/);
      assert.doesNotMatch(history, /No history/);

      // Exercise delayed consumption after the real child and its pipes have closed.
      await withinCliDeadline(
        15_000,
        () => new Error("History prompt did not close"),
        () => promptClosed,
      );
      const promptResult = await waitForClose();
      assert.equal(promptResult.code, 0, promptResult.stderr);
      assert.match(promptResult.stdout, /slept 1500ms/);
    });
  });
});

test("integration: sessions read shows assistant updates before the prompt finishes", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(homeDir, "cwd-"));
    const releaseFile = path.join(homeDir, "release-prompt");

    const created = await runCli(
      [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);

    const promptChild = spawn(
      process.execPath,
      [
        CLI_PATH,
        ...baseAgentArgs(cwd),
        "--format",
        "quiet",
        "prompt",
        `stream-wait-file ${releaseFile}`,
      ],
      {
        env: {
          ...process.env,
          HOME: homeDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await withObservedChild(promptChild, homeDir, async (waitForClose) => {
      const observation = await observeTestOutcome(async () => {
        const history = await waitFor(async () => {
          const result = await runCli(
            [...baseAgentArgs(cwd), "--format", "json", "sessions", "read"],
            homeDir,
          );
          assert.equal(result.code, 0, result.stderr);
          const payload = JSON.parse(result.stdout.trim()) as {
            entries?: Array<{ role?: string; textPreview?: string }>;
          };
          const assistantEntry = payload.entries?.find(
            (entry) => entry.role === "assistant" && entry.textPreview?.includes("flow-held"),
          );
          return assistantEntry ? result.stdout : null;
        }, 5_000);

        assert.equal(promptChild.exitCode, null, "prompt should still be running");
        assert.match(history, /flow-held/);
        assert.doesNotMatch(history, /stream-wait-file done/);
      });
      const completion = await observeTestOutcome(async () => {
        // Join after failed observation so the detached owner consumes release before HOME removal.
        await fs.writeFile(releaseFile, "release");
        const promptResult = await waitForClose();
        assert.equal(promptResult.code, 0, promptResult.stderr);
        assert.match(promptResult.stdout, /stream-wait-file done: flow-held/);
      });
      if (!completion.ok) {
        retainedCliHomes.add(homeDir);
      }
      unwrapTestOutcomes(observation, completion);
    });
  });
});

test("integration: --no-wait stdin prompt checkpoints live assistant updates", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);

      const queued = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "json",
          "--ttl",
          "5",
          "prompt",
          "--no-wait",
          "--file",
          "-",
        ],
        homeDir,
        {
          stdin: "stream-sleep 5000 background-live-update",
        },
      );
      assert.equal(queued.code, 0, queued.stderr);
      const queuedPayload = JSON.parse(queued.stdout.trim()) as {
        action?: string;
      };
      assert.equal(queuedPayload.action, "prompt_queued");

      const history = await waitFor(async () => {
        const result = await runCli(
          [...baseAgentArgs(cwd), "--format", "json", "sessions", "read"],
          homeDir,
        );
        assert.equal(result.code, 0, result.stderr);
        const payload = JSON.parse(result.stdout.trim()) as {
          entries?: Array<{ role?: string; textPreview?: string }>;
        };
        const assistantEntry = payload.entries?.find(
          (entry) =>
            entry.role === "assistant" && entry.textPreview?.includes("background-live-update"),
        );
        return assistantEntry ? result.stdout : null;
      }, 5_000);

      assert.match(history, /background-live-update/);
      assert.doesNotMatch(history, /stream-sleep done/);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("integration: sessions close stays closed after live checkpoints", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(homeDir, "cwd-"));

    const created = await runCli(
      [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
      homeDir,
    );
    assert.equal(created.code, 0, created.stderr);
    const createdPayload = JSON.parse(created.stdout.trim()) as {
      acpxRecordId?: string;
    };
    const sessionId = createdPayload.acpxRecordId;
    assert.equal(typeof sessionId, "string");

    const promptChild = spawn(
      process.execPath,
      [
        CLI_PATH,
        ...baseAgentArgs(cwd),
        "--format",
        "quiet",
        "prompt",
        "stream-sleep 5000 close-live-update",
      ],
      {
        env: {
          ...process.env,
          HOME: homeDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await withObservedChild(promptChild, homeDir, async (waitForClose) => {
      await waitFor(async () => {
        const result = await runCli(
          [...baseAgentArgs(cwd), "--format", "json", "sessions", "read"],
          homeDir,
        );
        assert.equal(result.code, 0, result.stderr);
        const payload = JSON.parse(result.stdout.trim()) as {
          entries?: Array<{ role?: string; textPreview?: string }>;
        };
        const assistantEntry = payload.entries?.find(
          (entry) => entry.role === "assistant" && entry.textPreview?.includes("close-live-update"),
        );
        return assistantEntry ? true : null;
      }, 5_000);

      const closed = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "close"],
        homeDir,
      );
      assert.equal(closed.code, 0, closed.stderr);
      await waitForClose();

      const recordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(sessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(recordPath, "utf8")) as {
        closed?: boolean;
        closed_at?: string;
      };
      assert.equal(storedRecord.closed, true);
      assert.equal(typeof storedRecord.closed_at, "string");
    });
  });
});

test("integration: session remains resumable after queue owner exits and agent has exited", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-cwd-"));

    try {
      // 1. Create a persistent session
      const created = await runCli(
        [...baseAgentArgs(cwd), "--format", "json", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stderr);
      const createdPayload = JSON.parse(created.stdout.trim()) as {
        acpxRecordId?: string;
      };
      const sessionId = createdPayload.acpxRecordId;
      assert.equal(typeof sessionId, "string");

      // 2. Use a positive sub-millisecond TTL. It must floor to 1 ms rather than
      //    round to the zero sentinel, which would keep the owner alive forever.
      const prompt = await runCli(
        [
          ...baseAgentArgs(cwd),
          "--format",
          "quiet",
          "--ttl",
          "0.0001",
          "prompt",
          "echo oneshot-done",
        ],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);
      assert.match(prompt.stdout, /oneshot-done/);

      // 3. Wait for the queue owner to exit after its 1 ms floored TTL.
      const { lockPath } = queuePaths(homeDir, sessionId as string);
      let ownerPid: number | undefined;
      try {
        const lockPayload = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
          pid?: number;
        };
        ownerPid = lockPayload.pid;
      } catch {
        // lock file may already be gone
      }

      if (typeof ownerPid === "number") {
        assert.equal(await waitForPidExit(ownerPid, 10_000), true, "queue owner did not exit");
      }

      // Give a moment for final writes
      await sleep(500);

      // 4. Read the session record from disk
      const recordPath = path.join(
        homeDir,
        ".acpx",
        "sessions",
        `${encodeURIComponent(sessionId as string)}.json`,
      );
      const storedRecord = JSON.parse(await fs.readFile(recordPath, "utf8")) as {
        closed?: boolean;
        closed_at?: string;
        last_agent_exit_at?: string;
        last_agent_exit_code?: number | null;
      };

      // 5. Routine queue-owner shutdown must not permanently close
      //    a resumable persistent session.
      assert.equal(
        storedRecord.last_agent_exit_at != null,
        true,
        "expected last_agent_exit_at to be set (agent has exited)",
      );

      assert.equal(
        storedRecord.closed,
        false,
        "session should remain resumable after queue owner shutdown",
      );

      assert.equal(
        storedRecord.closed_at,
        undefined,
        "closed_at should remain unset for resumable sessions",
      );
    } finally {
      // Clean up: close session if it's still around
      await runCli([...baseAgentArgs(cwd), "--format", "json", "sessions", "close"], homeDir).catch(
        () => {},
      );
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

for (const format of ["text", "quiet", "json"]) {
  test(`integration: exec reports an agent disconnect in ${format} output`, async () => {
    await withTempHome(async (homeDir) => {
      const result = await runCli(
        [...baseAgentArgs(homeDir), "--format", format, "exec", "disconnect-after-output"],
        homeDir,
      );
      assert.equal(result.code, 1);
      assert.match(result.stdout, /partial /);
      assert.match(`${result.stdout}\n${result.stderr}`, /ACP agent disconnected during request/);
      assert.equal(
        (`${result.stdout}\n${result.stderr}`.match(/ACP agent disconnected during request/g) ?? [])
          .length,
        1,
      );
    });
  });
}

test("integration: status reports a session whose agent crashed mid-turn as dead", async () => {
  await withTempHome(async (homeDir) => {
    const base = baseLoadCapableAgentArgs(homeDir);
    assert.equal((await runCli([...base, "sessions", "new"], homeDir)).code, 0);
    // The mock writes "partial " and exits 91, so its stdout closes before Node reports the exit.
    const crashed = await runCli([...base, "--ttl", "1", "disconnect-after-output"], homeDir);
    assert.equal(crashed.code, 1);

    const status = await waitFor(async () => {
      const result = await runCli([...base, "--format", "json", "status"], homeDir);
      const parsed = JSON.parse(result.stdout) as { status?: string; exitCode?: number };
      return parsed.status === "dead" ? parsed : null;
    }, 15_000);
    assert.equal(status.exitCode, 91);
  });
});

for (const connection of ["load", "resume"]) {
  for (const scenario of [
    { operation: "new", scope: "same" },
    { operation: "new", scope: "other" },
    { operation: "ensure", scope: "other" },
  ]) {
    for (const fails of [false, true]) {
      test(`integration: ${scenario.operation} same-ID ${connection} retires its ${scenario.scope}-scope warm owner (fails: ${fails})`, async () => {
        await withTempHome(async (homeDir) => {
          const nativeId = "same-resume-warm";
          let recordId = nativeId;
          const destination = scenario.scope === "same" ? homeDir : path.join(homeDir, "other");
          await fs.mkdir(destination, { recursive: true });
          const name = scenario.scope === "same" ? undefined : "moved";
          const creationName = name === undefined ? [] : ["--name", name];
          const promptName = name === undefined ? [] : ["-s", name];
          const base = (cwd: string) => [
            "--agent",
            `${MOCK_AGENT_COMMAND} --supports-${connection}-session --advertise-models`,
            "--cwd",
            cwd,
            "--ttl",
            "60",
            "--format",
            "json",
          ];
          let recordPath = path.join(homeDir, ".acpx", "sessions", `${recordId}.json`);
          const readRecord = async () => {
            const record = parseSessionRecord(JSON.parse(await fs.readFile(recordPath, "utf8")));
            assert.ok(record);
            return record;
          };
          const ownedPids = new Set<number>();
          const rememberOwner = async () => {
            const owner = await readQueueOwnerLock(homeDir, recordId);
            const record = await readRecord();
            assert.ok(record.pid);
            ownedPids.add(owner.pid);
            ownedPids.add(record.pid);
            return record;
          };
          const body = await observeTestOutcome(async () => {
            const created = await runCli(
              [...base(homeDir), "sessions", "new", "--resume-session", recordId],
              homeDir,
            );
            assert.equal(created.code, 0, JSON.stringify(created));
            recordId = (JSON.parse(created.stdout) as { acpxRecordId: string }).acpxRecordId;
            recordPath = path.join(homeDir, ".acpx", "sessions", `${recordId}.json`);
            const warm = await runCli([...base(homeDir), "prompt", "echo warm-owner"], homeDir);
            assert.equal(warm.code, 0, JSON.stringify(warm));
            const before = await rememberOwner();
            const replacement = await runCli(
              [
                ...base(destination),
                ...(fails ? ["--model", "missing-model"] : []),
                "sessions",
                scenario.operation,
                ...creationName,
                "--resume-session",
                recordId,
              ],
              homeDir,
            );
            assert.equal(replacement.code, fails ? 1 : 0, JSON.stringify(replacement));
            for (const pid of ownedPids) {
              assert.equal(await waitForPidExit(pid, 5_000), true, `prior process ${pid} survived`);
            }
            const after = await readRecord();
            assert.equal(after.acpxRecordId, recordId);
            assert.equal(after.acpSessionId, nativeId);
            assert.equal(after.closed, fails);
            assert.equal(after.pid, undefined);
            assert.equal(after.cwd, fails ? before.cwd : destination);
            assert.equal(after.name, fails ? before.name : name);
            if (fails) {
              assert.match(replacement.stdout, /did not advertise that model/);
              assert.deepEqual(after.messages, before.messages);
            }
            const prompt = await runCli(
              [...base(destination), "prompt", ...promptName, "echo replacement-owner"],
              homeDir,
            );
            assert.equal(prompt.code, fails ? 4 : 0, JSON.stringify(prompt));
            if (!fails) {
              await rememberOwner();
              assert.match(prompt.stdout, /replacement-owner/);
            }
          });
          const cleanup = await observeTestOutcome(async () => {
            // Failure can leave the old scope closed; success moves the same ID.
            // Read the actual current scope instead of assuming the requested one.
            const current = await readRecord();
            await runCli(
              [
                ...base(current.cwd),
                "sessions",
                "close",
                ...(current.name === undefined ? [] : [current.name]),
              ],
              homeDir,
            );
            for (const pid of ownedPids) {
              assert.equal(await waitForPidExit(pid, 5_000), true, `cleanup left process ${pid}`);
            }
          });
          if (!cleanup.ok) {
            retainedCliHomes.add(homeDir);
          }
          unwrapTestOutcomes(body, cleanup);
        });
      });
    }
  }
}

test("integration: a failed replacement keeps the previous session open", async () => {
  await withTempHome(async (homeDir) => {
    const base = [
      "--agent",
      `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --advertise-models`,
      "--cwd",
      homeDir,
    ];
    const created = await runCli([...base, "--format", "json", "sessions", "new"], homeDir);
    assert.equal(created.code, 0, JSON.stringify(created));
    const { acpxRecordId } = JSON.parse(created.stdout) as { acpxRecordId: string };
    try {
      const failed = await runCli(
        [...base, "--model", "missing-model", "sessions", "new"],
        homeDir,
      );
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /did not advertise that model/);
      const stored = parseSessionRecord(
        JSON.parse(
          await fs.readFile(
            path.join(homeDir, ".acpx", "sessions", `${acpxRecordId}.json`),
            "utf8",
          ),
        ),
      );
      assert.ok(stored);
      assert.equal(stored.closed, false);
      const prompt = await runCli(
        [...base, "--format", "quiet", "prompt", "echo retained"],
        homeDir,
      );
      assert.equal(prompt.code, 0, prompt.stderr);
      assert.equal(prompt.stdout.trim(), "retained");
    } finally {
      await runCli([...base, "sessions", "close"], homeDir);
    }
  });
});

test("integration: a warm owner does not reapply its startup model to later turns", async () => {
  await withTempHome(async (homeDir) => {
    const base = [
      "--agent",
      `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --advertise-models`,
      "--cwd",
      homeDir,
      "--ttl",
      "60",
    ];
    const created = await runCli([...base, "sessions", "new"], homeDir);
    assert.equal(created.code, 0, JSON.stringify(created));
    try {
      const first = await runCli(
        [...base, "--model", "fast-model", "prompt", "echo first"],
        homeDir,
      );
      assert.equal(first.code, 0, first.stderr);
      const selected = await runCli([...base, "set", "model", "smart-model"], homeDir);
      assert.equal(selected.code, 0, selected.stderr);
      const next = await runCli([...base, "--format", "json", "prompt", "echo second"], homeDir);
      assert.equal(next.code, 0, next.stderr);
      assert.equal(
        parseJsonRpcOutputLines(next.stdout).filter(
          (message) => message.method === "session/set_config_option",
        ).length,
        0,
      );
      const current = await runCli([...base, "--format", "json", "status"], homeDir);
      assert.equal((JSON.parse(current.stdout) as { model: string }).model, "smart-model");
    } finally {
      await runCli([...base, "sessions", "close"], homeDir);
    }
  });
});

for (const [firstApproved, operation] of [
  [false, "permission"],
  [true, "permission"],
  [false, "write"],
] as const) {
  test(`integration: warm-owner permission accounting is per turn (${operation}, first approved: ${firstApproved})`, async () => {
    await withTempHome(async (homeDir) => {
      const base = [
        "--agent",
        LOAD_CAPABLE_MOCK_AGENT_COMMAND,
        "--cwd",
        homeDir,
        "--ttl",
        "60",
        "--format",
        "quiet",
      ];
      const created = await runCli([...base, "sessions", "new"], homeDir);
      assert.equal(created.code, 0, JSON.stringify(created));
      try {
        for (const approved of [firstApproved, !firstApproved, firstApproved]) {
          const result = await runCli(
            [
              ...base,
              approved ? "--approve-all" : "--deny-all",
              "prompt",
              operation === "write"
                ? `write ${path.join(homeDir, "write.txt")} synthetic`
                : "permission edit synthetic",
            ],
            homeDir,
          );
          assert.equal(result.code, approved ? 0 : 5, JSON.stringify(result));
        }
      } finally {
        await runCli([...base, "sessions", "close"], homeDir);
      }
    });
  });
}

test("integration: empty accepted config replies preserve controls across set, prompt, and reconnect", async () => {
  await withTempHome(async (homeDir) => {
    const base = [
      "--agent",
      `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --advertise-models --omit-set-config-options`,
      "--cwd",
      homeDir,
      "--ttl",
      "60",
      "--format",
      "json",
    ];
    const created = await runCli([...base, "--model", "fast-model", "sessions", "new"], homeDir);
    assert.equal(created.code, 0, JSON.stringify(created));
    const { acpxRecordId } = JSON.parse(created.stdout) as { acpxRecordId: string };
    try {
      const selected = await runCli([...base, "set", "reasoning_effort", "high"], homeDir);
      assert.equal(selected.code, 0, JSON.stringify(selected));
      const resumed = await runCli([...base, "prompt", "echo reconnected"], homeDir);
      assert.equal(resumed.code, 0, JSON.stringify(resumed));
      const warmSet = await runCli([...base, "set", "reasoning_effort", "high"], homeDir);
      assert.equal(warmSet.code, 0, JSON.stringify(warmSet));
      for (const model of ["smart-model", "fast-model"]) {
        const prompt = await runCli(
          [...base, "--model", model, "prompt", "echo retained"],
          homeDir,
        );
        assert.equal(prompt.code, 0, prompt.stderr);
      }
      const stored = parseSessionRecord(
        JSON.parse(
          await fs.readFile(
            path.join(homeDir, ".acpx", "sessions", `${acpxRecordId}.json`),
            "utf8",
          ),
        ),
      );
      assert.ok(stored);
      assert.equal(stored.acpx?.current_model_id, "fast-model");
      assert.equal(stored.acpx?.model_control, "config_option");
      assert.equal(
        stored.acpx?.config_options?.find((option) => option.id === "model")?.currentValue,
        "fast-model",
      );
      assert.equal(
        stored.acpx?.config_options?.find((option) => option.id === "reasoning_effort")
          ?.currentValue,
        "high",
      );
    } finally {
      await runCli([...base, "sessions", "close"], homeDir);
    }
  });
});

for (const order of ["before", "after"]) {
  test(`integration: fallback preserves opposite-direction RPC IDs (${order})`, async () => {
    await withTempHome(async (homeDir) => {
      const peer = fileURLToPath(new URL("./fixtures/load-id-collision-agent.js", import.meta.url));
      const base = [
        "--agent",
        `node ${JSON.stringify(peer)} ${order}`,
        "--cwd",
        homeDir,
        "--approve-all",
        "--format",
        "json",
      ];
      await fs.writeFile(path.join(homeDir, "collision.txt"), "synthetic collision content");
      const created = await runCli([...base, "sessions", "new"], homeDir);
      assert.equal(created.code, 0, JSON.stringify(created));
      try {
        const result = await runCli([...base, "prompt", "synthetic"], homeDir);
        assert.equal(result.code, 0, result.stderr);
        const messages = parseJsonRpcOutputLines(result.stdout);
        assert.equal(
          messages.some((message) => message.method === "session/load"),
          false,
        );
        assert.equal(
          messages.some(
            (message) =>
              (message.error as { message?: string } | undefined)?.message === "Resource not found",
          ),
          false,
        );
        const request = messages.find((message) => message.method === "fs/read_text_file");
        assert.ok(request);
        assert.ok(
          messages.some(
            (message) =>
              message.id === request.id &&
              (message.result as { content?: string } | undefined)?.content ===
                "synthetic collision content",
          ),
        );
      } finally {
        await runCli([...base, "sessions", "close"], homeDir);
      }
    });
  });
}

for (const connection of ["load", "resume"]) {
  for (const override of [false, true]) {
    test(`integration: warm-owner ${connection} metadata follows the current model after agent restart (override: ${override})`, async () => {
      await withTempHome(async (homeDir) => {
        const base = [
          "--agent",
          `${MOCK_AGENT_COMMAND} --supports-${connection}-session --advertise-models`,
          "--cwd",
          homeDir,
          "--ttl",
          "60",
          "--format",
          "json",
        ];
        const created = await runCli(
          [...base, "--model", "fast-model", "sessions", "new"],
          homeDir,
        );
        assert.equal(created.code, 0, JSON.stringify(created));
        const { acpxRecordId } = JSON.parse(created.stdout) as { acpxRecordId: string };
        try {
          const first = await runCli(
            [...base, "--model", "fast-model", "prompt", "echo first"],
            homeDir,
          );
          assert.equal(first.code, 0, JSON.stringify(first));
          const selected = await runCli([...base, "set", "model", "smart-model"], homeDir);
          assert.equal(selected.code, 0, JSON.stringify(selected));
          const { lockPath } = queuePaths(homeDir, acpxRecordId);
          const ownerBefore = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid: number };
          const record = parseSessionRecord(
            JSON.parse(
              await fs.readFile(
                path.join(homeDir, ".acpx", "sessions", `${acpxRecordId}.json`),
                "utf8",
              ),
            ),
          );
          assert.ok(record?.pid);
          process.kill(record.pid, "SIGKILL");
          assert.equal(await waitForPidExit(record.pid, 5_000), true);
          const next = await runCli(
            [
              ...base,
              ...(override ? ["--model", "default-model"] : []),
              "prompt",
              "echo reconnected",
            ],
            homeDir,
          );
          assert.equal(next.code, 0, JSON.stringify(next));
          const reconnect = parseJsonRpcOutputLines(next.stdout).find(
            (message) => message.method === `session/${connection}`,
          );
          assert.ok(reconnect, next.stdout);
          assert.partialDeepStrictEqual(reconnect.params, {
            _meta: {
              claudeCode: { options: { model: override ? "default-model" : "smart-model" } },
            },
          });
          const ownerAfter = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid: number };
          assert.equal(
            ownerAfter.pid,
            ownerBefore.pid,
            "the queue owner must survive the adapter restart",
          );
        } finally {
          await runCli([...base, "sessions", "close"], homeDir);
        }
      });
    });
  }
}

for (const connection of ["load", "resume"]) {
  test(`integration: Claude ${connection} omits a saved default model override after reconnect`, async () => {
    await withTempHome(async (homeDir) => {
      // Pin the opt-in so the expected settingSources do not depend on the caller environment.
      const cliOptions = { env: { ACPX_CLAUDE_INCLUDE_USER_SETTINGS: "0" } };
      const sessionIdMarker = path.join(homeDir, "claude-session-id");
      const base = [
        "--agent",
        `${MOCK_AGENT_COMMAND} --claude-agent-acp --supports-${connection}-session --advertise-default-model-sentinel --session-id-marker ${JSON.stringify(sessionIdMarker)}`,
        "--cwd",
        homeDir,
        "--ttl",
        "60",
        "--format",
        "json",
      ];
      const created = await runCli(
        [...base, "--model", "fast-model", "sessions", "new"],
        homeDir,
        cliOptions,
      );
      assert.equal(created.code, 0, JSON.stringify(created));
      const { acpxRecordId } = JSON.parse(created.stdout) as { acpxRecordId: string };
      try {
        const first = await runCli(
          [...base, "--model", "fast-model", "prompt", "echo first"],
          homeDir,
          cliOptions,
        );
        assert.equal(first.code, 0, JSON.stringify(first));
        const concrete = await runCli(
          [...base, "set", "model", "smart-model"],
          homeDir,
          cliOptions,
        );
        assert.equal(concrete.code, 0, JSON.stringify(concrete));
        const restoredDefault = await runCli(
          [...base, "set", "model", "default"],
          homeDir,
          cliOptions,
        );
        assert.equal(restoredDefault.code, 0, JSON.stringify(restoredDefault));

        const recordPath = path.join(homeDir, ".acpx", "sessions", `${acpxRecordId}.json`);
        const record = parseSessionRecord(JSON.parse(await fs.readFile(recordPath, "utf8")));
        assert.equal(record?.acpx?.session_options?.model, "default");
        assert.ok(record?.acpSessionId);
        assert.ok(record?.pid);
        process.kill(record.pid, "SIGKILL");
        assert.equal(await waitForPidExit(record.pid, 5_000), true);

        const next = await runCli([...base, "prompt", "echo reconnected"], homeDir, cliOptions);
        assert.equal(next.code, 0, JSON.stringify(next));
        const reconnect = parseJsonRpcOutputLines(next.stdout).find(
          (message) => message.method === `session/${connection}`,
        );
        assert.ok(reconnect, next.stdout);
        assert.equal(
          (reconnect.params as { sessionId?: string }).sessionId,
          record.acpSessionId,
          "reconnect must target the persisted conversation",
        );
        assert.deepStrictEqual((reconnect.params as { _meta?: unknown })._meta, {
          claudeCode: { options: { settingSources: ["project", "local"] } },
        });
      } finally {
        await runCli([...base, "sessions", "close"], homeDir, cliOptions);
      }
    });
  });
}

function baseAgentArgs(cwd: string): string[] {
  return ["--agent", MOCK_AGENT_COMMAND, "--approve-all", "--cwd", cwd];
}

function baseLoadCapableAgentArgs(cwd: string): string[] {
  return ["--agent", LOAD_CAPABLE_MOCK_AGENT_COMMAND, "--approve-all", "--cwd", cwd];
}

function baseExecArgs(cwd: string): string[] {
  return [...baseAgentArgs(cwd), "--format", "quiet", "exec"];
}

async function configuredHarnessInvocation(
  homeDir: string,
  argv: readonly string[],
): Promise<string[]> {
  const configDir = path.join(homeDir, ".acpx");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "config.json"),
    JSON.stringify({ agents: { "launcher-fixture": { argv } } }),
    "utf8",
  );
  return ["launcher-fixture"];
}

async function writeFakeHarnessAgent(
  binDir: string,
  name:
    | "ante"
    | "cursor-agent"
    | "dsh"
    | "droid"
    | "devin"
    | "uvx"
    | "iflow"
    | "qodercli"
    | "vibe-acp"
    | "goose"
    | "npx"
    | "opencode"
    | "qoder",
  argLogPath = "",
): Promise<void> {
  const launcher = fileURLToPath(new URL("./fixtures/harness-launcher.js", import.meta.url));
  if (process.platform === "win32") {
    await fs.writeFile(
      path.join(binDir, `${name}.cmd`),
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        `"${process.execPath}" "${launcher}" "${name}" "${argLogPath}" %*`,
        "",
      ].join("\r\n"),
      "utf8",
    );
    return;
  }
  await fs.writeFile(
    path.join(binDir, name),
    [
      "#!/bin/sh",
      `exec "${process.execPath}" "${launcher}" "${name}" "${argLogPath}" "$@"`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
}

async function writeFakeClaudeAgent(binDir: string): Promise<string> {
  const binName = process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp";
  const binPath = path.join(binDir, binName);
  if (process.platform === "win32") {
    await fs.writeFile(
      binPath,
      ["@echo off", "setlocal", `"${process.execPath}" "${MOCK_AGENT_PATH}" %*`, ""].join("\r\n"),
      { encoding: "utf8" },
    );
    return binPath;
  }

  await fs.writeFile(
    binPath,
    ["#!/bin/sh", `exec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"`, ""].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  return binPath;
}

async function writeFakeGrokBuildAgent(binDir: string): Promise<void> {
  if (process.platform === "win32") {
    await fs.writeFile(
      path.join(binDir, "grok.cmd"),
      [
        "@echo off",
        "setlocal",
        'if not "%~1"=="agent" exit /b 2',
        'if not "%~2"=="stdio" exit /b 2',
        `"${process.execPath}" "${MOCK_AGENT_PATH}" %3 %4 %5 %6 %7 %8 %9`,
        "",
      ].join("\r\n"),
      { encoding: "utf8" },
    );
    return;
  }

  await fs.writeFile(
    path.join(binDir, "grok"),
    [
      "#!/bin/sh",
      'if [ "$1" = "agent" ] && [ "$2" = "stdio" ]; then',
      "  shift",
      "  shift",
      "else",
      '  echo "unexpected grok command: $*" 1>&2',
      "  exit 2",
      "fi",
      `exec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
}

async function writeFakeNativeAcpAgent(
  binDir: string,
  agent: string,
  acpArg: string,
): Promise<void> {
  if (process.platform === "win32") {
    await fs.writeFile(
      path.join(binDir, `${agent}.cmd`),
      [
        "@echo off",
        "setlocal",
        `if not "%~1"=="${acpArg}" exit /b 2`,
        `"${process.execPath}" "${MOCK_AGENT_PATH}" %2 %3 %4 %5 %6 %7 %8 %9`,
        "",
      ].join("\r\n"),
      { encoding: "utf8" },
    );
    return;
  }
  await fs.writeFile(
    path.join(binDir, agent),
    [
      "#!/bin/sh",
      `if [ "$1" = "${acpArg}" ]; then`,
      "  shift",
      "else",
      `  echo "unexpected ${agent} command: $*" 1>&2`,
      "  exit 2",
      "fi",
      `exec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
}

async function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-integration-home-"));
  const body = await observeTestOutcome(() => run(tempHome));
  const cleanup = await observeTestOutcome(async () => {
    if (retainedCliHomes.delete(tempHome)) {
      throw new Error(
        `Retained test HOME because owned CLI or fixture cleanup was not proved: ${tempHome}`,
      );
    }
    const queueFiles = await fs
      .readdir(path.join(tempHome, ".acpx", "queues"))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return [];
        }
        throw error;
      });
    const owners = queueFiles.filter((file) => file.endsWith(".lock")).length;
    if (owners > 0) {
      // Foreground close leaves warm owners alive. Keep HOME until canonical
      // retirement and passive owner/agent birth checks have both completed.
      const retired = await runCliWithEntry(QUEUE_CLEANUP_PATH, [], tempHome, {
        // Each owner has a 13.5s TERM/KILL budget plus bounded identity probes.
        timeoutMs: 5_000 + owners * 25_000,
      });
      assert.equal(
        retired.code,
        0,
        `Queue cleanup failed; retained HOME: ${tempHome}\n${retired.stderr}`,
      );
    }
    await fs.rm(tempHome, { recursive: true, force: true });
  });
  unwrapTestOutcomes(body, cleanup);
}

async function startWarmFixtureSession(homeDir: string) {
  const created = await runCli(
    [...baseAgentArgs(homeDir), "--format", "json", "sessions", "new"],
    homeDir,
  );
  assert.equal(created.code, 0, created.stderr);
  const { acpxRecordId: sessionId } = JSON.parse(created.stdout.trim()) as { acpxRecordId: string };
  const prompt = await runCli([...baseAgentArgs(homeDir), "prompt", "echo first"], homeDir);
  assert.equal(prompt.code, 0, prompt.stderr);
  const owner = await readQueueOwnerLock(homeDir, sessionId);
  const record = JSON.parse(
    await fs.readFile(path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`), "utf8"),
  ) as { pid: number };
  const capture = async (pid: number) => {
    const probe = await probeProcessIdentity(pid);
    assert.ok(probe.state === "alive");
    return { pid, identity: probe.identity };
  };
  return { sessionId, owner: await capture(owner.pid), agent: await capture(record.pid) };
}

// A timer is a failure boundary, never a substitute for joining close.
async function withinCliDeadline<T>(
  timeoutMs: number,
  timeoutError: () => Error,
  run: () => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  try {
    const value = await Promise.race([run(), expired]);
    if (performance.now() >= deadline) {
      throw timeoutError();
    }
    return value;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForDisconnectPrompt(directory: string, signal: AbortSignal): Promise<void> {
  const readyPath = path.join(directory, "ready");
  for (;;) {
    signal.throwIfAborted();
    try {
      if (fsSync.readFileSync(readyPath, "utf8") === "ready\n") {
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    await delay(20, undefined, { signal });
  }
}

async function waitForFlowRunDir(outputRoot: string, flowName: string): Promise<string> {
  return await waitFor(async () => {
    const entries = await fs.readdir(outputRoot).catch(() => []);
    const match = entries.find((entry) => entry.includes(flowName));
    return match ? path.join(outputRoot, match) : null;
  }, 5_000);
}

async function readFlowRunJson(runDir: string): Promise<Record<string, unknown>> {
  const payload = await fs.readFile(path.join(runDir, "projections", "run.json"), "utf8");
  return JSON.parse(payload) as Record<string, unknown>;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value != null) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw lastError instanceof Error ? lastError : new Error("Timed out waiting for condition");
}

async function runCli(
  args: string[],
  homeDir: string,
  options: CliRunOptions = {},
): Promise<CliRunResult> {
  return await runCliWithEntry(CLI_PATH, args, homeDir, options);
}

async function runCliWithEntry(
  entryPath: string,
  args: string[],
  homeDir: string,
  options: CliRunOptions = {},
): Promise<CliRunResult> {
  let stdout = "";
  let stderr = "";
  let didClose = false;
  let gateReady = false;
  const childErrors: unknown[] = [];
  const gate = options.promptGate;
  const child = childProcess.spawn(process.execPath, [entryPath, ...args], {
    env: {
      ...process.env,
      HOME: homeDir,
      ...(process.platform === "win32" ? { USERPROFILE: homeDir } : {}),
      ...options.env,
      ...(gate ? { ACPX_TEST_DISCONNECT_GATE: gate.directory } : {}),
    },
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Observe once, before stdin work, readiness waits, timers, or kill requests.
  const closed = new Promise<CliRunResult>((resolve) => {
    child.once("close", (code, signal) => {
      didClose = true;
      resolve({ code, signal, stdout, stderr });
    });
  });
  const failed = new Promise<{ ok: false; error: unknown }>((resolve) => {
    child.on("error", (error: unknown) => {
      childErrors.push(error);
      resolve({ ok: false, error });
    });
  });
  const outcome = Promise.race([closed.then((value) => ({ ok: true as const, value })), failed]);
  const result = async (): Promise<CliRunResult> => {
    const settled = await outcome;
    if (!settled.ok) {
      throw settled.error;
    }
    return settled.value;
  };
  const diagnostic = (message: string): Error =>
    new Error(`${message}: acpx ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`);

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const body = await observeTestOutcome(async () => {
    child.stdin.end(options.stdin);
    if (gate) {
      const readiness = new AbortController();
      try {
        await withinCliDeadline(
          gate.startupTimeoutMs,
          () => diagnostic(`CLI prompt readiness timed out after ${gate.startupTimeoutMs}ms`),
          async () => {
            await Promise.race([
              waitForDisconnectPrompt(gate.directory, readiness.signal),
              result().then((early) => {
                throw diagnostic(
                  `CLI closed before prompt readiness (code=${early.code}, signal=${early.signal})`,
                );
              }),
            ]);
          },
        );
        gateReady = true;
      } finally {
        readiness.abort();
      }
    }

    const timeoutMs = options.timeoutMs ?? 15_000;
    return await withinCliDeadline(
      timeoutMs,
      () => diagnostic(`CLI timed out after ${timeoutMs}ms`),
      async () => {
        // The outcome timer is already armed; there is no asynchronous marker writer to leak.
        if (gate) {
          if (childErrors.length > 0) {
            throw childErrors[0];
          }
          if (didClose) {
            throw diagnostic("CLI closed before disconnect release");
          }
          fsSync.writeFileSync(path.join(gate.directory, "release"), "release\n", { flag: "wx" });
        }
        const completed = await result();
        if (gate) {
          // Validate inside the owned body: absence can mean this fixture writer is still live.
          const witness = fsSync.readFileSync(path.join(gate.directory, "disconnect-exit"), "utf8");
          if (witness !== "91\n") {
            throw diagnostic("CLI closed without the fixture's intended disconnect witness");
          }
        }
        return completed;
      },
    );
  });

  const cleanup = await observeTestOutcome(async () => {
    const failures: unknown[] = [];
    if (gate && (!gateReady || !body.ok)) {
      // On rescue, the fixture could still publish readiness or its intended-exit witness.
      retainedCliHomes.add(homeDir);
    }
    if (gate && !body.ok) {
      try {
        fsSync.writeFileSync(path.join(gate.directory, "release"), "release\n");
      } catch (error) {
        failures.push(error);
      }
    }
    if (!didClose) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        // Native exit fields only avoid a redundant signal; they never skip this close join.
        await withinCliDeadline(
          CLI_RETIREMENT_TIMEOUT_MS,
          () => diagnostic(`CLI close was not observed within ${CLI_RETIREMENT_TIMEOUT_MS}ms`),
          () => closed,
        );
      } catch (error) {
        retainedCliHomes.add(homeDir);
        failures.push(error);
      }
    }
    for (const error of childErrors) {
      // An emitted kill/spawn error is independent cleanup evidence unless already primary.
      if ((body.ok || error !== body.error) && !failures.includes(error)) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `CLI cleanup failed; HOME: ${homeDir}`, {
        cause: failures[0],
      });
    }
  });
  return unwrapTestOutcomes(body, cleanup);
}

async function withObservedChild(
  child: ReturnType<typeof spawn>,
  homeDir: string,
  run: (waitForClose: (timeoutMs?: number) => Promise<CliRunResult>) => Promise<void>,
): Promise<void> {
  let stdout = "";
  let stderr = "";
  let didClose = false;
  const childErrors: unknown[] = [];
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  // Keep the close receipt independent from errors so cleanup can always join it.
  const closed = new Promise<CliRunResult>((resolve) => {
    child.once("close", (code, signal) => {
      didClose = true;
      resolve({ code, signal, stdout, stderr });
    });
  });
  const failed = new Promise<TestOutcome<never>>((resolve) => {
    child.on("error", (error: unknown) => {
      childErrors.push(error);
      resolve({ ok: false, error });
    });
  });
  const outcome = Promise.race([closed.then((value) => ({ ok: true as const, value })), failed]);
  const diagnostic = (message: string): Error =>
    new Error(`${message} (pid=${child.pid})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  const body = await observeTestOutcome(() =>
    run(async (timeoutMs = 15_000) =>
      withinCliDeadline(
        timeoutMs,
        () => diagnostic(`Direct CLI timed out after ${timeoutMs}ms`),
        async () => {
          const result = await outcome;
          if (!result.ok) {
            throw result.error;
          }
          return result.value;
        },
      ),
    ),
  );
  const cleanup = await observeTestOutcome(async () => {
    const failures: unknown[] = [];
    if (!didClose) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await withinCliDeadline(
          CLI_RETIREMENT_TIMEOUT_MS,
          () =>
            diagnostic(`Direct CLI close was not observed within ${CLI_RETIREMENT_TIMEOUT_MS}ms`),
          () => closed,
        );
      } catch (error) {
        if (!didClose) {
          retainedCliHomes.add(homeDir);
        }
        failures.push(error);
      }
    }
    for (const error of childErrors) {
      if ((body.ok || error !== body.error) && !failures.includes(error)) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `Direct CLI cleanup failed; HOME: ${homeDir}`, {
        cause: failures[0],
      });
    }
  });
  unwrapTestOutcomes(body, cleanup);
}

async function runPerfReport(filePath: string): Promise<CliRunResult> {
  return await new Promise<CliRunResult>((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "tsx", "scripts/perf-report.ts", filePath], {
      env: {
        ...process.env,
        NODE_V8_COVERAGE: "",
      },
      cwd: process.cwd(),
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

    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({
        code,
        signal,
        stdout,
        stderr,
      });
    });
  });
}

async function readPerfRecords(metricsPath: string): Promise<
  Array<{
    role?: string;
    reason?: string;
    metrics?: {
      timings?: Record<string, unknown>;
    };
  }>
> {
  try {
    const payload = await fs.readFile(metricsPath, "utf8");
    return payload
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            role?: string;
            reason?: string;
            metrics?: { timings?: Record<string, unknown> };
          },
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function readPerfTimingCount(
  record: {
    metrics?: {
      timings?: Record<string, unknown>;
    };
  },
  name: string,
): number | undefined {
  const value = record.metrics?.timings?.[name];
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const count = (value as { count?: unknown }).count;
  return typeof count === "number" ? count : undefined;
}

async function waitForValue<T>(
  load: () => Promise<T | undefined>,
  timeoutMs = 2_000,
): Promise<T | undefined> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await load();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

type PromptEvent = {
  jsonrpc?: string;
  method?: string;
  params?: unknown;
  result?: {
    stopReason?: string;
  };
  error?: {
    code?: unknown;
    message?: string;
  };
};

type PromptDoneResult = {
  events: PromptEvent[];
  stdout: string;
  stderr: string;
};

async function waitForPromptCompletion(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  label: string,
  onEvent?: (event: PromptEvent) => void,
): Promise<PromptDoneResult> {
  return await new Promise<PromptDoneResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    const events: PromptEvent[] = [];
    let promptDone = false;
    let settled = false;

    const finish = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdoutData);
      child.stderr?.off("data", onStderrData);
      child.off("close", onClose);
      child.off("error", onError);
      run();
    };

    const parseLine = (line: string): void => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return;
      }

      let event: PromptEvent;
      try {
        event = JSON.parse(trimmed) as PromptEvent;
      } catch {
        finish(() => {
          reject(
            new Error(
              `${label} emitted invalid JSON line: ${trimmed}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          );
        });
        return;
      }

      events.push(event);
      onEvent?.(event);
      if (event.result?.stopReason) {
        promptDone = true;
      }
    };

    const flushLineBuffer = (): void => {
      const remainder = lineBuffer.trim();
      if (remainder.length > 0) {
        parseLine(remainder);
      }
      lineBuffer = "";
    };

    const onStdoutData = (chunk: string): void => {
      stdout += chunk;
      lineBuffer += chunk;

      for (;;) {
        const newline = lineBuffer.indexOf("\n");
        if (newline < 0) {
          break;
        }
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        parseLine(line);
        if (settled) {
          return;
        }
      }
    };

    const onStderrData = (chunk: string): void => {
      stderr += chunk;
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      flushLineBuffer();
      if (settled) {
        return;
      }
      finish(() => {
        if (promptDone && code === 0 && signal === null) {
          resolve({ events, stdout, stderr });
          return;
        }
        reject(
          new Error(
            `${label} exited without clean prompt completion (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      });
    };

    const onError = (error: Error): void => {
      finish(() => reject(error));
    };

    const timer = setTimeout(() => {
      finish(() => {
        reject(new Error(`${label} process timed out waiting for done event`));
      });
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", onStdoutData);
    child.stderr?.on("data", onStderrData);
    child.on("close", onClose);
    child.on("error", onError);
  });
}

async function stopChildProcess(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  child.kill("SIGKILL");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} did not exit after SIGKILL within ${timeoutMs}ms`));
    }, timeoutMs);

    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function listSleepPids(seconds: number): Promise<Set<number>> {
  const output = await runCommand("ps", ["-eo", "pid=,args="]);
  const pids = new Set<number>();
  const sleepPattern = new RegExp(`(^|\\s)sleep ${seconds}(\\s|$)`);

  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!match) {
      continue;
    }

    const pid = Number(match[1]);
    const commandLine = match[2].trim();
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }

    if (sleepPattern.test(commandLine)) {
      pids.add(pid);
    }
  }

  return pids;
}

async function assertNoNewSleepProcesses(
  baseline: Set<number>,
  seconds: number,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const current = await listSleepPids(seconds);
    const leaked = [...current].filter((pid) => !baseline.has(pid));
    if (leaked.length === 0) {
      return;
    }

    if (Date.now() >= deadline) {
      for (const pid of leaked) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // best-effort cleanup
        }
      }
      assert.fail(`Found orphan sleep process(es): ${leaked.join(", ")}`);
    }

    await sleep(100);
  }
}

async function runCommand(command: string, args: string[]): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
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

    child.once("error", (error) => {
      reject(error);
    });

    child.once("close", (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(`${command} ${args.join(" ")} failed (${code}): ${stderr}`));
    });
  });
}

function isProcessListUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EPERM";
}

function queueOwnerLockPath(homeDir: string, sessionId: string): string {
  const queueKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  return path.join(homeDir, ".acpx", "queues", `${queueKey}.lock`);
}

async function readQueueOwnerLock(homeDir: string, sessionId: string): Promise<{ pid: number }> {
  const lockPath = queueOwnerLockPath(homeDir, sessionId);
  const payload = await fs.readFile(lockPath, "utf8");
  const parsed = JSON.parse(payload) as { pid?: unknown };
  const pid = Number(parsed.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`queue owner lock missing valid pid: ${payload}`);
  }
  return {
    pid,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await sleep(50);
  }
  return !isPidAlive(pid);
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("runPromptTurn: post-success drain runs before closing the turn", async () => {
  const calls: string[] = [];
  const client = {
    prompt: async () => {
      calls.push("prompt");
      return { stopReason: "end_turn" as const };
    },
    waitForSessionUpdatesIdle: async (options?: { idleMs?: number; timeoutMs?: number }) => {
      calls.push(`drain(${options?.idleMs ?? 0}/${options?.timeoutMs ?? 0})`);
    },
  };

  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  const result = await runPromptTurn({
    client,
    sessionId: "session-under-test",
    prompt: "hello",
    conversation,
    promptMessageId,
  });

  assert.equal(result.source, "rpc");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(
    calls,
    ["prompt", "drain(1000/5000)"],
    "post-success drain must run before runPromptTurn returns",
  );
});

test("runPromptTurn: request readiness does not replace the awaited prompt lifecycle barrier", async () => {
  const calls: string[] = [];
  let releaseLifecycleBarrier: () => void = () => {};
  const lifecycleBarrier = new Promise<void>((resolve) => {
    releaseLifecycleBarrier = resolve;
  });
  const client = {
    prompt: async (
      _sessionId: string,
      _prompt: PromptInput | string,
      onRequestWritten?: () => Promise<void> | void,
    ) => {
      calls.push("prompt");
      await onRequestWritten?.();
      return { stopReason: "end_turn" as const };
    },
  };

  const conversation = createSessionConversation();
  const pending = runPromptTurn({
    client,
    sessionId: "session-prompt-barrier",
    prompt: "hello",
    conversation,
    onPromptRequestWritten: () => {
      calls.push("request-written");
    },
    onPromptStarted: async () => {
      calls.push("lifecycle-started");
      await lifecycleBarrier;
      calls.push("lifecycle-released");
    },
  });

  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["prompt", "request-written", "lifecycle-started"]);

  releaseLifecycleBarrier();
  await pending;
  assert.deepEqual(calls, ["prompt", "request-written", "lifecycle-started", "lifecycle-released"]);
});

test("runPromptTurn: prompt response usage is recorded after usage update drain", async () => {
  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  assert.ok(promptMessageId);

  const client = {
    prompt: async () => ({
      stopReason: "end_turn" as const,
      usage: {
        inputTokens: 8,
        outputTokens: 1317,
        cachedReadTokens: 68370,
        cachedWriteTokens: 15156,
        thoughtTokens: 42,
        totalTokens: 84893,
      },
    }),
    waitForSessionUpdatesIdle: async () => {
      recordSessionUpdate(conversation, undefined, {
        sessionId: "session-response-usage",
        update: {
          sessionUpdate: "usage_update",
          used: 84,
          size: 1000,
        },
      });
    },
  };

  const result = await runPromptTurn({
    client,
    sessionId: "session-response-usage",
    prompt: "hello",
    conversation,
    promptMessageId,
  });

  assert.equal(result.source, "rpc");
  assert.deepEqual(conversation.cumulative_token_usage, {
    input_tokens: 8,
    output_tokens: 1317,
    cache_read_input_tokens: 68370,
    cache_creation_input_tokens: 15156,
    thought_tokens: 42,
    total_tokens: 84893,
  });
  assert.deepEqual(conversation.request_token_usage[promptMessageId], {
    input_tokens: 8,
    output_tokens: 1317,
    cache_read_input_tokens: 68370,
    cache_creation_input_tokens: 15156,
    thought_tokens: 42,
    total_tokens: 84893,
  });
});

test("runPromptTurn: prompt response metadata is preserved", async () => {
  const responseMeta = {
    codex: {
      turnConfiguration: {
        version: 1,
        turns: [
          {
            turnId: "turn-1",
            requested: { model: "gpt-5.6-sol", effort: "xhigh" },
          },
        ],
      },
    },
  };
  const result = await runPromptTurn({
    client: {
      prompt: async () => ({
        stopReason: "end_turn" as const,
        _meta: responseMeta,
      }),
    },
    sessionId: "session-response-meta",
    prompt: "hello",
    conversation: createSessionConversation(),
  });

  assert.deepEqual(result, {
    stopReason: "end_turn",
    source: "rpc",
    _meta: responseMeta,
  });
});

test("runPromptTurn: absent prompt response metadata stays absent", async () => {
  const result = await runPromptTurn({
    client: {
      prompt: async () => ({ stopReason: "end_turn" as const }),
    },
    sessionId: "session-response-no-meta",
    prompt: "hello",
    conversation: createSessionConversation(),
  });

  assert.deepEqual(result, {
    stopReason: "end_turn",
    source: "rpc",
  });
  assert.equal(Object.hasOwn(result, "_meta"), false);
});

test("runPromptTurn: null prompt response metadata is preserved", async () => {
  const result = await runPromptTurn({
    client: {
      prompt: async () => ({
        stopReason: "end_turn" as const,
        _meta: null,
      }),
    },
    sessionId: "session-response-null-meta",
    prompt: "hello",
    conversation: createSessionConversation(),
  });

  assert.deepEqual(result, {
    stopReason: "end_turn",
    source: "rpc",
    _meta: null,
  });
});

test("runPromptTurn: timeout recovery preserves a response that settles during draining", async () => {
  const responseMeta = {
    codex: {
      turnConfiguration: {
        version: 1,
        turns: [{ turnId: "turn-timeout", requested: { effort: "xhigh" } }],
      },
    },
  };
  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  assert.ok(promptMessageId);
  let resolvePrompt: (value: {
    stopReason: "end_turn";
    usage: { inputTokens: number };
    _meta: typeof responseMeta;
  }) => void = () => {};
  const promptResponse = new Promise<{
    stopReason: "end_turn";
    usage: { inputTokens: number };
    _meta: typeof responseMeta;
  }>((resolve) => {
    resolvePrompt = resolve;
  });

  const result = await runPromptTurn({
    client: {
      prompt: async () => await promptResponse,
      waitForSessionUpdatesIdle: async () => {
        recordSessionUpdate(conversation, undefined, {
          sessionId: "session-timeout-meta",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "completed during drain" },
          },
        });
        resolvePrompt({
          stopReason: "end_turn",
          usage: { inputTokens: 17 },
          _meta: responseMeta,
        });
      },
    },
    sessionId: "session-timeout-meta",
    prompt: "hello",
    timeoutMs: 1,
    conversation,
    promptMessageId,
  });

  assert.deepEqual(result, {
    stopReason: "end_turn",
    source: "session",
    _meta: responseMeta,
  });
  assert.equal(conversation.request_token_usage[promptMessageId]?.input_tokens, 17);
});

test("runPromptTurn: late session updates after successful prompt reach the drain", async () => {
  const observed: string[] = [];
  let lateUpdateEmitted = false;
  const client = {
    prompt: async () => {
      observed.push("prompt-resolved");
      return { stopReason: "end_turn" as const };
    },
    waitForSessionUpdatesIdle: async (options?: { idleMs?: number; timeoutMs?: number }) => {
      // Simulate a late assistant_delta / tool_call arriving shortly after prompt resolves.
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      lateUpdateEmitted = true;
      observed.push(`drain-completed(idle=${options?.idleMs ?? 0})`);
    },
  };

  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  const result = await runPromptTurn({
    client,
    sessionId: "session-late-updates",
    prompt: "hello",
    conversation,
    promptMessageId,
  });

  assert.equal(result.source, "rpc");
  assert.equal(lateUpdateEmitted, true, "late session update must be consumed before turn closes");
  assert.deepEqual(observed, ["prompt-resolved", "drain-completed(idle=1000)"]);
});

test("runPromptTurn: missing waitForSessionUpdatesIdle still returns cleanly on success", async () => {
  const client = {
    prompt: async () => ({ stopReason: "end_turn" as const }),
  };

  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  const result = await runPromptTurn({
    client,
    sessionId: "session-no-drain",
    prompt: "hello",
    conversation,
    promptMessageId,
  });

  assert.equal(result.source, "rpc");
  assert.equal(result.stopReason, "end_turn");
});

test("runPromptTurn: existing agent reply still allows post-success drain", async () => {
  const calls: string[] = [];
  const conversation = createSessionConversation();
  const promptMessageId = recordPromptSubmission(conversation, "hello");
  assert.ok(promptMessageId);
  recordSessionUpdate(conversation, undefined, {
    sessionId: "session-existing-reply",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "already visible" },
    },
  });
  const client = {
    prompt: async () => {
      calls.push("prompt");
      return { stopReason: "end_turn" as const };
    },
    waitForSessionUpdatesIdle: async () => {
      calls.push("drain");
    },
  };

  const result = await runPromptTurn({
    client,
    sessionId: "session-existing-reply",
    prompt: "hello",
    conversation,
    promptMessageId,
  });

  assert.equal(result.source, "rpc");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(calls, ["prompt", "drain"]);
});

type NativeProofOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function nativeProofOutcome<T>(run: () => Promise<T>): Promise<NativeProofOutcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function finishNativeProof(failures: unknown[]): void {
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Native proof and cleanup failures", { cause: failures[0] });
  }
}

test("integration helper native: timeout rejection follows the spawned child's close", async (t) => {
  await withTempHome(async (homeDir) => {
    const entry = path.join(homeDir, "held-native-entry.mjs");
    // No descendants, provider, shell, or filesystem writer. The helper must time out first.
    await fs.writeFile(entry, "setTimeout(() => process.exit(0), 10_000);\n", "utf8");
    const launches: Array<{
      child: ChildProcess;
      matches: boolean;
      closed: Promise<void>;
      didClose: () => boolean;
      errors: unknown[];
    }> = [];
    const events: string[] = [];
    const failures: unknown[] = [];
    const originalSpawn = childProcess.spawn;

    try {
      const hook = t.mock.method(childProcess, "spawn", ((
        ...args: Parameters<typeof childProcess.spawn>
      ) => {
        const child = originalSpawn(...args);
        let sawClose = false;
        const errors: unknown[] = [];
        // This observer is installed before the wrapper returns the real child to runCli.
        const closed = new Promise<void>((resolve) => {
          child.once("close", () => {
            sawClose = true;
            events.push("close");
            resolve();
          });
        });
        child.on("error", (error: unknown) => errors.push(error));
        const argv = args[1];
        launches.push({
          child,
          matches:
            args[0] === process.execPath &&
            Array.isArray(argv) &&
            argv[0] === entry &&
            args[2]?.env?.HOME === homeDir,
          closed,
          didClose: () => sawClose,
          errors,
        });
        events.push("spawn");
        return child;
      }) as typeof childProcess.spawn);

      let running: Promise<CliRunResult>;
      try {
        // Baseline runCli uses named ESM spawn; the candidate may use the default export.
        syncBuiltinESMExports();
        running = runCliWithEntry(entry, [], homeDir, { timeoutMs: 100, cwd: homeDir });
      } finally {
        // Both inspected helpers spawn before their first await. Restore before waiting.
        hook.mock.restore();
        syncBuiltinESMExports();
      }

      const result = await running.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => {
          // Sample in the rejection observer, not after the proof's rescue cleanup.
          const closedAtRejection = launches.map((launch) => launch.didClose());
          events.push("helper-rejected");
          return { ok: false as const, error, closedAtRejection };
        },
      );
      assert.equal(launches.length, 1, "the synchronous seam must capture exactly one child");
      assert.equal(launches[0]?.matches, true, "captured launch must match this entry and HOME");
      assert.equal(result.ok, false, "the finite held entry must hit the helper's short timeout");
      if (result.ok) {
        throw new Error("Expected the actual helper timeout rejection");
      }
      assert.ok(result.error instanceof Error);
      assert.match(result.error.message, /CLI timed out after 100ms/);
      assert.deepEqual(
        result.closedAtRejection,
        [true],
        `helper rejected before native child/PIPE close: ${events.join(" -> ")}`,
      );
    } catch (error) {
      failures.push(error);
    } finally {
      // This is INSIDE withTempHome's callback, including the expected baseline failure.
      // Never race this join against a timeout that can return to baseline's unconditional rm.
      for (const launch of launches) {
        try {
          launch.child.stdout?.resume();
          launch.child.stderr?.resume();
          if (
            !launch.didClose() &&
            launch.child.exitCode === null &&
            launch.child.signalCode === null &&
            !launch.child.killed
          ) {
            launch.child.kill("SIGKILL");
          }
        } catch (error) {
          failures.push(error);
        }
        // Resolve-only close includes stdio completion. Exit fields/kill state only avoid
        // redundant signaling above; they never bypass this original launch-time promise.
        await launch.closed;
        for (const error of launch.errors) {
          if (!failures.includes(error)) {
            failures.push(error);
          }
        }
      }
    }
    finishNativeProof(failures);
  });
});

test("integration helper native: HOME removal preserves body and EIO failures", async (t) => {
  const failures: unknown[] = [];
  for (const bodyError of [Object.freeze(new Error("synthetic body failure")), undefined]) {
    const originalRm = fs.rm;
    const cleanupError = Object.assign(new Error("synthetic HOME removal failure"), {
      code: "EIO",
    });
    let ownedHome: string | undefined;
    let restoreRm = () => {};
    let intercepted = 0;

    try {
      const outcome = await nativeProofOutcome(() =>
        withTempHome(async (homeDir) => {
          ownedHome = homeDir;
          const hook = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
            if (args[0] === homeDir) {
              intercepted += 1;
              throw cleanupError;
            }
            return await originalRm(...args);
          });
          restoreRm = () => hook.mock.restore();
          throw bodyError;
        }),
      );
      assert.equal(intercepted, 1, "inject EIO only at this real temporary HOME's removal");
      assert.equal(outcome.ok, false);
      if (outcome.ok) {
        throw new Error("Body and HOME cleanup must both fail");
      }
      assert.ok(outcome.error instanceof AggregateError);
      assert.equal(outcome.error.errors.length, 2);
      assert.equal(outcome.error.errors[0], bodyError);
      assert.equal(outcome.error.errors[1], cleanupError);
    } catch (error) {
      failures.push(error);
    } finally {
      restoreRm();
      if (ownedHome !== undefined) {
        // Restore first, then remove only the exact directory returned to this test.
        const cleanup = await nativeProofOutcome(() =>
          originalRm(ownedHome!, { recursive: true, force: true }),
        );
        if (!cleanup.ok) {
          failures.push(cleanup.error);
        }
      }
    }
  }
  finishNativeProof(failures);
});

test("integration helper native: direct child preserves output consumed after close", async () => {
  await withTempHome(async (homeDir) => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("direct-out\\n"); process.stderr.write("direct-err\\n");'],
      { env: { ...process.env, HOME: homeDir }, stdio: ["ignore", "pipe", "pipe"] },
    );
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    await withObservedChild(child, homeDir, async (waitForClose) => {
      await withinCliDeadline(
        5_000,
        () => new Error("Native output child did not close"),
        () => closed,
      );
      const result = await waitForClose();
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null);
      assert.equal(result.stdout, "direct-out\n");
      assert.equal(result.stderr, "direct-err\n");
    });
  });
});

test("integration helper native: direct child timeout joins close before rejection", async () => {
  await withTempHome(async (homeDir) => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("ready\\n"); setTimeout(() => {}, 10_000)'],
      {
        env: { ...process.env, HOME: homeDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const ready = new Promise<void>((resolve) => {
      child.stdout.once("data", () => resolve());
    });
    let didClose = false;
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => {
        didClose = true;
        resolve();
      });
    });
    const body = await observeTestOutcome(async () => {
      await assert.rejects(
        withObservedChild(child, homeDir, async (waitForClose) => {
          await withinCliDeadline(
            5_000,
            () => new Error("Native child did not start"),
            () => ready,
          );
          await waitForClose(100);
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Direct CLI timed out after 100ms/);
          assert.equal(didClose, true, "rejection must follow the original child's close");
          return true;
        },
      );
    });
    const cleanup = await observeTestOutcome(async () => {
      if (!didClose && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await withinCliDeadline(
        5_000,
        () => new Error("Native timeout child cleanup did not close"),
        () => closed,
      );
    });
    unwrapTestOutcomes(body, cleanup);
  });
});

test("integration helper native: direct child preserves body and kill failures", async (t) => {
  await withTempHome(async (homeDir) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        'process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); process.stdout.write("ready\\n");',
      ],
      { env: { ...process.env, HOME: homeDir }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const ready = new Promise<void>((resolve) => {
      child.stdout.once("data", () => resolve());
    });
    let didClose = false;
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => {
        didClose = true;
        resolve();
      });
    });
    const bodyError = new Error("synthetic direct body failure");
    const killError = new Error("synthetic direct kill failure");
    const hook = t.mock.method(child, "kill", () => {
      child.stdin.end();
      throw killError;
    });
    const body = await observeTestOutcome(async () => {
      await assert.rejects(
        withObservedChild(child, homeDir, async () => {
          await withinCliDeadline(
            5_000,
            () => new Error("Native child did not start"),
            () => ready,
          );
          throw bodyError;
        }),
        (error: unknown) => {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.errors[0], bodyError);
          const cleanupError: unknown = error.errors[1];
          assert.ok(cleanupError instanceof AggregateError);
          assert.deepEqual(cleanupError.errors, [killError]);
          assert.equal(hook.mock.callCount(), 1);
          assert.equal(didClose, true, "failed kill must still join natural close");
          assert.equal(retainedCliHomes.has(homeDir), false);
          return true;
        },
      );
    });
    hook.mock.restore();
    const cleanup = await observeTestOutcome(async () => {
      if (!didClose && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await withinCliDeadline(
        5_000,
        () => new Error("Native kill-error child cleanup did not close"),
        () => closed,
      );
    });
    unwrapTestOutcomes(body, cleanup);
  });
});

test("integration: flow run applies repeatable run configuration defaults", async () => {
  await withTempHome(async (homeDir) => {
    const flowPath = path.join(homeDir, "config-defaults.flow.mjs");
    await fs.writeFile(
      flowPath,
      `import { acp, defineFlow } from "acpx/flows";
export default defineFlow({ name: "config-defaults", startAt: "ask", nodes: {
  ask: acp({ session: { isolated: true }, prompt: () => "echo PONG" })
}, edges: [] });`,
    );
    const result = await runCli(
      [
        "--agent",
        `${MOCK_AGENT_COMMAND} --advertise-config-options`,
        "--cwd",
        homeDir,
        "--format",
        "json",
        "--model",
        "fast-model",
        "flow",
        "run",
        flowPath,
        "--config-option",
        "reasoning_effort=high",
        "--config-option",
        "reasoning_effort=xhigh",
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as {
      runDir: string;
      outputs: { ask: string };
    };
    assert.equal(payload.outputs.ask, "PONG");
    const steps = JSON.parse(
      await fs.readFile(path.join(payload.runDir, "projections", "steps.json"), "utf8"),
    ) as {
      session: {
        requestedSettings: {
          model: string;
          configOptions: Array<{ configId: string; value: string }>;
        };
      };
    }[];
    assert.deepEqual(steps[0].session.requestedSettings, {
      model: "fast-model",
      configOptions: [
        { configId: "reasoning_effort", value: "high" },
        { configId: "reasoning_effort", value: "xhigh" },
      ],
    });
  });
});

test("integration: flow run keeps global model evidence in the bundle for shared handles", async () => {
  await withTempHome(async (homeDir) => {
    const flowPath = path.join(homeDir, "global-model.flow.mjs");
    await fs.writeFile(
      flowPath,
      `import { acp, defineFlow } from "acpx/flows";
export default defineFlow({ name: "global-model", startAt: "first", nodes: {
  first: acp({ prompt: () => "echo ONE" }),
  second: acp({ prompt: () => "echo TWO" })
}, edges: [{ from: "first", to: "second" }] });`,
    );
    const result = await runCli(
      [
        "--agent",
        `${LOAD_CAPABLE_MOCK_AGENT_COMMAND} --advertise-config-options`,
        "--cwd",
        homeDir,
        "--format",
        "json",
        "--model",
        "fast-model",
        "flow",
        "run",
        flowPath,
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout.trim()) as {
      runDir: string;
      outputs: { first: string; second: string };
      sessionBindings: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(payload.outputs, { first: "ONE", second: "TWO" });
    const [stdoutBinding] = Object.values(payload.sessionBindings);
    assert.equal(Object.keys(payload.sessionBindings).length, 1);
    assert.equal("requestedSettings" in stdoutBinding, false);
    assert.equal("acceptedSettings" in stdoutBinding, false);

    const binding = JSON.parse(
      await fs.readFile(
        path.join(payload.runDir, "sessions", String(stdoutBinding.bundleId), "binding.json"),
        "utf8",
      ),
    ) as {
      acpSessionId: string;
      requestedSettings: unknown;
      acceptedSettings: { model: unknown };
    };
    assert.equal(binding.acpSessionId, stdoutBinding.acpSessionId);
    assert.deepEqual(binding.requestedSettings, { model: "fast-model", configOptions: [] });
    assert.deepEqual(binding.acceptedSettings.model, {
      requested: "fast-model",
      applied: true,
      accepted: "fast-model",
    });
    const steps = JSON.parse(
      await fs.readFile(path.join(payload.runDir, "projections", "steps.json"), "utf8"),
    ) as { session: { acpSessionId: string; requestedSettings: unknown } }[];
    assert.equal(steps.length, 2);
    for (const step of steps) {
      assert.equal(step.session.acpSessionId, binding.acpSessionId);
      assert.deepEqual(step.session.requestedSettings, binding.requestedSettings);
    }
  });
});

test("integration: flow run json output omits configuration option values", async () => {
  await withTempHome(async (homeDir) => {
    const flowPath = path.join(homeDir, "option-output.flow.mjs");
    await fs.writeFile(
      flowPath,
      `import { acp, defineFlow } from "acpx/flows";
export default defineFlow({ name: "option-output", startAt: "ask", nodes: {
  ask: acp({
    configOptions: [{ configId: "reasoning_effort", value: "xhigh" }],
    prompt: () => "echo PONG"
  })
}, edges: [] });`,
    );
    const result = await runCli(
      [
        "--agent",
        `${MOCK_AGENT_COMMAND} --advertise-config-options`,
        "--cwd",
        homeDir,
        "--format",
        "json",
        "flow",
        "run",
        flowPath,
        "--config-option",
        "reasoning_effort=high",
      ],
      homeDir,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.includes("reasoning_effort"), false, result.stdout);
    const payload = JSON.parse(result.stdout.trim()) as {
      runDir: string;
      outputs: { ask: string };
      sessionBindings: Record<string, { bundleId: string }>;
    };
    assert.equal(payload.outputs.ask, "PONG");
    const [stdoutBinding] = Object.values(payload.sessionBindings);
    const binding = JSON.parse(
      await fs.readFile(
        path.join(payload.runDir, "sessions", stdoutBinding.bundleId, "binding.json"),
        "utf8",
      ),
    ) as {
      requestedSettings: { configOptions: Array<{ configId: string; value: string }> };
      acceptedSettings: { configOptions: Array<{ acceptedValue: string }> };
    };
    assert.deepEqual(binding.requestedSettings.configOptions, [
      { configId: "reasoning_effort", value: "high" },
      { configId: "reasoning_effort", value: "xhigh" },
    ]);
    assert.deepEqual(
      binding.acceptedSettings.configOptions.map((option) => option.acceptedValue),
      ["high", "xhigh"],
    );
  });
});
