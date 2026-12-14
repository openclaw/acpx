import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runTimedExecFile } from "../src/acp/client-process.js";

const moduleUrl = new URL("../src/process-identity.js", import.meta.url);
const root = path.resolve(fileURLToPath(new URL("../..", moduleUrl)));

async function queryHost(flags: string[], script: string, env: NodeJS.ProcessEnv = {}) {
  const output = await runTimedExecFile(
    process.execPath,
    [
      ...flags,
      "--input-type=module",
      "-e",
      `import { probeProcessIdentity, readProcessTable } from ${JSON.stringify(moduleUrl.href)}; ${script}`,
    ],
    { timeoutMs: 30_000, env: { ...process.env, NODE_OPTIONS: "", ...env } },
  );
  return JSON.parse(output) as { state: string; table?: boolean; pending?: boolean };
}

test(
  "Linux queries preserve the permitted child path without a worker grant",
  { skip: process.platform !== "linux" },
  async () => {
    const result = await queryHost(
      ["--permission", "--allow-child-process", `--allow-fs-read=${root}`, "--allow-fs-read=/proc"],
      `const probe = await probeProcessIdentity(process.pid);
       const table = await readProcessTable(5000, process.pid, [process.pid]);
       console.log(JSON.stringify({state: probe.state, table: table.has(process.pid)}));`,
    );
    assert.deepEqual(result, { state: "alive", table: true });
  },
);

test(
  "Linux queries retain the child permission policy when procfs reads are denied",
  { skip: process.platform !== "linux" || Number(process.versions.node.split(".")[0]) < 26 },
  async () => {
    const result = await queryHost(
      ["--permission", "--allow-child-process", "--allow-worker", `--allow-fs-read=${root}`],
      `const probe = await probeProcessIdentity(process.pid);
       let table = true;
       try { await readProcessTable(5000); } catch { table = false; }
       console.log(JSON.stringify({state: probe.state, table}));`,
    );
    assert.deepEqual(result, { state: "unknown", table: false });
  },
);

test(
  "Linux queries do not replace a denied child path with a permitted worker",
  { skip: process.platform !== "linux" },
  async () => {
    const result = await queryHost(
      ["--permission", "--allow-worker", `--allow-fs-read=${root}`, "--allow-fs-read=/proc"],
      `const probe = await probeProcessIdentity(process.pid);
       let table = true;
       try { await readProcessTable(5000); } catch { table = false; }
       console.log(JSON.stringify({state: probe.state, table}));`,
    );
    assert.deepEqual(result, { state: "unknown", table: false });
  },
);

test(
  "Linux worker queries do not wait for the host libuv pool",
  { skip: process.platform !== "linux", timeout: 30_000 },
  async () => {
    const result = await queryHost(
      [],
      `import { pbkdf2 } from 'node:crypto';
       let pending = true;
       const busy = new Promise((resolve, reject) => {
         pbkdf2('fixture', 'fixture', 30000000, 16, 'sha256', error => {
           pending = false;
           if (error) reject(error); else resolve();
         });
       });
       const probe = await probeProcessIdentity(process.pid, 1000);
       console.log(JSON.stringify({state: probe.state, pending}));
       await busy;`,
      { UV_THREADPOOL_SIZE: "1" },
    );
    assert.deepEqual(result, { state: "alive", pending: true });
  },
);
