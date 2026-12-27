import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InvalidArgumentError } from "commander";
import type { GlobalFlags } from "../src/cli/flags.js";
import { resolvePermissionPolicyFromFlags } from "../src/cli/invocation-options.js";
import { loadPermissionPolicySpec } from "../src/permission-policy.js";

function globalFlags(overrides: Partial<GlobalFlags> = {}): GlobalFlags {
  return {
    cwd: process.cwd(),
    nonInteractivePermissions: "deny",
    ttl: 300_000,
    format: "text",
    ...overrides,
  };
}

test("loadPermissionPolicySpec returns undefined only when omitted", async () => {
  assert.equal(await loadPermissionPolicySpec(undefined, process.cwd()), undefined);
  assert.equal(await resolvePermissionPolicyFromFlags(globalFlags()), undefined);
});

test("loadPermissionPolicySpec rejects empty and whitespace-only specs", async () => {
  for (const spec of ["", "   ", " \t\n "]) {
    await assert.rejects(() => loadPermissionPolicySpec(spec, process.cwd()), {
      message: "Permission policy must not be empty",
    });
    await assert.rejects(
      () => resolvePermissionPolicyFromFlags(globalFlags({ permissionPolicy: spec })),
      (error: unknown) =>
        error instanceof InvalidArgumentError &&
        error.message === "Invalid permission policy: Permission policy must not be empty",
    );
  }
});

test("loadPermissionPolicySpec parses inline JSON and trims surrounding whitespace on file paths", async () => {
  assert.deepEqual(
    await loadPermissionPolicySpec(
      '  {"autoApprove":["read"],"defaultAction":"deny"}  ',
      process.cwd(),
    ),
    {
      autoApprove: ["read"],
      defaultAction: "deny",
    },
  );

  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-permission-policy-"));
  try {
    await fs.writeFile(
      path.join(cwd, "policy.json"),
      JSON.stringify({ autoDeny: ["execute"], defaultAction: "escalate" }),
      "utf8",
    );
    const expected = {
      autoDeny: ["execute"],
      defaultAction: "escalate",
    };
    assert.deepEqual(await loadPermissionPolicySpec(" policy.json ", cwd), expected);
    assert.deepEqual(
      await resolvePermissionPolicyFromFlags(
        globalFlags({ cwd, permissionPolicy: " policy.json " }),
      ),
      expected,
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
