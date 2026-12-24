import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const HOST = fileURLToPath(new URL("./fixtures/remote-runtime.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

async function runTurn(entry: "local" | "remote"): Promise<unknown> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-remote-runtime-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd };
    // A package script names acpx and its version here, which would hide the module lookup.
    delete env.npm_package_name;
    delete env.npm_package_version;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [HOST, entry, cwd, MOCK_AGENT_PATH],
      {
        env,
        timeout: 30_000,
      },
    );
    return JSON.parse(stdout);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

test("the built runtime loads from a remote URL and completes a turn", async () => {
  assert.deepEqual(await runTurn("remote"), {
    clientInfo: { name: "acpx", version: "0.0.0-unknown" },
    status: "completed",
  });
});

test("the built runtime loaded from a file still reports the package version", async () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  assert.deepEqual(await runTurn("local"), {
    clientInfo: { name: "acpx", version },
    status: "completed",
  });
});
