import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createSharedAcpRuntime,
  createAgentRegistry,
  type AcpRuntimeHandle,
  type AcpRuntimeTurn,
  type AcpRuntimeTurnResult,
} from "../src/runtime.js";
import { DISCARD_OUTPUT_FORMATTER } from "../src/session/execution/discard-output.js";
import {
  SessionQueueOwner,
  releaseQueueOwnerLease,
  tryAcquireQueueOwnerLease,
  trySubmitToRunningOwner,
} from "../src/session/queue/ipc.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";

const AGENT = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

type SharedRuntime = ReturnType<typeof createSharedAcpRuntime>;

async function withSharedSession(
  check: (fixture: {
    connect: () => SharedRuntime;
    start: (requestId: string, text: string, client?: SharedRuntime) => AcpRuntimeTurn;
    startedRequests: () => Promise<string[]>;
  }) => Promise<void>,
): Promise<void> {
  await withTempHome("acpx-request-retry-", async (home) => {
    const argv = [process.execPath, AGENT, "--supports-load-session"];
    const connect = () =>
      createSharedAcpRuntime({
        cwd: home,
        agentRegistry: createAgentRegistry({ overrides: { mock: argv } }),
        permissionMode: "deny-all",
        ttlMs: 60_000,
      });
    const runtime = connect();
    const handle = await runtime.ensureSession({
      sessionKey: "shared",
      agent: "mock",
      mode: "persistent",
    });
    const start = (requestId: string, text: string, client = runtime) =>
      client.startTurn({ handle, requestId, text, mode: "prompt" });
    try {
      await check({
        connect,
        start,
        startedRequests: async () => {
          assert.equal((await start("last", "echo last").result).status, "completed");
          return await startedBefore(runtime, handle, "last");
        },
      });
    } finally {
      await runtime.close({ handle, reason: "test finished" });
      await runtime.shutdown();
    }
  });
}

async function startedBefore(
  runtime: SharedRuntime,
  handle: AcpRuntimeHandle,
  lastRequestId: string,
): Promise<string[]> {
  const started: string[] = [];
  const signal = AbortSignal.timeout(10_000);
  for await (const event of runtime.watchSession({ handle, signal })) {
    if (event.type !== "turn_started") {
      continue;
    }
    if (event.requestId === lastRequestId) {
      return started;
    }
    started.push(event.requestId);
  }
  throw new Error(`Watch ended before ${lastRequestId} started`);
}

function assertDuplicate(result: AcpRuntimeTurnResult): void {
  assert(result.status === "failed");
  assert.equal(result.error.detailCode, "QUEUE_REQUEST_DUPLICATE");
  assert.equal(result.error.retryable, false);
  assert.match(result.error.message, /use a new requestId/i);
}

test("a retry follows the running turn without running it again", { timeout: 30_000 }, async () => {
  await withSharedSession(async ({ start, startedRequests }) => {
    const original = start("turn", "stream-sleep 1000 running");
    await original.promptStarted;
    const retry = start("turn", "stream-sleep 1000 running");
    const result = await original.result;
    assert.equal(result.status, "completed");
    assert.deepEqual(await retry.result, result);
    await retry.promptStarted;
    assert.deepEqual(await startedRequests(), ["turn"]);
  });
});

test("a retry follows a queued turn without running it again", { timeout: 30_000 }, async () => {
  await withSharedSession(async ({ start, startedRequests }) => {
    const blocker = start("blocker", "sleep 1000");
    await blocker.promptStarted;
    const original = start("queued", "echo queued");
    const retry = start("queued", "echo queued");
    const result = await original.result;
    assert.equal(result.status, "completed");
    assert.deepEqual(await retry.result, result);
    await retry.promptStarted;
    assert.deepEqual(await startedRequests(), ["blocker", "queued"]);
  });
});

