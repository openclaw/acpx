import assert from "node:assert/strict";
import test from "node:test";
import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/unstable";
import {
  codexPermissionNotice,
  codexSpeedForReplay,
  isLegacyZedCodexAcpInvocation,
  preferCodexPermissionRefusal,
} from "../src/acp/codex-compat.js";

const CODEX_AGENT = "@agentclientprotocol/codex-acp";

function permissionRequest(options: PermissionOption[]): RequestPermissionRequest {
  return {
    sessionId: "session-1",
    toolCall: { toolCallId: "tool-1" },
    options,
  };
}

function selected(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}

test("isLegacyZedCodexAcpInvocation matches the zed-industries codex-acp package", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("npx -y @zed-industries/codex-acp"), true);
});

test("isLegacyZedCodexAcpInvocation rejects the current agentclientprotocol package", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("npx -y @agentclientprotocol/codex-acp"), false);
});

test("isLegacyZedCodexAcpInvocation rejects an unrelated agent command", () => {
  assert.equal(isLegacyZedCodexAcpInvocation("claude"), false);
});

test("preferCodexPermissionRefusal leaves requests for other agents untouched", () => {
  const request = permissionRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "decline", name: "Decline", kind: "reject_once" },
  ]);

  assert.equal(preferCodexPermissionRefusal(request, "claude"), request);
  assert.equal(preferCodexPermissionRefusal(request, undefined), request);
});

test("preferCodexPermissionRefusal moves the decline refusal ahead of other options", () => {
  const request = permissionRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "decline", name: "Decline", kind: "reject_once" },
    { optionId: "cancel", name: "Cancel", kind: "reject_once" },
  ]);

  const result = preferCodexPermissionRefusal(request, CODEX_AGENT);

  assert.deepEqual(
    result.options.map((option) => option.optionId),
    ["decline", "allow", "cancel"],
  );
});

test("preferCodexPermissionRefusal recognises the reject_permissions refusal option", () => {
  const request = permissionRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject_permissions", name: "Reject", kind: "reject_once" },
  ]);

  const result = preferCodexPermissionRefusal(request, CODEX_AGENT);

  assert.equal(result.options[0]?.optionId, "reject_permissions");
});

test("preferCodexPermissionRefusal keeps the request when no matching refusal exists", () => {
  const request = permissionRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "cancel", name: "Cancel", kind: "reject_once" },
    { optionId: "decline", name: "Decline", kind: "allow_once" },
  ]);

  assert.equal(preferCodexPermissionRefusal(request, CODEX_AGENT), request);
});

test("codexPermissionNotice returns nothing for other agents", () => {
  const request = permissionRequest([{ optionId: "cancel", name: "Cancel", kind: "reject_once" }]);

  assert.equal(codexPermissionNotice(request, selected("cancel"), "claude"), undefined);
});

test("codexPermissionNotice warns when Codex cancels without a matching option", () => {
  const request = permissionRequest([{ optionId: "allow", name: "Allow", kind: "allow_once" }]);

  assert.equal(
    codexPermissionNotice(request, { outcome: { outcome: "cancelled" } }, CODEX_AGENT),
    "No matching permission option was available. The request was safely cancelled; Codex may end the current turn.",
  );
});

test("codexPermissionNotice warns when the refusal option was selected to cancel", () => {
  const request = permissionRequest([
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "cancel", name: "Cancel", kind: "reject_once" },
  ]);

  assert.equal(
    codexPermissionNotice(request, selected("cancel"), CODEX_AGENT),
    "Permission refused using Codex's cancellation option; this can end the current turn. The operation was not approved.",
  );
});

test("codexPermissionNotice stays silent for an ordinary selection", () => {
  const request = permissionRequest([{ optionId: "allow", name: "Allow", kind: "allow_once" }]);

  assert.equal(codexPermissionNotice(request, selected("allow"), CODEX_AGENT), undefined);
});

test("codexPermissionNotice stays silent when the cancel option is not a reject_once", () => {
  const request = permissionRequest([
    { optionId: "cancel", name: "Cancel", kind: "reject_always" },
  ]);

  assert.equal(codexPermissionNotice(request, selected("cancel"), CODEX_AGENT), undefined);
});

