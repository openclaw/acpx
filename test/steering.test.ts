import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveSteeringMethod,
  type AcpSteeringFacts,
  type AcpSteeringMethod,
} from "../src/acp/steering.js";

const antigravityCapabilities = { _meta: { antigravity: { tier: true } } };

const cases: ReadonlyArray<
  readonly [string, AcpSteeringFacts | undefined, AcpSteeringMethod | undefined]
> = [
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
    "agy acp v1.5.25",
    { agentInfo: { name: "x", version: "v1.5.25" }, agentCapabilities: antigravityCapabilities },
    "session/prompt",
  ],
  [
    "agy acp 1.5.30",
    {
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" },
      agentCapabilities: {
        _meta: {
          antigravity: {
            tier: true,
            systemPrompt: { append: true },
            autoReview: true,
            turnUsage: true,
          },
        },
      },
    },
    "session/prompt",
  ],
  [
    "agy acp 1.5.24 queues prompts",
    { agentInfo: { name: "x", version: "1.5.24" }, agentCapabilities: antigravityCapabilities },
    undefined,
  ],
  [
    "standalone antigravity-acp 1.5.2 with antigravity metadata queues prompts",
    {
      agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.5.2" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { list: {}, additionalDirectories: {}, resume: {} },
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      },
      _meta: null,
    },
    undefined,
  ],
  [
    "agy acp 1.5.0 queues prompts",
    { agentInfo: { name: "x", version: "v1.5.0" }, agentCapabilities: antigravityCapabilities },
    undefined,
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
    "prefixed registry server 1.5.2 queues prompts",
    { agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.5.2" } },
    undefined,
  ],
  [
    "prefixed registry server 1.5.25",
    { agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.5.25" } },
    "session/prompt",
  ],
  [
    "the Antigravity name alone is not a capability",
    { agentInfo: { name: "antigravity-acp", version: "1.5.25" } },
    undefined,
  ],
  [
    "non-antigravity 1.5.25 does not use session/prompt",
    { agentInfo: { name: "claude-agent-acp", version: "1.5.25" } },
    undefined,
  ],
  [
    "unparseable version queues prompts",
    { agentInfo: { name: "x", version: "dev" }, agentCapabilities: antigravityCapabilities },
    undefined,
  ],
  [
    "explicit _session/steering takes precedence",
    {
      agentInfo: { name: "x", version: "1.5.25" },
      agentCapabilities: antigravityCapabilities,
      _meta: { steering: { supported: true } },
    },
    "_session/steering",
  ],
  [
    "explicit _session/steering overrides conservative Antigravity version floor",
    {
      agentInfo: { name: "antigravity-acp", version: "1.5.2" },
      agentCapabilities: antigravityCapabilities,
      _meta: { steering: { supported: true } },
    },
    "_session/steering",
  ],
  ["steering not supported", { _meta: { steering: { supported: false } } }, undefined],
];

for (const [label, facts, expected] of cases) {
  test(`resolveSteeringMethod: ${label}`, () => {
    assert.equal(resolveSteeringMethod(facts), expected);
  });
}