test(
  "a retry after the turn finished returns its recorded result and replays promptStarted",
  { timeout: 30_000 },
  async () => {
    await withSharedSession(async ({ start, startedRequests }) => {
      const original = start("turn", "echo once");
      await original.promptStarted;
      const result = await original.result;
      assert.equal(result.status, "completed");

      const retry = start("turn", "echo once");
      await retry.promptStarted;
      assert.deepEqual(await retry.result, result);
      assert.deepEqual(await startedRequests(), ["turn"]);
    });
  },
);

test("a request ID reused with a different prompt never runs", { timeout: 30_000 }, async () => {
  await withSharedSession(async ({ start, startedRequests }) => {
    const original = start("turn", "sleep 1000");
    await original.promptStarted;
    assertDuplicate(await start("turn", "echo different").result);
    assert.equal((await original.result).status, "completed");
    assertDuplicate(await start("turn", "echo different").result);
    assert.deepEqual(await startedRequests(), ["turn"]);
  });
});

test("either caller can disconnect without cancelling the turn", { timeout: 30_000 }, async () => {
  await withSharedSession(async ({ connect, start, startedRequests }) => {
    const submitter = connect();
    const original = start("turn", "sleep 1500", submitter);
    await original.promptStarted;
    const retrier = connect();
    const detachedRetry = start("turn", "sleep 1500", retrier);
    await detachedRetry.promptStarted;
    const retry = start("turn", "sleep 1500");
    await retry.promptStarted;

    await Promise.all([submitter.shutdown(), retrier.shutdown()]);
    assert.equal((await original.result).status, "failed");
    assert.equal((await detachedRetry.result).status, "failed");
    assert.equal((await retry.result).status, "completed");
    assert.deepEqual(await startedRequests(), ["turn"]);
  });
});

async function withQueueOwner(
  sessionId: string,
  check: (fixture: {
    owner: SessionQueueOwner;
    submit: (
      requestId: string,
      waitForCompletion?: boolean,
    ) => { result: ReturnType<typeof trySubmitToRunningOwner>; accepted: Promise<void> };
  }) => Promise<void>,
): Promise<void> {
  await withTempHome("acpx-request-retry-", async () => {
    const lease = await tryAcquireQueueOwnerLease(sessionId);
    assert(lease);
    const owner = await SessionQueueOwner.start(lease, {
      cancelPrompt: async () => false,
      steerPrompt: async () => {},
      closeSession: async () => false,
      setSessionMode: async () => {},
      setSessionModel: async () => undefined,
      setSessionConfigOption: async () => ({ configOptions: [] }),
    });
    const submit = (requestId: string, waitForCompletion = true) => {
      let accept!: () => void;
      const accepted = new Promise<void>((resolve) => {
        accept = resolve;
      });
      const result = trySubmitToRunningOwner({
        sessionId,
        requestId,
        rejoinOnDuplicate: true,
        message: requestId,
        waitForCompletion,
        permissionMode: "deny-all",
        outputFormatter: DISCARD_OUTPUT_FORMATTER,
        onQueueAccepted: accept,
      });
      void result.catch(() => {});
      return { result, accepted };
    };
    try {
      await check({ owner, submit });
    } finally {
      await owner.close();
      await releaseQueueOwnerLease(lease);
    }
  });
}

test("retries receive the outcome of a fire-and-forget request", { timeout: 10_000 }, async () => {
  const sessionId = "retry-no-wait";
  await withQueueOwner(sessionId, async ({ owner, submit }) => {
    const queued = { queued: true, sessionId, requestId: "turn" };
    assert.deepEqual(await submit("turn", false).result, queued);
    const task = await owner.nextTask(1_000);
    assert(task);
    const live = submit("turn");
    await live.accepted;
    assert.deepEqual(await submit("turn", false).result, queued);

    const record = makeSessionRecord({
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: "mock",
      cwd: "/",
      messages: ["Resume"],
    });
    task.send({
      type: "result",
      requestId: "turn",
      result: {
        stopReason: "end_turn",
        sessionId,
        permissionStats: { requested: 0, approved: 0, denied: 0, cancelled: 0 },
        resumed: false,
        record,
      },
    });
    task.close();
    owner.completeTask(task);

    const followed = await live.result;
    assert(followed && "record" in followed);
    assert.deepEqual(followed.record.messages, ["Resume"]);
    const replayed = await submit("turn").result;
    assert(replayed && "record" in replayed);
    assert.equal(replayed.stopReason, "end_turn");
    assert.deepEqual(replayed.record.messages, [], "owners must not retain history per request");
    assert.equal(owner.queueDepth(), 0);
  });
});

