import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { AGENT_REGISTRY } from "../src/agent-registry.js";
import { exportSession } from "../src/session/export.js";
import { importSession } from "../src/session/import.js";
import { SESSION_JOURNAL_SCHEMA, SessionJournalReader } from "../src/session/journal.js";
import { resolveSessionRecord, serializeSessionRecordForDisk } from "../src/session/persistence.js";
import {
  makeSessionRecord,
  sessionFilePath,
  withTempHome,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";

function streamPath(homeDir: string, recordId: string): string {
  return path.join(homeDir, ".acpx", "sessions", `${encodeURIComponent(recordId)}.stream.ndjson`);
}

async function writeHistory(homeDir: string, recordId: string, entries: unknown[]): Promise<void> {
  const filePath = streamPath(homeDir, recordId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(
    filePath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
}

async function writeRawHistory(homeDir: string, recordId: string, payload: string): Promise<void> {
  const filePath = streamPath(homeDir, recordId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, payload, "utf8");
}

async function readHistory(homeDir: string, recordId: string): Promise<unknown[]> {
  const payload = await fs.readFile(streamPath(homeDir, recordId), "utf8");
  return payload
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test(
  "exportSession preserves output aliases and rejects special files",
  { skip: process.platform === "win32" },
  async () => {
    await withTempHome("acpx-export-alias-", async (homeDir) => {
      const source = makeSessionRecord({
        acpxRecordId: "export-alias-source",
        acpSessionId: "export-alias-provider",
        agentCommand: AGENT_REGISTRY.codex,
        cwd: homeDir,
      });
      await writeSessionRecordFile(homeDir, source);
      const directory = path.join(homeDir, "shared-output");
      await fs.mkdir(directory);
      await fs.chmod(directory, 0o775);
      for (const existing of [false, true]) {
        const target = path.join(directory, `target-${existing}.json`);
        const alias = path.join(directory, `alias-${existing}.json`);
        if (existing) {
          await fs.writeFile(target, "previous export");
        }
        await fs.symlink(target, alias);
        await exportSession(
          { agentCommand: source.agentCommand, cwd: homeDir, name: source.name },
          alias,
        );
        assert.equal((await fs.lstat(alias)).isSymbolicLink(), true);
        assert.equal(JSON.parse(await fs.readFile(target, "utf8")).format_version, 1);
        assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
        assert.equal((await fs.stat(directory)).mode & 0o777, 0o775);
      }
      assert.equal((await fs.readdir(directory)).length, 4);
      const nestedTarget = path.join(directory, "nested");
      await fs.mkdir(nestedTarget);
      const directoryAlias = path.join(homeDir, "directory-alias");
      await fs.symlink(nestedTarget, directoryAlias);
      await exportSession(
        { agentCommand: source.agentCommand, cwd: homeDir, name: source.name },
        `${directoryAlias}/../parent-export.json`,
      );
      assert.equal(
        JSON.parse(await fs.readFile(path.join(directory, "parent-export.json"), "utf8"))
          .format_version,
        1,
      );
      await assert.rejects(fs.access(path.join(homeDir, "parent-export.json")), { code: "ENOENT" });
      const fifoPath = path.join(directory, "archive.pipe");
      assert.equal(spawnSync("mkfifo", [fifoPath]).status, 0);
      const fifoIdentity = await fs.stat(fifoPath);
      const fifoAlias = path.join(directory, "pipe-alias");
      await fs.symlink(fifoPath, fifoAlias);
      for (const output of [fifoPath, fifoAlias]) {
        await assert.rejects(
          exportSession(
            { agentCommand: source.agentCommand, cwd: homeDir, name: source.name },
            output,
          ),
          /regular file/,
        );
        const after = await fs.stat(fifoPath);
        assert.equal(after.isFIFO(), true);
        assert.equal(after.ino, fifoIdentity.ino);
      }
    });
  },
);

test("exportSession and importSession round-trip session state with a fresh record id", async (t) => {
  const previousUmask = process.umask(0o002);
  t.after(() => process.umask(previousUmask));
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
      messages: [
        {
          User: {
            id: "user-1",
            content: [{ Text: "hello" }],
          },
        },
      ],
    });
    await writeSessionRecordFile(homeDir, source);

    const history = [
      { jsonrpc: "2.0", method: "session/update", params: { text: "one" } },
      { jsonrpc: "2.0", method: "session/update", params: { text: "two" } },
    ];
    await writeHistory(homeDir, source.acpxRecordId, history);

    await exportSession(
      {
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
      },
      archivePath,
    );

    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));
    await fs.rm(streamPath(homeDir, source.acpxRecordId));

    const imported = await importSession(archivePath);
    const record = await resolveSessionRecord(imported.record_id);

    assert.notEqual(record.acpxRecordId, source.acpxRecordId);
    assert.equal(record.acpSessionId, source.acpSessionId);
    assert.equal(record.agentCommand, source.agentCommand);
    assert.equal(record.name, source.name);
    assert.equal(record.cwd, source.cwd);
    assert.deepEqual(record.messages, source.messages);
    assert.deepEqual(await readHistory(homeDir, imported.record_id), history);
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(streamPath(homeDir, imported.record_id))).mode & 0o777, 0o600);
      assert.equal((await fs.stat(archivePath)).mode & 0o777, 0o600);
    }
    assert.deepEqual(record.importedFrom, {
      recordId: source.acpxRecordId,
      cwdOriginal: "workspace",
      exportedBy: record.importedFrom?.exportedBy,
      exportedAt: record.importedFrom?.exportedAt,
    });
  });
});

