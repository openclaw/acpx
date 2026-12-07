import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpRuntime, createAgentRegistry, type AcpRuntimeTurn } from "../src/runtime.js";
import { RuntimeTurnSteering, type RuntimeSteerTarget } from "../src/runtime/engine/steer.js";
import { isAgentMessage } from "../src/session/conversation-reducer.js";
import { InMemorySessionStore, withTempDir } from "./runtime-test-helpers.js";

const agentScript = fileURLToPath(new URL("./fixtures/steering-agent.js", import.meta.url));

type Mode = "extension" | "plain";

async function outputText(turn: AcpRuntimeTurn): Promise<string> {
  let text = "";
  for await (const event of turn.events) {
    if (event.type === "text_delta" && (event.stream ?? "output") === "output") {
      text += event.text;
    }
  }
  return text;
}

async function waitFor(file: string): Promise<void> {
  for (let attempt = 0; attempt < 1_000 && !existsSync(file); attempt += 1) {
    await delay(5);
  }
  assert.ok(existsSync(file), `timed out waiting for ${file}`);
}

async function methods(directory: string): Promise<unknown[]> {
  const raw = await fs.readFile(path.join(directory, "wire.jsonl"), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((entry) => entry.method ?? entry.event);
}

async function withSteeringSession(
  mode: Mode,
  run: (context: {
    directory: string;
    turn: AcpRuntimeTurn;
    output: Promise<string>;
    store: InMemorySessionStore;
    release: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir("acpx-steer-running-", async (directory) => {
    const store = new InMemorySessionStore();
    const runtime = createAcpRuntime({
      cwd: directory,
      sessionStore: store,
      agentRegistry: createAgentRegistry({
        overrides: { fixture: [process.execPath, agentScript, directory, mode] },
      }),
      permissionMode: "deny-all",
    });
    try {
      const handle = await runtime.ensureSession({
        sessionKey: "steer",
        agent: "fixture",
        mode: "persistent",
      });
      const turn = runtime.startTurn({
        handle,
        mode: "prompt",
        requestId: "a",
        text: "first task",
      });
      const output = outputText(turn);
      const release = async () => await fs.writeFile(path.join(directory, "release"), "go");
      await run({ directory, turn, output, store, release });
    } finally {
      await runtime.shutdown();
    }
  });
}

async function steerWhenRunning(directory: string, turn: AcpRuntimeTurn, text: string) {
  await turn.promptStarted;
  await waitFor(path.join(directory, "turns-started"));
  return await turn.steer!({ text });
}

test("steer reaches the running turn through _session/steering", async () => {
  await withSteeringSession("extension", async ({ directory, turn, output, store, release }) => {
    assert.deepEqual(await steerWhenRunning(directory, turn, "change course"), {
      status: "injected",
    });
    await release();
    assert.deepEqual(await turn.result, { status: "completed", stopReason: "end_turn" });
    assert.equal(await output, "steered change course");
    assert.equal(existsSync(path.join(directory, "closed")), false, "connection stays pooled");
    const raw = await fs.readFile(path.join(directory, "wire.jsonl"), "utf8");
    assert.match(
      raw,
      /"_session\/steering","text":"change course","idleBehavior":"promptRequired"/u,
    );
    const [record] = store.records.values();
    assert.match(JSON.stringify(record.messages), /change course/u);
    // The tool started before the steer completes in place, not as a second entry.
    const tools = record.messages
      .filter(isAgentMessage)
      .flatMap(({ Agent }) =>
        Agent.content.flatMap((content) =>
          "ToolUse" in content
            ? [[content.ToolUse.name, Agent.tool_results[content.ToolUse.id]?.output]]
            : [],
        ),
      );
    assert.deepEqual(tools, [["slow", "slow result"]]);
  });
});

test("an agent without a steering transport rejects steer and receives nothing", async () => {
  await withSteeringSession("plain", async ({ directory, turn, output, release }) => {
    assert.deepEqual(await steerWhenRunning(directory, turn, "change course"), {
      status: "rejected",
      reason: "unsupported",
    });
    await release();
    assert.deepEqual(await turn.result, { status: "completed", stopReason: "end_turn" });
    assert.equal(await output, "done first task");
    assert.deepEqual(await methods(directory), ["session/prompt"]);
  });
});

test("steer before the prompt is written or after the turn ends sends nothing", async () => {
  await withSteeringSession("extension", async ({ directory, turn, release }) => {
    assert.deepEqual(await turn.steer!({ text: "too early" }), {
      status: "rejected",
      reason: "not_running",
    });
    await turn.promptStarted;
    await release();
    await turn.result;
    assert.deepEqual(await turn.steer!({ text: "too late" }), {
      status: "rejected",
      reason: "not_running",
    });
    assert.deepEqual(await methods(directory), ["session/prompt"]);
  });
});

test("a cancelling turn rejects steer without sending it, and cancel stops a steered turn", async () => {
  await withSteeringSession("extension", async ({ directory, turn }) => {
    await steerWhenRunning(directory, turn, "change course");
    const cancelled = turn.cancel();
    await delay(20);
    assert.deepEqual(await turn.steer!({ text: "again" }), {
      status: "rejected",
      reason: "cancelling",
    });
    await cancelled;
    assert.deepEqual(await turn.result, { status: "cancelled", stopReason: "cancelled" });
    assert.deepEqual(await methods(directory), [
      "session/prompt",
      "_session/steering",
      "session/cancel",
      "turn-cancelled",
    ]);
  });
});

for (const outcome of ["promptRequired", "startedNewTurn"]) {
  test(`steer racing turn completion (${outcome}) leaves no detached turn`, async () => {
    await withSteeringSession("extension", async ({ directory, turn, output }) => {
      await fs.writeFile(path.join(directory, "steer-outcome"), outcome);
      assert.deepEqual(await steerWhenRunning(directory, turn, "change course"), {
        status: "rejected",
        reason: "not_running",
      });
      assert.deepEqual(await turn.result, { status: "completed", stopReason: "end_turn" });
      assert.equal(await output, "done first task");
      const expected =
        outcome === "startedNewTurn"
          ? [
              "session/prompt",
              "_session/steering",
              "session/cancel",
              "turn-cancelled",
              "detached-turn-ended",
            ]
          : ["session/prompt", "_session/steering"];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if ((await methods(directory)).length >= expected.length) {
          break;
        }
        await delay(10);
      }
      assert.deepEqual(await methods(directory), expected);
      if (outcome === "startedNewTurn") {
        // Unowned agent work must not reach a later turn: the connection is closed.
        await waitFor(path.join(directory, "closed"));
      }
    });
  });
}

function unitTarget(answer: Promise<string | undefined>): RuntimeSteerTarget {
  const target = {
    client: {
      hasActivePrompt: () => true,
      isSessionCancelling: () => false,
      supportsSessionSteering: () => true,
      steerSession: async () => await answer,
      cancel: async () => {},
    },
    sessionId: "session",
    conversation: { messages: [] },
    authority: {},
  };
  return target as unknown as RuntimeSteerTarget;
}

for (const [name, answer, message] of [
  ["is not answered", new Promise<never>(() => {}), /did not answer .* within 20ms/u],
  ["gets an unknown answer", Promise.resolve("queued"), /answered .* with queued/u],
] as const) {
  test(`a steer that ${name} reports unconfirmed delivery and retires the connection`, async () => {
    const steering = new RuntimeTurnSteering(20);
    steering.start(unitTarget(answer));
    const result = { stopReason: "end_turn", source: "rpc" } as const;
    await assert.rejects(steering.steer({ text: "change course" }), (error: Error) => {
      assert.match(error.message, message);
      assert.match(error.message, /delivery is unconfirmed\. Await or cancel this turn/u);
      return true;
    });
    assert.deepEqual(await steering.finish(Promise.resolve(result)), result);
    assert.equal(steering.retiresConnection, true);
  });
}
