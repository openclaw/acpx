import assert from "node:assert/strict";
import test from "node:test";
import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { codexPermissionNotice, isLegacyZedCodexAcpInvocation } from "../src/acp/codex-compat.js";

const CODEX_AGENT = "@agentclientprotocol/codex-acp";
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const SELECTED: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "allow" } };

test("isLegacyZedCodexAcpInvocation matches the zed-industries codex-acp package", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("npx -y @zed-industries/codex-acp"), true);
});

test("isLegacyZedCodexAcpInvocation rejects the current agentclientprotocol package", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("npx -y @agentclientprotocol/codex-acp"), false);
});

test("isLegacyZedCodexAcpInvocation rejects an unrelated agent command", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("claude"), false);
});

test("codexPermissionNotice warns only when Codex receives a cancellation", () => {
  assert.equal(
    codexPermissionNotice(CANCELLED, CODEX_AGENT),
    "No matching permission option was available. The request was safely cancelled; Codex may end the current turn.",
  );
  assert.equal(codexPermissionNotice(SELECTED, CODEX_AGENT), undefined);
  assert.equal(codexPermissionNotice(CANCELLED, "claude"), undefined);
});