test("exportSession scrubs source absolute paths from portable archives", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
      eventLog: {
        active_path: streamPath(homeDir, "source-record"),
        segment_count: 1,
        max_segment_bytes: 1024,
        max_segments: 1,
        last_write_at: "2026-01-01T00:00:00.000Z",
        last_write_error: null,
      },
    });
    await writeSessionRecordFile(homeDir, source);

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    const payload = await fs.readFile(archivePath, "utf8");
    assert.doesNotMatch(payload, new RegExp(escapeRegExp(homeDir)));

    const archive = JSON.parse(payload) as {
      exported_by?: unknown;
      session?: {
        cwd_relative?: unknown;
        cwd_original?: unknown;
        cwd_absolute_original?: unknown;
        state?: {
          cwd?: unknown;
          event_log?: { active_path?: unknown };
        };
      };
    };
    assert.equal(archive.exported_by, "acpx");
    assert.equal(archive.session?.cwd_relative, "workspace");
    assert.equal(archive.session?.cwd_original, "workspace");
    assert.equal(archive.session?.cwd_absolute_original, undefined);
    assert.equal(archive.session?.state?.cwd, "workspace");
    assert.equal(archive.session?.state?.event_log?.active_path, ".stream.ndjson");
  });
});

test("exportSession preserves large active and rotated event segments in order", async () => {
  await withTempHome("acpx-export-large-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    const record = makeSessionRecord({
      acpxRecordId: "large-history",
      acpSessionId: "large-history",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
    });
    await writeSessionRecordFile(homeDir, record);

    const count = 150_000;
    const history = Array.from({ length: count * 2 }, (_, id) => ({
      jsonrpc: "2.0",
      id,
      result: {},
    }));
    await writeHistory(homeDir, record.acpxRecordId, history.slice(0, count));
    await fs.rename(
      streamPath(homeDir, record.acpxRecordId),
      path.join(homeDir, ".acpx", "sessions", "large-history.stream.1.ndjson"),
    );
    await writeHistory(homeDir, record.acpxRecordId, history.slice(count));

    await exportSession({ agentCommand: record.agentCommand, cwd, name: record.name }, archivePath);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      history: unknown[];
    };
    assert.deepEqual(archive.history, history);
  });
});

test("exportSession skips malformed event-log lines", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);

    const validOne = { jsonrpc: "2.0", method: "session/update", params: { text: "one" } };
    const validTwo = { jsonrpc: "2.0", method: "session/update", params: { text: "two" } };
    await writeRawHistory(
      homeDir,
      source.acpxRecordId,
      [
        JSON.stringify(validOne),
        "{",
        JSON.stringify({ jsonrpc: "2.0", nope: true }),
        JSON.stringify(validTwo),
      ].join("\n"),
    );

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      history?: unknown[];
    };
    assert.deepEqual(archive.history, [validOne, validTwo]);
  });
});