test(
  "retries receive recorded failures, including during shutdown",
  { timeout: 10_000 },
  async () => {
    await withQueueOwner("retry-failures", async ({ owner, submit }) => {
      const failing = submit("failing");
      const task = await owner.nextTask(1_000);
      assert(task);
      task.send({
        type: "error",
        requestId: "failing",
        code: "RUNTIME",
        detailCode: "EXPECTED_FAILURE",
        origin: "runtime",
        message: "failed",
      });
      task.close();
      owner.completeTask(task);
      await assert.rejects(failing.result, { detailCode: "EXPECTED_FAILURE" });
      await assert.rejects(submit("failing").result, { detailCode: "EXPECTED_FAILURE" });
      assert.equal(owner.queueDepth(), 0);

      const pending = submit("pending");
      await pending.accepted;
      owner.beginShutdown();
      const shutdown = { detailCode: "QUEUE_OWNER_SHUTTING_DOWN" };
      await assert.rejects(pending.result, shutdown);
      await assert.rejects(submit("pending").result, shutdown);
      await assert.rejects(submit("new").result, { detailCode: "QUEUE_OWNER_CLOSED" });
    });
  },
);

test(
  "legacy v0.27.4 owner without sharedRuntimeRetry fails fast before dispatch",
  { timeout: 10_000 },
  async () => {
    await withTempHome("acpx-legacy-owner-", async () => {
      const sessionId = "legacy-owner-no-retry";
      const lease = await tryAcquireQueueOwnerLease(sessionId);
      assert(lease);
      const owner = await SessionQueueOwner.start(lease, {
        cancelPrompt: async () => false,
        steerPrompt: async () => {},
        closeSession: async () => false,
        setSessionMode: async () => {},
        setSessionModel: async () => undefined,
        setSessionConfigOption: async () => ({ configOptions: [] }),
      });
      try {
        // Simulate a retained v0.27.4 owner record (has sharedRuntime, lacks sharedRuntimeRetry).
        await fs.writeFile(
          lease.lockPath,
          JSON.stringify({
            pid: process.pid,
            sessionId,
            socketPath: lease.socketPath,
            createdAt: lease.createdAt,
            heartbeatAt: new Date().toISOString(),
            ownerGeneration: lease.ownerGeneration,
            ...(lease.processIdentity ? { processIdentity: lease.processIdentity } : {}),
            queueDepth: 0,
            sharedRuntime: true,
            sessionWatch: true,
            persistsControlState: true,
          }),
        );

        await assert.rejects(
          trySubmitToRunningOwner({
            sessionId,
            requestId: "turn",
            requireSharedRuntime: true,
            rejoinOnDuplicate: true,
            message: "echo once",
            waitForCompletion: true,
            permissionMode: "deny-all",
            outputFormatter: DISCARD_OUTPUT_FORMATTER,
          }),
          { detailCode: "QUEUE_SHARED_RUNTIME_RETRY_UNSUPPORTED" },
        );
        // Ordinary non-retry submissions still work against the legacy owner.
        const ordinary = trySubmitToRunningOwner({
          sessionId,
          requestId: "ordinary",
          requireSharedRuntime: true,
          message: "echo ordinary",
          waitForCompletion: false,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
        });
        assert.deepEqual(await ordinary, { queued: true, sessionId, requestId: "ordinary" });
      } finally {
        await owner.close();
        await releaseQueueOwnerLease(lease);
      }
    });
  },
);

