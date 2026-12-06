import assert from "node:assert/strict";
import test from "node:test";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { classifyPermissionDecision, resolvePermissionRequest } from "../src/permissions.js";

type PermissionChoice = RequestPermissionRequest["options"][number];

function makeRequest(options: PermissionChoice[]): RequestPermissionRequest {
  return {
    sessionId: "session-1",
    toolCall: { toolCallId: "tool-1", kind: "execute", title: "Run tests" },
    options,
  };
}

test("resolvePermissionRequest approves with allow_once before allow_always", () => {
  const request = makeRequest([
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Once", kind: "allow_once" },
  ]);
  assert.deepEqual(resolvePermissionRequest(request), {
    outcome: { outcome: "selected", optionId: "once" },
  });
});

test("resolvePermissionRequest falls back to allow_always", () => {
  const request = makeRequest([
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
  ]);
  assert.deepEqual(resolvePermissionRequest(request), {
    outcome: { outcome: "selected", optionId: "always" },
  });
});

test("resolvePermissionRequest cancels when the agent offers no allow option", () => {
  const request = makeRequest([{ optionId: "reject", name: "Reject", kind: "reject_once" }]);
  assert.deepEqual(resolvePermissionRequest(request), { outcome: { outcome: "cancelled" } });
});

test("classifyPermissionDecision maps selected outcomes to approved, denied, or cancelled", () => {
  const request = makeRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]);
  const select = (optionId: string) => ({ outcome: { outcome: "selected" as const, optionId } });
  assert.equal(classifyPermissionDecision(request, select("allow")), "approved");
  assert.equal(classifyPermissionDecision(request, select("reject")), "denied");
  assert.equal(classifyPermissionDecision(request, select("missing")), "cancelled");
  assert.equal(
    classifyPermissionDecision(request, { outcome: { outcome: "cancelled" } }),
    "cancelled",
  );
});
