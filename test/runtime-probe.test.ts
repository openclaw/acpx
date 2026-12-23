import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { createAgentRegistry } from "../src/runtime.js";
import {
  formatRuntimeDetail,
  normalizeRuntimeDetails,
  probeRuntime,
} from "../src/runtime/public/probe.js";
import { createRuntimeOptions, InMemorySessionStore } from "./runtime-test-helpers.js";

test("probeRuntime uses the default agent override and reports protocol details", async () => {
  const store = new InMemorySessionStore();
  const agentInfo = { name: "fixture", version: "1.0", title: null, _meta: { build: "x" } };
  const agentCapabilities = { loadSession: true, promptCapabilities: { image: true } };
  const constructed: Array<Record<string, unknown>> = [];
  const agentProcessEnv = { ACPX_TEST_RUNTIME_OVERLAY: "probe-only" };
  const permissionPolicy = {
    autoApprove: ["read", "search"],
    escalate: ["execute"],
    defaultAction: "deny" as const,
  };
  const processLifecycle = {};
  const report = await probeRuntime(
    createRuntimeOptions({
      cwd: "/workspace",
      sessionStore: store,
      permissionPolicy,
      agentProcessEnv,
      agentProcessEnvAllow: ["ACPX_TEST_ALLOWED"],
      agentProcessEnvBlock: ["ACPX_TEST_HOST_TOKEN"],
      processLifecycle,
      launchProcess: spawn,
      fs: true,
      terminal: true,
      agentRegistry: createAgentRegistry({
        overrides: {
          claude: "broken-claude-acp",
          codex: "codex-override --acp",
        },
      }),
    }),
    {
      clientFactory: (options) => {
        constructed.push(options);
        return {
          initializeResult: { protocolVersion: 1, agentInfo, agentCapabilities },
          start: async () => {},
          close: async () => {},
        } as never;
      },
    },
  );

  assert.equal(report.ok, true);
  assert.deepEqual(report.agentInfo, { name: "fixture", version: "1.0" });
  assert.deepEqual(report.agentCapabilities, agentCapabilities);
  assert.notEqual(report.agentCapabilities, agentCapabilities);
  assert.equal(constructed[0]?.agentCommand, "codex-override --acp");
  assert.deepEqual(constructed[0]?.permissionPolicy, permissionPolicy);
  assert.deepEqual(constructed[0]?.agentProcessEnv, agentProcessEnv);
  assert.deepEqual(constructed[0]?.agentProcessEnvAllow, ["ACPX_TEST_ALLOWED"]);
  assert.deepEqual(constructed[0]?.agentProcessEnvBlock, ["ACPX_TEST_HOST_TOKEN"]);
  assert.equal(constructed[0]?.processLifecycle, processLifecycle);
  assert.equal(constructed[0]?.launchProcess, spawn);
  assert.equal(constructed[0]?.fs, false);
  assert.equal(constructed[0]?.terminal, false);
  assert.deepEqual(constructed[0]?.processLaunchScope, {
    kind: "runtime-probe",
    agent: "codex",
  });
  assert.deepEqual(report.details, [
    "agent=codex",
    "command=codex-override --acp",
    "cwd=/workspace",
    "protocolVersion=1",
  ]);
});

test("probeRuntime reports failures and still closes the client", async () => {
  let closed = false;
  const report = await probeRuntime(
    createRuntimeOptions({
      cwd: "/workspace",
      sessionStore: new InMemorySessionStore(),
    }),
    {
      clientFactory: () =>
        ({
          initializeResult: {
            protocolVersion: 1,
            agentInfo: { name: "fixture", version: "1.0" },
            agentCapabilities: { loadSession: true },
          },
          start: async () => {
            throw new Error("spawn failed");
          },
          close: async () => {
            closed = true;
          },
        }) as never,
    },
  );

  assert.equal(report.ok, false);
  assert.equal(report.message, "embedded ACP runtime probe failed");
  assert.equal(report.agentInfo, undefined);
  assert.equal(report.agentCapabilities, undefined);
  assert.deepEqual(report.details, [
    "agent=codex",
    "command=codex --acp",
    "cwd=/workspace",
    "spawn failed",
  ]);
  assert.equal(closed, true);
});

test("probeRuntime stringifies non-Error thrown values in details", async () => {
  const report = await probeRuntime(
    createRuntimeOptions({
      cwd: "/workspace",
      sessionStore: new InMemorySessionStore(),
    }),
    {
      clientFactory: () =>
        ({
          start: async () => {
            throw { code: "SPAWN_FAILED", reason: "missing binary" };
          },
          close: async () => {},
        }) as never,
    },
  );

  assert.equal(report.ok, false);
  assert.equal(report.details?.[3], '{"code":"SPAWN_FAILED","reason":"missing binary"}');
});

test("probeRuntime fails a client that never finishes starting within timeoutMs", async () => {
  let closed = false;
  const report = await probeRuntime(
    createRuntimeOptions({
      cwd: "/workspace",
      sessionStore: new InMemorySessionStore(),
      timeoutMs: 50,
    }),
    {
      clientFactory: () =>
        ({
          start: () => new Promise<void>(() => {}),
          close: async () => {
            closed = true;
          },
        }) as never,
    },
  );

  assert.equal(report.ok, false);
  assert.equal(report.message, "embedded ACP runtime probe failed");
  assert.equal(report.details?.[3], "Timed out after 50ms");
  assert.equal(closed, true);
});

test("formatRuntimeDetail handles primitive, function, and circular values", () => {
  function namedProbeDetail() {}
  const circular: { self?: unknown } = {};
  circular.self = circular;

  assert.equal(formatRuntimeDetail(undefined), "undefined");
  assert.equal(formatRuntimeDetail(7n), "7");
  assert.equal(formatRuntimeDetail(Symbol.for("acpx.test")), "Symbol(acpx.test)");
  assert.equal(formatRuntimeDetail(namedProbeDetail), "[Function namedProbeDetail]");
  assert.equal(
    formatRuntimeDetail(() => undefined),
    "[Function]",
  );
  assert.equal(formatRuntimeDetail(circular), '{"self":"[Circular]"}');
  assert.deepEqual(normalizeRuntimeDetails([new Error("boom"), "ok", null]), [
    "boom",
    "ok",
    "null",
  ]);
  assert.equal(normalizeRuntimeDetails(undefined), undefined);
});
