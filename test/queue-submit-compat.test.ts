import assert from "node:assert/strict";
import test from "node:test";
import {
  releaseQueueOwnerLease,
  tryAcquireQueueOwnerLease,
  trySubmitToRunningOwner,
} from "../src/session/queue/ipc.js";
import { closeServer, createSingleRequestServer, listenServer } from "./queue-test-helpers.js";
import { withTempHome } from "./runtime-test-helpers.js";

test("submit requests keep the permission field released owners require", async () => {
  // v0.23.0 and older owners reject submit_prompt without permissionMode.
  await withTempHome("acpx-submit-compat-", async () => {
    const lease = await tryAcquireQueueOwnerLease("submit-compat");
    assert(lease);
    let received: Record<string, unknown> | undefined;
    const server = createSingleRequestServer((socket, request) => {
      received = request;
      socket.destroy();
    });
    try {
      await listenServer(server, lease.socketPath);
      await trySubmitToRunningOwner({
        sessionId: lease.sessionId,
        requestId: "compat-request",
        message: "hi",
        waitForCompletion: false,
        outputFormatter: { setContext() {}, onAcpMessage() {}, onError() {}, flush() {} },
      }).catch(() => undefined);
      assert.equal(received?.type, "submit_prompt");
      assert.equal(received?.permissionMode, "approve-all");
    } finally {
      await closeServer(server);
      await releaseQueueOwnerLease(lease);
    }
  });
});