test("importSession rewrites cwd and name when requested", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const newCwd = path.join(homeDir, "other");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "source-record",
        acpSessionId: "provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
      }),
    );

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);
    await fs.rm(sessionFilePath(homeDir, "source-record"));

    const imported = await importSession(archivePath, {
      name: "debug-on-laptop",
      newCwd,
    });
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(imported.cwd, newCwd);
    assert.equal(record.cwd, newCwd);
    assert.equal(record.name, "debug-on-laptop");
  });
});

test("exportSession stores the home directory as a portable relative cwd", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const archivePath = path.join(homeDir, "archive.json");
    const source = makeSessionRecord({
      acpxRecordId: "home-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd: homeDir,
      name: "home",
    });
    await writeSessionRecordFile(homeDir, source);

    await exportSession(
      { agentCommand: AGENT_REGISTRY.codex, cwd: homeDir, name: "home" },
      archivePath,
    );
    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session?: { cwd_relative?: unknown };
    };
    assert.equal(archive.session?.cwd_relative, ".");

    const imported = await importSession(archivePath, { name: "home-copy" });
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(record.cwd, homeDir);
  });
});

test("exportSession prefers an active session over an older closed record for the same scope", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "aaa-closed-record",
        acpSessionId: "closed-provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
        closed: true,
        closedAt: "2026-01-01T00:05:00.000Z",
        lastUsedAt: "2026-01-01T00:05:00.000Z",
      }),
    );
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "zzz-active-record",
        acpSessionId: "active-provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
        closed: false,
        lastUsedAt: "2026-01-01T00:10:00.000Z",
      }),
    );

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session?: { record_id?: unknown };
    };
    assert.equal(archive.session?.record_id, "zzz-active-record");
  });
});

test("exportSession falls back to the newest closed session for a scope", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "aaa-closed-record",
        acpSessionId: "old-provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
        closed: true,
        closedAt: "2026-01-01T00:05:00.000Z",
        lastUsedAt: "2026-01-01T00:05:00.000Z",
      }),
    );
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "zzz-closed-record",
        acpSessionId: "new-provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "debug",
        closed: true,
        closedAt: "2026-01-01T00:10:00.000Z",
        lastUsedAt: "2026-01-01T00:10:00.000Z",
      }),
    );

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session?: { record_id?: unknown };
    };
    assert.equal(archive.session?.record_id, "zzz-closed-record");
  });
});

test("importSession reopens closed exported sessions without stale process metadata", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
      closed: true,
      closedAt: "2026-01-02T00:00:00.000Z",
      pid: 12345,
      agentStartedAt: "2026-01-01T00:00:00.000Z",
      lastAgentExitCode: 0,
      lastAgentExitAt: "2026-01-02T00:00:00.000Z",
      lastAgentDisconnectReason: "closed",
    });
    await writeSessionRecordFile(homeDir, source);

    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);
    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));

    const imported = await importSession(archivePath);
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(record.closed, false);
    assert.equal(record.closedAt, undefined);
    assert.equal(record.pid, undefined);
    assert.equal(record.agentStartedAt, undefined);
    assert.equal(record.lastAgentExitCode, undefined);
    assert.equal(record.lastAgentExitAt, undefined);
    assert.equal(record.lastAgentDisconnectReason, undefined);
  });
});

test("exportSession ignores stale live process metadata on closed sessions", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const recordId = "closed-stale-live-record";
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    assert.ok(child.pid);

    try {
      await writeSessionRecordFile(
        homeDir,
        makeSessionRecord({
          acpxRecordId: recordId,
          acpSessionId: recordId,
          agentCommand: AGENT_REGISTRY.codex,
          cwd,
          closed: true,
          closedAt: "2026-01-02T00:00:00.000Z",
          pid: child.pid,
        }),
      );
      await fs.writeFile(
        path.join(homeDir, ".acpx", "sessions", `${encodeURIComponent(recordId)}.stream.lock`),
        `${JSON.stringify({ pid: child.pid, created_at: new Date().toISOString() })}\n`,
        "utf8",
      );

      await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: recordId }, archivePath);

      const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
        session?: { record_id?: string };
      };
      assert.equal(archive.session?.record_id, recordId);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
  });
});

