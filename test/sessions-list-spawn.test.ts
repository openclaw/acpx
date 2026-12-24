import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderArgvIdentity } from "../src/acp/client-process.js";
import { makeSessionRecord, withTempHome, writeSessionRecordFile } from "./runtime-test-helpers.js";

const CLI_PATH = fileURLToPath(
  new URL(`../src/cli${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

async function runCli(
  args: string[],
  homeDir: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}

test("sessions list keeps the cwd filter when the configured agent fails to start", async () => {
  await withTempHome("acpx-list-spawn-", async (homeDir) => {
    const cwdA = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-list-cwd-"));
    const cwdB = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-list-cwd-"));
    try {
      const argv = [path.join(homeDir, "missing-agent.exe")];
      const agentCommand = renderArgvIdentity(argv);
      await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        `${JSON.stringify({ agents: { ghost: { argv } } })}\n`,
      );
      await writeSessionRecordFile(
        homeDir,
        makeSessionRecord(
          {
            acpxRecordId: "keep",
            acpSessionId: "keep",
            agentCommand,
            cwd: cwdA,
          },
          { defaultName: false, defaultAcpx: false },
        ),
      );
      await writeSessionRecordFile(
        homeDir,
        makeSessionRecord(
          {
            acpxRecordId: "drop",
            acpSessionId: "drop",
            agentCommand,
            cwd: cwdB,
            lastUsedAt: "2026-01-02T00:00:00.000Z",
          },
          { defaultName: false, defaultAcpx: false },
        ),
      );

      const listed = await runCli(
        ["--format", "json", "--cwd", cwdA, "ghost", "sessions", "list", "--filter-cwd", cwdA],
        homeDir,
      );
      assert.equal(listed.code, 0, listed.stdout + listed.stderr);
      const rows = JSON.parse(listed.stdout) as Array<{ acpxRecordId?: string; cwd?: string }>;
      assert.deepEqual(
        rows.map((row) => row.acpxRecordId),
        ["keep"],
      );
      assert.deepEqual(
        rows.map((row) => row.cwd),
        [cwdA],
      );

      const paged = await runCli(
        ["--format", "json", "--cwd", cwdA, "ghost", "sessions", "list", "--cursor", "next"],
        homeDir,
      );
      assert.notEqual(paged.code, 0);
      assert.match(paged.stdout + paged.stderr, /failed to start/);
      assert.doesNotMatch(
        paged.stdout + paged.stderr,
        /does not advertise sessionCapabilities\.list/,
      );
    } finally {
      await fs.rm(cwdA, { recursive: true, force: true });
      await fs.rm(cwdB, { recursive: true, force: true });
    }
  });
});

test("sessions new --verbose reports a soft close only when the prior record is closed", async () => {
  await withTempHome("acpx-new-verbose-", async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-new-cwd-"));
    try {
      await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
      await fs.writeFile(
        path.join(homeDir, ".acpx", "config.json"),
        `${JSON.stringify({
          agents: {
            ghost: {
              argv: [
                process.execPath,
                MOCK_AGENT_PATH,
                "--supports-load-session",
                "--supports-resume-session",
              ],
            },
          },
        })}\n`,
      );
      const created = await runCli(
        ["--approve-all", "--format", "json", "--cwd", cwd, "ghost", "sessions", "new"],
        homeDir,
      );
      assert.equal(created.code, 0, created.stdout + created.stderr);
      const createdId = (JSON.parse(created.stdout) as { acpxRecordId?: string }).acpxRecordId;
      assert.equal(typeof createdId, "string");

      const resumed = await runCli(
        [
          "--approve-all",
          "--verbose",
          "--format",
          "json",
          "--cwd",
          cwd,
          "ghost",
          "sessions",
          "new",
          "--resume-session",
          createdId ?? "",
        ],
        homeDir,
      );
      assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
      assert.doesNotMatch(resumed.stderr, /soft-closed prior session/);

      const named = await runCli(
        [
          "--approve-all",
          "--verbose",
          "--format",
          "json",
          "--cwd",
          cwd,
          "ghost",
          "sessions",
          "new",
          "--name",
          "docs",
        ],
        homeDir,
      );
      assert.equal(named.code, 0, named.stdout + named.stderr);
      const replaced = await runCli(
        [
          "--approve-all",
          "--verbose",
          "--format",
          "json",
          "--cwd",
          cwd,
          "ghost",
          "sessions",
          "new",
          "--name",
          "docs",
        ],
        homeDir,
      );
      assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
      assert.match(replaced.stderr, /soft-closed prior session/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