test("Codex speed replay respects the available tiers and the other legacy toggle", () => {
  const selector = (currentValue: string, ...values: string[]) => [
    {
      id: "fast-mode",
      name: "Speed",
      type: "select" as const,
      category: "speed",
      currentValue,
      options: values.map((value) => ({ name: value, value })),
    },
  ];
  const old = selector("off", "off", "on");
  const fast = selector("fast", "off", "fast");
  const ultra = selector("ultrafast", "off", "ultrafast");
  const disabled = { "fast-mode": "off" };
  const enabled = { "fast-mode": "on" };
  const ultraOnly = [{ ...old[0], id: "ultrafast-mode" }];
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, ultraOnly, enabled, { pending: "selector" }), {
    desired: {},
    deferred: enabled,
  });
  assert.deepEqual(
    codexSpeedForReplay(
      CODEX_AGENT,
      [],
      { "fast-mode": "off", "ultrafast-mode": "off" },
      { previous: old },
    ),
    { desired: {}, deferred: disabled },
  );
  const mixed = { "fast-mode": "on", "ultrafast-mode": "off" };
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, ultraOnly, mixed, { pending: "fast-mode" }), {
    desired: { "ultrafast-mode": "off" },
    deferred: mixed,
  });
  const hidden = selector("off", "off", "ultrafast");
  const early = [{ ...old[0], category: "model_config" }];
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, early, enabled), { desired: enabled });
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, hidden, disabled, { previous: early }), {
    desired: disabled,
    retireSpeedToggle: true,
  });
  const accepted = { "fast-mode": "ultrafast" };
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, undefined, accepted, {
      previous: ultra,
      currentVersion: "2.16.0",
    }),
    { desired: accepted },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, [], accepted, { previous: ultra, currentVersion: "2.16.0" }),
    { desired: {} },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, [], disabled, { previous: ultra, currentVersion: "2.14.1" }),
    { desired: {}, deferred: disabled },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, undefined, accepted, {
      previous: ultra,
      modelAcknowledged: true,
    }),
    { desired: accepted },
  );
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, fast, accepted, { previous: ultra }), {
    desired: {},
  });
  const migration = codexSpeedForReplay(
    CODEX_AGENT,
    fast,
    { effort: "high", "fast-mode": "off" },
    { previous: old },
  );
  assert.deepEqual(Object.keys(migration.desired), ["fast-mode", "effort"]);
  const unavailable = { "ultrafast-mode": "on" };
  for (const value of ["fast", "ultrafast"]) {
    const combined = { "fast-mode": value };
    assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, old, combined), {
      desired: {},
      deferred: combined,
    });
  }
  for (const version of ["1.13.1", "2.13.0", "2.14.1", "2.15.0"]) {
    assert.deepEqual(
      codexSpeedForReplay(CODEX_AGENT, ultra, disabled, {
        previous: [],
        previousAgent: { name: CODEX_AGENT, version },
      }),
      { desired: {}, retireSpeedToggle: true },
    );
  }
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, [{ ...old[0], id: "ultrafast-mode" }], unavailable),
    { desired: unavailable },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, old, enabled, { previous: old, replacingSpeed: true }),
    {
      desired: enabled,
    },
  );
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, old, enabled), { desired: enabled });
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, [], enabled), {
    desired: {},
    deferred: enabled,
  });
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, fast, { ...unavailable, effort: "high" }), {
    desired: { effort: "high" },
    deferred: unavailable,
  });
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, fast, { "ultrafast-mode": "off" }, { previous: old }),
    {
      desired: {},
      retireSpeedToggle: true,
    },
  );
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, ultra, disabled, { previous: old }), {
    desired: {},
    retireSpeedToggle: true,
  });
  const bothOff = { "fast-mode": "off", "ultrafast-mode": "off" };
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, [...old, ...ultraOnly], bothOff, { previous: old }),
    { desired: bothOff },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, undefined, enabled, {
      previous: old,
      currentVersion: "2.14.1",
      modelAcknowledged: true,
    }),
    { desired: enabled },
  );
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, [...old, ...ultraOnly], disabled, { pending: "selector" }),
    { desired: bothOff },
  );
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, ultraOnly, disabled, { pending: "selector" }), {
    desired: { "ultrafast-mode": "off" },
    deferred: disabled,
  });
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, old, disabled, { previous: ultra }), {
    desired: disabled,
    deferred: disabled,
  });
  assert.deepEqual(
    codexSpeedForReplay(CODEX_AGENT, ultra, disabled, { previous: old, pending: "selector" }),
    {
      desired: disabled,
    },
  );
  assert.deepEqual(codexSpeedForReplay(CODEX_AGENT, ultra, disabled, { previous: ultra }), {
    desired: disabled,
  });
});
