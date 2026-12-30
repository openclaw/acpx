import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queueLockFilePath } from "../src/session/queue/paths.js";
import type { SessionRecord } from "../src/types.js";
import { probeWindowsProcessHelpers } from "./package-windows-process-trace.js";

test("npm-installed ACPX resumes a session and reports streamed errors", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acpx package e2e "));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const npmrc = path.join(root, "empty.npmrc");
  const tracePath = path.join(root, "process-trace.jsonl");
  const windowsTraceEnv =
    process.platform === "win32"
      ? {
          ACPX_TEST_PROCESS_TRACE: tracePath,
          NODE_OPTIONS: `--import=${new URL("./package-windows-process-trace.js", import.meta.url).href}`,
        }
      : {};
  await fs.mkdir(home);
  await fs.mkdir(workspace);
  await fs.writeFile(npmrc, "");

  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    PATHEXT: process.env.PATHEXT,
    ComSpec: process.env.ComSpec,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: path.join(root, "global.npmrc"),
    npm_config_cache: path.join(root, "npm-cache"),
    npm_config_registry: "https://registry.npmjs.org/",
  };
  const npm = (args: string[], cwd = workspace, extraEnv = {}) => {
    const isWindows = process.platform === "win32";
    if (isWindows) {
      assert.ok(
        args.every((arg) => /^[a-z0-9_./-]+$/iu.test(arg)),
        "expected literal npm arguments",
      );
    }
    const result = spawnSync(
      isWindows ? (process.env.ComSpec ?? "cmd.exe") : "npm",
      isWindows ? ["/d", "/c", "npm", ...args] : args,
      { cwd, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 90_000 },
    );
    assert.ifError(result.error);
    return result;
  };
  const run = (args: string[], code = 0, extraEnv = {}) => {
    const result = npm(args, workspace, extraEnv);
    assert.equal(result.status, code, `${args.join(" ")}\n${result.stderr}\n${result.stdout}`);
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  const cli = (script: string, args: string[] = [], code = 0) =>
    run(["run", "--silent", script, "--", ...args], code, windowsTraceEnv);

  const packed = npm(["pack", "--ignore-scripts", "--json"], process.cwd(), {
    npm_config_pack_destination: root,
  });
  assert.equal(packed.status, 0, packed.stderr);
  const [{ filename, version }] = JSON.parse(packed.stdout);
  await fs.rename(path.join(root, filename), path.join(workspace, "acpx.tgz"));
  await fs.writeFile(
    path.join(workspace, "package.json"),
    JSON.stringify({
      private: true,
      scripts: {
        acpx: "acpx",
        fixture: "acpx --format json --json-strict --deny-all --timeout 20 fixture",
        override:
          "acpx --format json --json-strict --deny-all --timeout 20 --model smart-model fixture",
      },
    }),
  );
  run(["install", "--silent", "--ignore-scripts", "--no-audit", "--no-fund", "./acpx.tgz"]);
  await fs.access(
    path.join(
      workspace,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "acpx.cmd" : "acpx",
    ),
  );
  assert.equal(cli("acpx", ["--version"]).trim(), version);

  const mockAgent = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
  const marker = path.join(workspace, "agent session.txt");
  await fs.writeFile(
    path.join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        fixture: {
          argv: [
            process.execPath,
            mockAgent,
            "--advertise-models",
            "--supports-load-session",
            "--session-id-marker",
            marker,
          ],
        },
      },
    }),
  );

  const turn = async (text: string, code = 0) => {
    await fs.writeFile(path.join(workspace, "prompt.txt"), text);
    return cli("fixture", ["prompt", "--file", "prompt.txt"], code)
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
  };
  const stream = (frames: ReturnType<typeof JSON.parse>[]) =>
    frames
      .filter((frame) => frame.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((frame) => frame.params.update.content.text)
      .join("");

  const created = JSON.parse(cli("fixture", ["sessions", "new"]));
  try {
    cli("fixture", ["set", "model", "fast-model"]);
    cli("fixture", ["set", "reasoning_effort", "high"]);
    const first = await turn("echo first packaged turn");
    assert.equal(stream(first), "first packaged turn");
    assert.ok(first.some((frame) => frame.result?.stopReason === "end_turn"));

    const resumeArgs = ["sessions", "new", "--resume-session", created.acpxRecordId];
    await fs.writeFile(marker, "retired-session");
    const refused = JSON.parse(cli("fixture", resumeArgs, 4));
    assert.equal(refused.error?.code, -32002);
    assert.equal(refused.error?.data?.detailCode, "SESSION_RESUME_REQUIRED");
    await fs.writeFile(marker, created.acpxSessionId);

    const resumed = JSON.parse(cli("fixture", resumeArgs));
    assert.equal(resumed.acpxRecordId, created.acpxRecordId);
    assert.equal(resumed.acpxSessionId, created.acpxSessionId);
    assert.equal((await fs.readFile(marker, "utf8")).trim(), created.acpxSessionId);
    const status = JSON.parse(cli("fixture", ["status"]));
    assert.equal(status.model, "fast-model");
    const record = JSON.parse(cli("fixture", ["sessions", "show"])) as SessionRecord;
    assert.equal(
      record.acpx?.config_options?.find((option) => option.id === "reasoning_effort")?.currentValue,
      "high",
    );
    const history = JSON.parse(cli("fixture", ["sessions", "history"]));
    assert.ok(
      history.entries.some(
        (entry: { role: string; textPreview: string }) =>
          entry.role === "assistant" && entry.textPreview === "first packaged turn",
      ),
    );

    const failed = await turn(
      'prompt-error {"streamText":"partial output","code":-32042,"message":"fixture provider rejected the turn"}',
      1,
    );
    assert.equal(stream(failed), "partial output");
    const error = failed.at(-1)?.error;
    assert.equal(error?.code, -32042);
    assert.equal(error?.message, "fixture provider rejected the turn");

    const denied = await turn("permission edit fixture", 5);
    assert.ok(denied.some((frame) => frame.result?.stopReason === "end_turn"));
    assert.equal(denied.at(-1)?.error?.data?.acpxCode, "PERMISSION_DENIED");

    assert.equal(stream(await turn("echo recovered packaged turn")), "recovered packaged turn");

    const overridden = JSON.parse(cli("override", resumeArgs));
    assert.equal(overridden.acpxRecordId, created.acpxRecordId);
    assert.equal(overridden.acpxSessionId, created.acpxSessionId);
    assert.equal(JSON.parse(cli("fixture", ["status"])).model, "smart-model");
  } catch (error) {
    if (process.platform === "win32") {
      await reportWindowsProcessTrace(t, home, created.acpxRecordId, tracePath).catch(() =>
        t.diagnostic("Windows process diagnostics unavailable."),
      );
      await probeWindowsProcessHelpers(env, workspace)
        .then((probes) => t.diagnostic(`Windows helper probes: ${JSON.stringify(probes)}`))
        .catch(() => t.diagnostic("Windows helper probes unavailable."));
    }
    try {
      cli("fixture", ["sessions", "close"]);
    } catch (cleanupError) {
      t.diagnostic(String(cleanupError));
    }
    throw error;
  }
  cli("fixture", ["sessions", "close"]);
});

async function reportWindowsProcessTrace(
  t: test.TestContext,
  home: string,
  recordId: string,
  tracePath: string,
): Promise<void> {
  const record = await fs.readFile(queueLockFilePath(recordId, home), "utf8").catch(() => "");
  if (record) {
    const lease = JSON.parse(record) as { processIdentity?: unknown; retirement?: unknown };
    t.diagnostic(
      `Queue owner at failure had birth identity: ${Boolean(lease.processIdentity)}. Retirement receipt: ${Boolean(lease.retirement)}.`,
    );
  } else {
    t.diagnostic("Queue owner lease absent at failure.");
  }
  const trace = await fs.readFile(tracePath, "utf8").catch(() => "");
  t.diagnostic(trace.trim() || "No Windows process helper trace captured.");
}