test("exportSession refuses a session locked by a live pid", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const recordId = "locked-record";
    await fs.mkdir(cwd, { recursive: true });
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: recordId,
        acpSessionId: recordId,
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
      }),
    );
    const lockPath = path.join(
      homeDir,
      ".acpx",
      "sessions",
      `${encodeURIComponent(recordId)}.stream.lock`,
    );
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    assert.ok(child.pid);

    try {
      await fs.writeFile(
        lockPath,
        `${JSON.stringify({ pid: child.pid, created_at: new Date().toISOString() })}\n`,
        "utf8",
      );

      await assert.rejects(
        exportSession(
          { agentCommand: AGENT_REGISTRY.codex, cwd, name: recordId },
          path.join(homeDir, "archive.json"),
        ),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "session-locked");
          assert.equal((error as { exitCode?: unknown }).exitCode, 2);
          return true;
        },
      );
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
  });
});

test("exportSession refuses a session owned by a live queue owner without an event lock", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const recordId = "live-record";
    await fs.mkdir(cwd, { recursive: true });

    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    assert.ok(child.pid);

    try {
      await writeSessionRecordFile(
        homeDir,
        makeSessionRecord({
          acpxRecordId: recordId,
          acpSessionId: recordId,
          agentCommand: AGENT_REGISTRY.codex,
          cwd,
          pid: child.pid,
        }),
      );

      await assert.rejects(
        exportSession(
          { agentCommand: AGENT_REGISTRY.codex, cwd, name: recordId },
          path.join(homeDir, "archive.json"),
        ),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "session-locked");
          assert.equal((error as { exitCode?: unknown }).exitCode, 2);
          return true;
        },
      );
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
  });
});

test("importSession rejects unsupported archive format versions", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const archivePath = path.join(homeDir, "bad.json");
    await fs.writeFile(archivePath, `${JSON.stringify({ format_version: 2 })}\n`, "utf8");

    await assert.rejects(
      importSession(archivePath),
      /Unsupported session export format_version 2; supported version is 1/,
    );
  });
});

test("importSession names an archive path that is a directory", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    await assert.rejects(importSession(homeDir), {
      code: "EISDIR",
      message: `Session archive is not a file: ${homeDir}`,
    });
  });
});

test("importSession rejects archives that do not match the expected agent", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);
    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session: { agent: string; state: { agent_command: string } };
    };
    archive.session.agent = AGENT_REGISTRY.claude;
    await fs.writeFile(archivePath, `${JSON.stringify(archive, null, 2)}\n`, "utf8");

    await assert.rejects(
      importSession(archivePath, { expectedAgentCommand: AGENT_REGISTRY.codex }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "agent-mismatch");
        return true;
      },
    );

    archive.session.agent = AGENT_REGISTRY.codex;
    archive.session.state.agent_command = AGENT_REGISTRY.claude;
    await fs.writeFile(archivePath, `${JSON.stringify(archive, null, 2)}\n`, "utf8");

    await assert.rejects(
      importSession(archivePath, { expectedAgentCommand: AGENT_REGISTRY.codex }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "agent-mismatch");
        return true;
      },
    );
  });
});

test("importSession accepts built-in agent archives across adapter command drift", async () => {
  for (const archivedCommand of [
    "npx -y @agentclientprotocol/codex-acp@^0.0.1",
    "npx -y --package=@agentclientprotocol/codex-acp@^0.0.1 -- codex-acp",
  ]) {
    await importArchiveSavedUnderCommand("codex", archivedCommand);
  }
});

test("importSession accepts archives saved under previous npx built-in defaults", async () => {
  for (const [agentName, archivedCommand] of [
    ["kilocode", "npx -y @kilocode/cli acp"],
    ["mux", "npx -y mux@^0.28.0 acp"],
    ["mux", "npx -y --package=mux@^0.28.0 -- mux acp"],
    ["mux", "npx -y mux@^0.27.0 acp"],
    ["opencode", "npx -y opencode-ai acp"],
    ["opencode", "npx opencode-ai"],
  ] as const) {
    await importArchiveSavedUnderCommand(agentName, archivedCommand);
  }
});

test("importSession rejects previous built-in defaults imported under another agent", async () => {
  for (const [agentName, archivedCommand] of [
    ["opencode", "npx -y @kilocode/cli acp"],
    ["kilocode", "npx -y mux@^0.28.0 acp"],
    ["mux", "npx -y opencode-ai acp"],
  ] as const) {
    await assert.rejects(
      importArchiveSavedUnderCommand(agentName, archivedCommand),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "agent-mismatch", archivedCommand);
        return true;
      },
    );
  }
});

