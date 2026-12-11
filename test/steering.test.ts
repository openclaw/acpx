import assert from "node:assert/strict";
import test from "node:test";
import { resolveSteeringMethod } from "../src/acp/steering.js";

const antigravityCapabilities = { _meta: { antigravity: { tier: true } } };

for (const [label, facts, expected] of [
  ["no initialize result", undefined, undefined],
  [
    "agy acp 1.5.25",
    {
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
      agentCapabilities: antigravityCapabilities,
    },
    "session/prompt",
  ],
  [
    "agy acp 1.5.0",
    { agentInfo: { name: "x", version: "v1.5.0" }, agentCapabilities: antigravityCapabilities },
    "session/prompt",
  ],
  [
    "agy acp 1.4.9 queues prompts",
    { agentInfo: { name: "x", version: "1.4.9" }, agentCapabilities: antigravityCapabilities },
    undefined,
  ],
  [
    "agy acp 2.0.0",
    { agentInfo: { name: "x", version: "2.0.0" }, agentCapabilities: antigravityCapabilities },
    "session/prompt",
  ],
  [
    "prefixed registry server version",
    { agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.5.2" } },
    "session/prompt",
  ],
  [
    "the Antigravity name alone is not a capability",
    { agentInfo: { name: "antigravity-acp", version: "1.5.2" } },
    undefined,
  ],
  [
    "another agent with a high version",
    { agentInfo: { name: "Antigravity ACP Server", version: "3.1.0" }, agentCapabilities: {} },
    undefined,
  ],
  [
    "advertised _session/steering",
    {
      agentInfo: { name: "claude-agent-acp", version: "0.30.0" },
      _meta: { steering: { supported: true } },
    },
    "_session/steering",
  ],
  ["steering not supported", { _meta: { steering: { supported: false } } }, undefined],
] as const) {
  test(`resolveSteeringMethod: ${label}`, () => {
    assert.equal(resolveSteeringMethod(facts), expected);
  });
}