test(
  "ordinary non-retry submissions are not retained after settlement and retry retention is bounded",
  { timeout: 10_000 },
  async () => {
    await withTempHome("acpx-bounded-retention-", async () => {
      const sessionId = "bounded-retention";
      const lease = await tryAcquireQueueOwnerLease(sessionId);
      assert(lease);
      const owner = await SessionQueueOwner.start(
        lease,
        {
          cancelPrompt: async () => false,
          steerPrompt: async () => {},
          closeSession: async () => false,
          setSessionMode: async () => {},
          setSessionModel: async () => undefined,
          setSessionConfigOption: async () => ({ configOptions: [] }),
        },
        { maxQueueDepth: 16, maxRetainedSubmissions: 2 },
      );
      const settle = async (requestId: string, promptStarted = true) => {
        const task = await owner.nextTask(1_000);
        assert(task);
        assert.equal(task.requestId, requestId);
        if (promptStarted) {
          task.send({ type: "prompt_started", requestId });
        }
        const record = makeSessionRecord({
          acpxRecordId: sessionId,
          acpSessionId: sessionId,
          agentCommand: "mock",
          cwd: "/",
        });
        task.send({
          type: "result",
          requestId,
          result: {
            stopReason: "end_turn",
            sessionId,
            permissionStats: { requested: 0, approved: 0, denied: 0, cancelled: 0 },
            resumed: false,
            record,
          },
        });
        task.close();
        owner.completeTask(task);
      };
      try {
        // 1. Ordinary submission (no rejoinOnDuplicate): not retained after settlement.
        const ord1 = trySubmitToRunningOwner({
          sessionId,
          requestId: "ord",
          message: "first",
          waitForCompletion: true,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
        });
        await settle("ord");
        await ord1;
        // Reusing "ord" after settlement runs as new work for ordinary clients.
        const ord2 = trySubmitToRunningOwner({
          sessionId,
          requestId: "ord",
          message: "second",
          waitForCompletion: true,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
        });
        await settle("ord");
        await ord2;

        // 2. Bounded retry retention (maxRetainedSubmissions = 2): r1 is evicted once r3 settles.
        for (const id of ["r1", "r2", "r3"]) {
          const p = trySubmitToRunningOwner({
            sessionId,
            requestId: id,
            rejoinOnDuplicate: true,
            message: id,
            waitForCompletion: true,
            permissionMode: "deny-all",
            outputFormatter: DISCARD_OUTPUT_FORMATTER,
          });
          await settle(id);
          await p;
        }
        // r2 and r3 replay without queueing a new task; r1 was evicted and enqueues anew.
        let r2Started = false;
        const r2Replay = await trySubmitToRunningOwner({
          sessionId,
          requestId: "r2",
          rejoinOnDuplicate: true,
          message: "r2",
          waitForCompletion: true,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
          onPromptStarted: () => {
            r2Started = true;
          },
        });
        assert(r2Replay && "stopReason" in r2Replay);
        assert.equal(r2Started, true, "settled retry must replay prompt_started");

        const r1New = trySubmitToRunningOwner({
          sessionId,
          requestId: "r1",
          rejoinOnDuplicate: true,
          message: "r1",
          waitForCompletion: true,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
        });
        await settle("r1", false);
        await r1New;

        // Settled turn that never wrote its prompt must NOT replay prompt_started.
        let r1Started = false;
        await trySubmitToRunningOwner({
          sessionId,
          requestId: "r1",
          rejoinOnDuplicate: true,
          message: "r1",
          waitForCompletion: true,
          permissionMode: "deny-all",
          outputFormatter: DISCARD_OUTPUT_FORMATTER,
          onPromptStarted: () => {
            r1Started = true;
          },
        });
        assert.equal(r1Started, false);
      } finally {
        await owner.close();
        await releaseQueueOwnerLease(lease);
      }
    });
  },
);
