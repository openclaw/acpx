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
  terminateQueueOwnerForSession,
  tryAcquireQueueOwnerLease,
  trySubmitToRunningOwner,
  type SubmitToQueueOwnerOptions,
} from "../src/session/queue/ipc.js";
import { readQueueOwnerRecord } from "../src/session/queue/lease-store.js";
import { queueLockFilePath } from "../src/session/queue/paths.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";

const AGENT = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

type SharedRuntime = ReturnType<typeof createSharedAcpRuntime>;

async function withSharedSession(
  check: (fixture: {
    handle: AcpRuntimeHandle;
    connect: () => SharedRuntime;
    start: (requestId: string, text: string, client?: SharedRuntime) => AcpRuntimeTurn;
    recover: (requestId: string, text: string) => AcpRuntimeTurn;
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
    const recover = (requestId: string, text: string) =>
      runtime.startTurn({ handle, requestId, text, mode: "prompt", recoverRequest: true });
    try {
      await check({
        handle,
        connect,
        start,
        recover,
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
      overrides?: Partial<SubmitToQueueOwnerOptions>,
    ) => { result: ReturnType<typeof trySubmitToRunningOwner>; accepted: Promise<void> };
  }) => Promise<void>,
  ownerOptions?: Parameters<typeof SessionQueueOwner.start>[2],
): Promise<void> {
  await withTempHome("acpx-request-retry-", async () => {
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
      ownerOptions,
    );
    const submit = (
      requestId: string,
      waitForCompletion = true,
      overrides: Partial<SubmitToQueueOwnerOptions> = {},
    ) => {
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
        ...overrides,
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
      await assert.rejects(submit("new", true, { recoverRequest: true }).result, {
        detailCode: "QUEUE_REQUEST_OUTCOME_UNKNOWN",
      });
    });
  },
);

async function finishTask(
  owner: SessionQueueOwner,
  requestId: string,
  stopReason: "end_turn" | "max_tokens" = "end_turn",
): Promise<void> {
  const task = await owner.nextTask(1_000);
  assert(task);
  assert.equal(task.requestId, requestId);
  task.send({
    type: "result",
    requestId,
    result: {
      stopReason,
      sessionId: requestId,
      permissionStats: { requested: 0, approved: 0, denied: 0, cancelled: 0 },
      resumed: false,
      record: makeSessionRecord({
        acpxRecordId: requestId,
        acpSessionId: requestId,
        agentCommand: "mock",
        cwd: "/",
      }),
    },
  });
  task.close();
  owner.completeTask(task);
}

async function assertStopReason(
  result: ReturnType<typeof trySubmitToRunningOwner>,
  stopReason: string,
): Promise<void> {
  const outcome = await result;
  assert(outcome && "stopReason" in outcome);
  assert.equal(outcome.stopReason, stopReason);
}

/** Makes a running owner's lease look like v0.27.4, which lacks sharedRuntimeRetry. */
async function removeRetryCapability(sessionId: string): Promise<void> {
  const lockPath = queueLockFilePath(sessionId);
  const { sharedRuntimeRetry, ...legacy } = JSON.parse(await fs.readFile(lockPath, "utf8"));
  assert.equal(sharedRuntimeRetry, true);
  assert.equal(legacy.sharedRuntime, true);
  await fs.writeFile(`${lockPath}.legacy`, JSON.stringify(legacy));
  await fs.rename(`${lockPath}.legacy`, lockPath);
}

test(
  "an owner without sharedRuntimeRetry receives ordinary submissions and refuses recovery",
  { timeout: 10_000 },
  async () => {
    const sessionId = "legacy-owner-no-retry";
    await withQueueOwner(sessionId, async ({ owner, submit }) => {
      await removeRetryCapability(sessionId);
      const shared = { requireSharedRuntime: true };

      await assert.rejects(submit("turn", true, { ...shared, recoverRequest: true }).result, {
        detailCode: "QUEUE_SHARED_RUNTIME_RETRY_UNSUPPORTED",
        retryable: false,
      });
      assert.equal(owner.queueDepth(), 0);

      const first = submit("turn", true, shared);
      await finishTask(owner, "turn");
      await assertStopReason(first.result, "end_turn");
      // The retry flag was not sent, so a settled ID runs again as it did before.
      const second = submit("turn", true, shared);
      await finishTask(owner, "turn", "max_tokens");
      await assertStopReason(second.result, "max_tokens");
    });
  },
);

test("fresh shared turns work with a retained older owner", { timeout: 30_000 }, async () => {
  await withSharedSession(async ({ handle, start, recover, startedRequests }) => {
    assert.equal((await start("first", "echo first").result).status, "completed");
    assert(handle.acpxRecordId);
    await removeRetryCapability(handle.acpxRecordId);

    const recovery = await recover("first", "echo first").result;
    assert(recovery.status === "failed");
    assert.equal(recovery.error.detailCode, "QUEUE_SHARED_RUNTIME_RETRY_UNSUPPORTED");
    assert.equal((await start("second", "echo second").result).status, "completed");
    assert.deepEqual(await startedRequests(), ["first", "second"]);
  });
});

test("recovery never runs a prompt on a replaced owner", { timeout: 60_000 }, async () => {
  await withSharedSession(async ({ handle, start, recover, startedRequests }) => {
    const assertUnknown = async () => {
      const result = await recover("turn", "echo once").result;
      assert(result.status === "failed");
      assert.equal(result.error.detailCode, "QUEUE_REQUEST_OUTCOME_UNKNOWN");
      assert.equal(result.error.retryable, false);
    };
    assert(handle.acpxRecordId);
    await assertUnknown();
    assert.equal(await readQueueOwnerRecord(handle.acpxRecordId), undefined);

    const original = await start("turn", "echo once").result;
    assert.equal(original.status, "completed");
    assert.deepEqual(await recover("turn", "echo once").result, original);

    await terminateQueueOwnerForSession(handle.acpxRecordId);
    await assertUnknown();
    assert.equal((await start("next", "echo next").result).status, "completed");
    await assertUnknown();
    assert.deepEqual(await startedRequests(), ["turn", "next"]);
  });
});

test("recovery follows known turns and rejects unknown ones", { timeout: 10_000 }, async () => {
  await withQueueOwner(
    "recover-known",
    async ({ owner, submit }) => {
      const recover = (requestId: string) => submit(requestId, true, { recoverRequest: true });
      const unknown = { detailCode: "QUEUE_REQUEST_OUTCOME_UNKNOWN", retryable: false };
      await assert.rejects(recover("evicted").result, unknown);
      assert.equal(owner.queueDepth(), 0);

      const evicted = submit("evicted");
      await evicted.accepted;
      const following = recover("evicted");
      await following.accepted;
      assert.equal(owner.queueDepth(), 1);
      await finishTask(owner, "evicted");
      await assertStopReason(evicted.result, "end_turn");
      await assertStopReason(following.result, "end_turn");
      await assertStopReason(recover("evicted").result, "end_turn");

      const kept = submit("kept");
      await finishTask(owner, "kept");
      await kept.result;
      await assert.rejects(recover("evicted").result, unknown);
      assert.equal(owner.queueDepth(), 0);
    },
    { maxQueueDepth: 16, maxRetainedSubmissions: 1 },
  );
});

test("overloaded submissions do not evict retained outcomes", { timeout: 10_000 }, async () => {
  await withQueueOwner(
    "retry-overload",
    async ({ owner, submit }) => {
      const kept = submit("kept");
      await finishTask(owner, "kept", "max_tokens");
      await kept.result;

      const queued = submit("queued");
      await queued.accepted;
      for (const requestId of ["rejected-1", "rejected-2"]) {
        await assert.rejects(submit(requestId).result, { detailCode: "QUEUE_OWNER_OVERLOADED" });
      }
      await assertStopReason(submit("kept").result, "max_tokens");
      await assert.rejects(submit("rejected-1", true, { recoverRequest: true }).result, {
        detailCode: "QUEUE_REQUEST_OUTCOME_UNKNOWN",
      });

      await finishTask(owner, "queued");
      await queued.result;
      // A rejected ID was never admitted, so submitting it again runs it.
      const readmitted = submit("rejected-1");
      await finishTask(owner, "rejected-1");
      await assertStopReason(readmitted.result, "end_turn");
    },
    { maxQueueDepth: 1, maxRetainedSubmissions: 1 },
  );
});

test(
  "an ordinary client can reuse an ID after a retry-capable turn settles",
  { timeout: 10_000 },
  async () => {
    await withQueueOwner("retry-mixed-clients", async ({ owner, submit }) => {
      const ordinary = () => submit("turn", true, { rejoinOnDuplicate: false });
      const duplicate = { detailCode: "QUEUE_REQUEST_DUPLICATE" };

      const original = submit("turn");
      await original.accepted;
      await assert.rejects(ordinary().result, duplicate, "a live ID stays reserved");
      await finishTask(owner, "turn");
      await assertStopReason(original.result, "end_turn");

      const reused = ordinary();
      await reused.accepted;
      assert.equal(owner.queueDepth(), 1);
      await assert.rejects(ordinary().result, duplicate, "a live ID stays reserved");
      await assertStopReason(submit("turn").result, "end_turn");
      await finishTask(owner, "turn", "max_tokens");
      await assertStopReason(reused.result, "max_tokens");

      // The ordinary turn neither replaces nor removes the retained outcome.
      await assertStopReason(submit("turn").result, "end_turn");
      assert.equal(owner.queueDepth(), 0);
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