async function importArchiveSavedUnderCommand(
  agentName: string,
  archivedCommand: string,
): Promise<void> {
  const agentCommand = AGENT_REGISTRY[agentName];
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);
    await exportSession({ agentName, agentCommand, cwd, name: "debug" }, archivePath);
    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));

    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session: {
        agent?: string;
        agent_name?: string;
        state: { agent_command?: string };
      };
    };
    archive.session.agent = archivedCommand;
    archive.session.agent_name = agentName;
    archive.session.state.agent_command = archivedCommand;
    await fs.writeFile(archivePath, `${JSON.stringify(archive, null, 2)}\n`, "utf8");

    const imported = await importSession(archivePath, {
      expectedAgentName: agentName,
      expectedAgentCommand: agentCommand,
    });
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(record.agentCommand, agentCommand, archivedCommand);
  });
}

for (const scenario of [
  {
    name: "launches the destination argv after built-in command drift",
    target: "npm exec --package=pi-acp@0.0.2 -- pi-acp",
    targetArgv: ["npm", "exec", "--package=pi-acp@0.0.2", "--", "pi-acp"],
    expectedArgv: ["npm", "exec", "--package=pi-acp@0.0.2", "--", "pi-acp"],
  },
  {
    name: "drops stale archived argv for a changed command-only destination",
    target: "npm exec --package=pi-acp@0.0.2 -- pi-acp",
    targetArgv: undefined,
    expectedArgv: undefined,
  },
  {
    name: "resolves an unchanged command-only destination locally",
    target: "npx pi-acp@0.0.1",
    targetArgv: undefined,
    expectedArgv: undefined,
  },
]) {
  test(`importSession ${scenario.name}`, async () => {
    await withTempHome("acpx-import-argv-", async (homeDir) => {
      const source = makeSessionRecord({
        acpxRecordId: "source-record",
        acpSessionId: "provider-session",
        agentCommand: "npx pi-acp@0.0.1",
        agentArgv: ["npx", "pi-acp@0.0.1"],
        cwd: homeDir,
        name: "carry",
      });
      await writeSessionRecordFile(homeDir, source);
      const archivePath = path.join(homeDir, "archive.json");
      await exportSession(
        { agentCommand: source.agentCommand, cwd: homeDir, name: "carry" },
        archivePath,
      );
      await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));
      const imported = await importSession(archivePath, {
        expectedAgentName: "pi",
        expectedAgentCommand: scenario.target,
        expectedAgentArgv: scenario.targetArgv,
      });
      const record = await resolveSessionRecord(imported.record_id);
      assert.equal(record.agentCommand, scenario.target);
      assert.deepEqual(record.agentArgv, scenario.expectedArgv);
    });
  });
}

test("session archives keep preferences and leave launch settings to the destination", async () => {
  await withTempHome("acpx-import-launch-", async (homeDir) => {
    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: "example-agent --acp",
      agentArgv: ["other-agent", "--saved"],
      cwd: homeDir,
      name: "carry",
      acpx: { session_options: { model: "example-model", env: { EXAMPLE_SETTING: "saved" } } },
    });
    await writeSessionRecordFile(homeDir, source);
    const archivePath = path.join(homeDir, "archive.json");
    await exportSession(
      { agentCommand: source.agentCommand, cwd: homeDir, name: "carry" },
      archivePath,
    );
    const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
      session: { state: { acpx: typeof source.acpx } };
    };
    assert.deepEqual(archive.session.state.acpx?.session_options, { model: "example-model" });
    const local = await resolveSessionRecord(source.acpxRecordId);
    assert.deepEqual(local.acpx?.session_options, source.acpx?.session_options);

    // Older archives included the source host's session environment.
    archive.session.state.acpx = source.acpx;
    await fs.writeFile(archivePath, JSON.stringify(archive));

    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));

    const imported = await importSession(archivePath, {
      expectedAgentCommand: source.agentCommand,
    });
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(record.agentCommand, source.agentCommand);
    assert.equal(record.agentArgv, undefined);
    assert.equal(record.acpx?.session_options?.model, "example-model");
    assert.equal(record.acpx?.session_options?.env, undefined);
  });
});

