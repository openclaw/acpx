import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import {
  observeProcessIncarnation,
  probeProcessIdentity,
  readProcessTable,
} from "../src/process-identity.js";

test(
  "Linux process tables and identity queries never spawn a child",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const execFile = t.mock.method(childProcess, "execFile", () => {
      throw new Error("Linux procfs queries must not spawn a child");
    });
    const spawn = t.mock.method(childProcess, "spawn", () => {
      throw new Error("Linux procfs queries must not spawn a child");
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const table = await readProcessTable(5_000, process.pid, [process.pid]);
    const entry = table.get(process.pid);
    assert(entry);
    assert.equal(entry.parentPid, process.ppid);
    assert.equal(entry.birth.kind, "linux-proc");
    assert(entry.clockTicksPerSecond && entry.clockTicksPerSecond > 0n);
    assert.deepEqual(await probeProcessIdentity(process.pid), {
      state: "alive",
      identity: entry.birth,
    });
    assert.equal(await observeProcessIncarnation(process.pid, entry.birth), "matching");
    assert.equal(execFile.mock.callCount(), 0);
    assert.equal(spawn.mock.callCount(), 0);
  },
);
