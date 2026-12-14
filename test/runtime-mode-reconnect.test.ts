import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAcpRuntime, createAgentRegistry, createFileSessionStore } from "../src/runtime.js";

const peer = fileURLToPath(
  new URL(
    `./fixtures/control-authority-agent${path.extname(fileURLToPath(import.meta.url))}`,
    import.meta.url,
  ),
);

// Each agent process starts in mode "auto" and reports its mode on session/load, so a
// reconnect shows whether an explicitly selected mode survives into the prompt.
async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-mode-reconnect-"));
  const store = createFileSessionStore({ stateDir: path.join(root, "state") });
  const pids: number[] = [];
  const options = {
    cwd: root,
    sessionStore: store,
    agentRegistry: createAgentRegistry({
      overrides: {
        fixture: [process.execPath, "--import", import.meta.resolve("tsx"), peer, root, "config"],
      },
    }),
    permissionMode: "deny-all" as const,
    processLifecycle: {
      onSpawned: async ({ pid }: { pid: number }) => {
        pids.push(pid);
      },
    },
  };
  let runtime = createAcpRuntime(options);
  t.after(async () => {
    await runtime.shutdown();
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(root, "received.jsonl"), "");
  const handle = await runtime.ensureSession({
    sessionKey: "mode-reconnect",
    agent: "fixture",
    mode: "persistent",
  });
  return {
    get runtime() {
      return runtime;
    },
    handle,
    mark: (name: string) => fs.writeFile(path.join(root, name), "enabled"),
    unmark: (name: string) => fs.rm(path.join(root, name), { force: true }),
    async controls() {
      return (await fs.readFile(path.join(root, "received.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const { method, value } = JSON.parse(line) as { method: string; value: string };
          return `${method}:${value}`;
        });
    },
    sessions: async () => await fs.readFile(path.join(root, "sessions.jsonl"), "utf8"),
    saved: async () => await store.load(handle.acpxRecordId!),
    promptSent: () => existsSync(path.join(root, "prompt-effects.jsonl")),
    /** Starts a new agent process, as a host that reattaches each turn does. */
    async restart() {
      await runtime.shutdown();
      runtime = createAcpRuntime(options);
    },
    async turn(text: string) {
      const turn = runtime.startTurn({ handle, text, mode: "prompt", requestId: text });
      let output = "";
      for await (const event of turn.events) {
        if (event.type === "text_delta") {
          output += event.text;
        }
      }
      return { output, result: await turn.result };
    },
  };
}

test("a reconnect restores an explicit mode the loaded session dropped before the prompt", async (t) => {
  const context = await fixture(t);
  const { handle } = context;
  await context.runtime.setMode({ handle, mode: "plan" });
  await context.runtime.setConfigOption({ handle, key: "effort", value: "high" });
  await context.restart();

  const { output, result } = await context.turn("report-mode");

  assert.equal(result.status, "completed");
  assert.equal(output, "plan");
  // The loaded session starts in "auto", so the mode is restored before other saved controls.
  assert.deepEqual(await context.controls(), [
    "session/set_mode:plan",
    "session/set_config_option:high",
    "session/set_mode:plan",
    "session/set_config_option:high",
  ]);
  assert.equal(await context.sessions(), '"new"\n"load"\n');
  const saved = await context.saved();
  assert.equal(saved?.acpx?.desired_mode_id, "plan");
  assert.equal(saved?.acpx?.current_mode_id, "plan");
});

test("a rejected mode restore fails the turn before the prompt and keeps the preference", async (t) => {
  const context = await fixture(t);
  const { handle } = context;
  await context.runtime.setMode({ handle, mode: "plan" });
  await context.mark("retired-plan");
  await context.restart();

  const rejected = await context.turn("report-mode");

  assert.equal(rejected.result.status, "failed");
  assert.match(
    rejected.result.status === "failed" ? rejected.result.error.message : "",
    /Failed to replay saved session mode plan/,
  );
  assert.equal(rejected.output, "");
  assert.equal(context.promptSent(), false);
  assert.equal((await context.saved())?.acpx?.desired_mode_id, "plan");

  await context.unmark("retired-plan");
  await context.restart();
  const retried = await context.turn("report-mode");
  assert.equal(retried.result.status, "completed");
  assert.equal(retried.output, "plan");
  assert.deepEqual(await context.controls(), [
    "session/set_mode:plan",
    "session/set_mode:plan",
    "session/set_mode:plan",
  ]);
});

test("a reconnect sends no mode when the loaded session already reports the explicit mode", async (t) => {
  const context = await fixture(t);
  const { handle } = context;
  await context.mark("remember-mode");
  await context.runtime.setMode({ handle, mode: "plan" });
  await context.restart();

  const { output, result } = await context.turn("report-mode");

  assert.equal(result.status, "completed");
  assert.equal(output, "plan");
  assert.deepEqual(await context.controls(), ["session/set_mode:plan"]);
  assert.equal(await context.sessions(), '"new"\n"load"\n');
});

test("a reconnect keeps the agent's mode when no mode was selected", async (t) => {
  const context = await fixture(t);
  await context.restart();

  const { output, result } = await context.turn("report-mode");

  assert.equal(result.status, "completed");
  assert.equal(output, "auto");
  assert.deepEqual(await context.controls(), []);
});

test("a reconnect keeps a mode the agent switched to on its own", async (t) => {
  const context = await fixture(t);
  const { handle } = context;
  await context.runtime.setMode({ handle, mode: "plan" });
  const switched = await context.turn("switch-mode auto");
  assert.equal(switched.result.status, "completed");
  assert.equal((await context.saved())?.acpx?.current_mode_id, "auto");
  await context.restart();

  const { output, result } = await context.turn("report-mode");

  assert.equal(result.status, "completed");
  assert.equal(output, "auto");
  // Only the explicit change reaches the agent; the agent's own switch is not undone.
  assert.deepEqual(await context.controls(), ["session/set_mode:plan"]);
  assert.equal((await context.saved())?.acpx?.desired_mode_id, "plan");
});