test("importSession ignores stale agent_name when commands match exactly", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.openclaw,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);
    await exportSession(
      { agentName: "codex", agentCommand: AGENT_REGISTRY.openclaw, cwd, name: "debug" },
      archivePath,
    );
    await fs.rm(sessionFilePath(homeDir, source.acpxRecordId));

    const imported = await importSession(archivePath, {
      expectedAgentName: "openclaw",
      expectedAgentCommand: AGENT_REGISTRY.openclaw,
    });
    const record = await resolveSessionRecord(imported.record_id);

    assert.equal(record.agentCommand, AGENT_REGISTRY.openclaw);
  });
});

test("importSession rejects destination scope collisions", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);
    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    await assert.rejects(importSession(archivePath), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "session-scope-exists");
      assert.equal((error as { exitCode?: unknown }).exitCode, 2);
      return true;
    });
  });
});

test("importSession rejects archives whose provider session id already exists locally", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
    });
    await writeSessionRecordFile(homeDir, source);
    await exportSession({ agentCommand: AGENT_REGISTRY.codex, cwd, name: "debug" }, archivePath);

    await assert.rejects(importSession(archivePath, { name: "debug-copy" }), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "session-provider-exists");
      assert.equal((error as { exitCode?: unknown }).exitCode, 2);
      return true;
    });
  });
});

test("importSession rejects provider session collisions across built-in command drift", async () => {
  await withTempHome("acpx-export-import-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });

    const oldCommand = "npx -y @agentclientprotocol/codex-acp@^0.0.1";
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: "existing-record",
        acpSessionId: "provider-session",
        agentCommand: oldCommand,
        cwd,
        name: "old-debug",
      }),
    );

    const archive = {
      format_version: 1,
      exported_at: "2026-01-01T00:00:00.000Z",
      exported_by: "source-user",
      session: {
        record_id: "source-record",
        name: "debug",
        agent: oldCommand,
        agent_name: "codex",
        cwd_relative: ".",
        cwd_original: ".",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        state: serializeSessionRecordForDisk(
          makeSessionRecord({
            acpxRecordId: "source-record",
            acpSessionId: "provider-session",
            agentCommand: oldCommand,
            cwd,
            name: "debug",
          }),
        ),
      },
      history: [],
    };
    await fs.writeFile(archivePath, `${JSON.stringify(archive, null, 2)}\n`, "utf8");

    await assert.rejects(
      importSession(archivePath, {
        name: "debug-copy",
        expectedAgentName: "codex",
        expectedAgentCommand: AGENT_REGISTRY.codex,
      }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "session-provider-exists");
        return true;
      },
    );
  });
});

test("importSession caps event_log.max_segments", async () => {
  await withTempHome("acpx-import-max-segments-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });
    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "debug",
      eventLog: {
        active_path: ".stream.ndjson",
        segment_count: 1,
        max_segment_bytes: 1024,
        max_segments: 100_000_000,
      },
    });
    await fs.writeFile(
      archivePath,
      JSON.stringify({
        format_version: 1,
        exported_at: "2026-01-01T00:00:00.000Z",
        exported_by: "acpx",
        session: {
          record_id: source.acpxRecordId,
          name: "debug",
          agent: source.agentCommand,
          cwd_relative: "workspace",
          cwd_original: "workspace",
          created_at: source.createdAt,
          updated_at: source.updated_at,
          state: serializeSessionRecordForDisk(source),
        },
        history: [{ jsonrpc: "2.0", method: "session/update", params: { text: "one" } }],
      }),
      "utf8",
    );

    const imported = await importSession(archivePath);
    const record = await resolveSessionRecord(imported.record_id);
    assert.equal(record.eventLog.max_segments, 1024);
  });
});

test("importSession rejects archives with non-ACP history entries before creating session files", async () => {
  const validMessage = { jsonrpc: "2.0", method: "session/update", params: { text: "ok" } };
  const invalidHistories: Array<{ name: string; history: unknown[]; badIndex: number }> = [
    {
      name: "forged turn_started marker",
      history: [{ schema: SESSION_JOURNAL_SCHEMA, type: "turn_started", request_id: "forged" }],
      badIndex: 0,
    },
    {
      name: "forged segment anchor",
      history: [
        {
          schema: SESSION_JOURNAL_SCHEMA,
          type: "segment",
          record_id: "forged",
          sequence: 0,
          message_sequence: 0,
          request_id: null,
        },
      ],
      badIndex: 0,
    },
    {
      name: "arbitrary schema object",
      history: [{ schema: "other" }],
      badIndex: 0,
    },
    {
      name: "malformed jsonrpc object",
      history: [{ jsonrpc: "2.0", nope: true }],
      badIndex: 0,
    },
    {
      name: "primitive string",
      history: ["not-jsonrpc"],
      badIndex: 0,
    },
    {
      name: "null entry after valid message",
      history: [validMessage, null],
      badIndex: 1,
    },
  ];

  for (const testCase of invalidHistories) {
    await withTempHome("acpx-import-invalid-history-", async (homeDir) => {
      const cwd = path.join(homeDir, "workspace");
      const archivePath = path.join(homeDir, "archive.json");
      await fs.mkdir(cwd, { recursive: true });
      const source = makeSessionRecord({
        acpxRecordId: "source-record",
        acpSessionId: "provider-session",
        agentCommand: AGENT_REGISTRY.codex,
        cwd,
        name: "broken",
      });
      await fs.writeFile(
        archivePath,
        JSON.stringify({
          format_version: 1,
          exported_at: "2026-01-01T00:00:00.000Z",
          exported_by: "acpx",
          session: {
            record_id: source.acpxRecordId,
            name: "broken",
            agent: source.agentCommand,
            cwd_relative: "workspace",
            cwd_original: "workspace",
            created_at: source.createdAt,
            updated_at: source.updated_at,
            state: serializeSessionRecordForDisk(source),
          },
          history: testCase.history,
        }),
        "utf8",
      );

      await assert.rejects(importSession(archivePath), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "invalid-archive", testCase.name);
        assert.equal((error as { exitCode?: unknown }).exitCode, 2, testCase.name);
        assert.match(
          (error as Error).message,
          new RegExp(
            `Invalid session export archive: history\\[${testCase.badIndex}\\] is not a valid ACP JSON-RPC message`,
          ),
          testCase.name,
        );
        return true;
      });

      await assert.rejects(
        fs.access(path.join(homeDir, ".acpx", "sessions")),
        { code: "ENOENT" },
        testCase.name,
      );
    });
  }
});

test("importSession accepts valid ACP history including extra schema fields without corrupting journal reads", async () => {
  await withTempHome("acpx-import-valid-history-", async (homeDir) => {
    const cwd = path.join(homeDir, "workspace");
    const archivePath = path.join(homeDir, "archive.json");
    await fs.mkdir(cwd, { recursive: true });
    const source = makeSessionRecord({
      acpxRecordId: "source-record",
      acpSessionId: "provider-session",
      agentCommand: AGENT_REGISTRY.codex,
      cwd,
      name: "valid",
    });
    const history = [
      { jsonrpc: "2.0", id: "req-1", method: "session/prompt", params: { prompt: [] } },
      { jsonrpc: "2.0", method: "session/update", params: { text: "hello" } },
      { jsonrpc: "2.0", id: "req-1", result: { stopReason: "end_turn" } },
      {
        jsonrpc: "2.0",
        method: "session/update",
        schema: SESSION_JOURNAL_SCHEMA,
        type: "turn_started",
        request_id: "spoofed",
      },
    ];
    await fs.writeFile(
      archivePath,
      JSON.stringify({
        format_version: 1,
        exported_at: "2026-01-01T00:00:00.000Z",
        exported_by: "acpx",
        session: {
          record_id: source.acpxRecordId,
          name: "valid",
          agent: source.agentCommand,
          cwd_relative: "workspace",
          cwd_original: "workspace",
          created_at: source.createdAt,
          updated_at: source.updated_at,
          state: serializeSessionRecordForDisk(source),
        },
        history,
      }),
      "utf8",
    );

    const imported = await importSession(archivePath);
    const record = await resolveSessionRecord(imported.record_id);
    assert.deepEqual(await readHistory(homeDir, imported.record_id), history);
    const snapshot = await new SessionJournalReader(record).read();
    assert.deepEqual(snapshot.events, []);
  });
});
