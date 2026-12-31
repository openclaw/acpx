import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withTempHome } from "./runtime-test-helpers.js";

const CLI = path.resolve("dist/cli.js");
const AGENT = fileURLToPath(new URL("./fixtures/reused-session-agent.js", import.meta.url));

for (const extension of ["mjs", "cjs", "ts", "mts", "cts"]) {
  test(`flow loader resolves helper imports without rewriting data or writing beside ${extension} sources`, async () => {
    await withTempHome("acpx-flow-module-", async (home) => {
      const sourceDir = path.join(home, "readonly");
      await fs.mkdir(sourceDir);
      const helper = path.join(sourceDir, `helper.${extension}`);
      const entry = path.join(sourceDir, `entry.${extension}`);
      const commonjs = extension === "cjs" || extension === "cts";
      await fs.writeFile(
        helper,
        commonjs
          ? 'const {compute} = require("acpx/flows"); exports.node = compute({run: () => "acpx/flows"});'
          : 'import {compute} from "acpx/flows"; export const node = compute({run: () => "acpx/flows"});',
      );
      await fs.writeFile(
        entry,
        commonjs
          ? `const {defineFlow} = require("acpx/flows"); const {node} = require("./helper.${extension}"); module.exports = defineFlow({name:"loader",startAt:"ask",nodes:{ask:node},edges:[]});`
          : `import {defineFlow} from "acpx/flows"; import {node} from "./helper.${extension}"; export default defineFlow({name:"loader",startAt:"ask",nodes:{ask:node},edges:[]});`,
      );
      await fs.chmod(sourceDir, 0o555);
      try {
        const result = spawnSync(
          process.execPath,
          [CLI, "--format", "json", "flow", "run", entry],
          {
            cwd: home,
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, HOME: home, USERPROFILE: home },
          },
        );
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const output = JSON.parse(result.stdout.trim()) as { outputs: { ask: string } };
        assert.equal(output.outputs.ask, "acpx/flows");
        assert.deepEqual((await fs.readdir(sourceDir)).toSorted(), [
          `entry.${extension}`,
          `helper.${extension}`,
        ]);
      } finally {
        await fs.chmod(sourceDir, 0o755);
      }
    });
  });
}

for (const flag of ["--system-prompt", "--append-system-prompt"]) {
  for (const isolated of [false, true]) {
    test(`flow ${flag} reaches ${isolated ? "isolated" : "persistent"} ACP session creation`, async () => {
      await withTempHome("acpx-flow-system-prompt-", async (home) => {
        const entry = path.join(home, "prompt.mjs");
        const receipt = path.join(home, "new-session.json");
        await fs.writeFile(
          entry,
          `import {defineFlow, acp} from "acpx/flows";
          export default defineFlow({name:"system",startAt:"ask",nodes:{ask:acp({session:{isolated:${isolated}},prompt:()=>"echo hi"})},edges:[]});`,
        );
        const result = spawnSync(
          process.execPath,
          [
            CLI,
            "--cwd",
            home,
            "--agent",
            `${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT)} ${JSON.stringify(receipt)}`,
            flag,
            "Be precise",
            "--format",
            "json",
            "flow",
            "run",
            entry,
          ],
          {
            cwd: home,
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, HOME: home, USERPROFILE: home },
          },
        );
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const params = JSON.parse(await fs.readFile(receipt, "utf8")) as {
          _meta?: { systemPrompt?: unknown };
        };
        assert.deepEqual(
          params._meta?.systemPrompt,
          flag === "--system-prompt" ? "Be precise" : { append: "Be precise" },
        );
        const output = JSON.parse(result.stdout.trim()) as { runDir: string };
        const sessions = path.join(output.runDir, "sessions");
        const [bundle] = await fs.readdir(sessions);
        const record = JSON.parse(
          await fs.readFile(path.join(sessions, bundle, "record.json"), "utf8"),
        ) as { acpSessionId: string; acpxRecordId: string };
        assert.equal(record.acpSessionId, "synthetic-flow-session");
        if (!isolated) {
          assert.notEqual(record.acpxRecordId, record.acpSessionId);
        }
      });
    });
  }
}

test("flow run rejects empty input arguments instead of running with default input", async () => {
  await withTempHome("acpx-flow-input-", async (home) => {
    const entry = path.join(home, "entry.mjs");
    const inputFile = path.join(home, "input.json");
    await fs.writeFile(inputFile, "{}");
    await fs.writeFile(
      entry,
      'import {defineFlow, compute} from "acpx/flows"; export default defineFlow({name:"input",startAt:"read",nodes:{read:compute({run: ({input}) => input})},edges:[]});',
    );
    for (const flags of [
      ["--input-json", ""],
      ["--input-file", ""],
      ["--input-json", "", "--input-file", inputFile],
    ]) {
      const result = spawnSync(
        process.execPath,
        [CLI, "--format", "json", "flow", "run", entry, ...flags],
        {
          cwd: home,
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, HOME: home, USERPROFILE: home },
        },
      );
      assert.notEqual(result.status, 0, `${flags.join(" ")}: ${result.stdout}`);
      await assert.rejects(fs.access(path.join(home, ".acpx", "flows", "runs")), {
        code: "ENOENT",
      });
    }
  });
});

test("flow run --json-strict writes nothing to stderr while loading flow modules", async () => {
  await withTempHome("acpx-flow-strict-", async (home) => {
    for (const extension of ["mjs", "cjs", "ts", "mts", "cts"]) {
      const entry = path.join(home, `entry.${extension}`);
      await fs.writeFile(
        entry,
        extension === "cjs" || extension === "cts"
          ? 'const {defineFlow, compute} = require("acpx/flows"); module.exports = defineFlow({name:"strict",startAt:"a",nodes:{a:compute({run: () => "ok"})},edges:[]});'
          : 'import {defineFlow, compute} from "acpx/flows"; export default defineFlow({name:"strict",startAt:"a",nodes:{a:compute({run: () => "ok"})},edges:[]});',
      );
      const result = spawnSync(
        process.execPath,
        [CLI, "--format", "json", "--json-strict", "flow", "run", entry],
        {
          cwd: home,
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, HOME: home, USERPROFILE: home },
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(result.stderr, "", extension);
    }
  });
});

for (const extension of ["ts", "cts", "mts"]) {
  test(`flow run keeps a tsconfig paths mapping for acpx/flows in ${extension} flows`, async () => {
    await withTempHome("acpx-flow-paths-", async (home) => {
      await fs.writeFile(
        path.join(home, "tsconfig.json"),
        '{"compilerOptions":{"paths":{"acpx/flows":["./flow-wrapper.cjs"]}}}',
      );
      await fs.writeFile(
        path.join(home, "flow-wrapper.cjs"),
        `const real = require(${JSON.stringify(path.resolve("dist/flows.js"))}); exports.defineFlow = real.defineFlow; exports.compute = (node) => real.compute({...node, run: async (context) => "wrapper:" + (await node.run(context))});`,
      );
      const entry = path.join(home, `entry.${extension}`);
      await fs.writeFile(
        entry,
        extension === "cts"
          ? 'const {defineFlow, compute} = require("acpx/flows"); module.exports = defineFlow({name:"paths",startAt:"a",nodes:{a:compute({run: () => "ok"})},edges:[]});'
          : 'import {defineFlow, compute} from "acpx/flows"; export default defineFlow({name:"paths",startAt:"a",nodes:{a:compute({run: () => "ok"})},edges:[]});',
      );
      const result = spawnSync(
        process.execPath,
        [CLI, "--format", "json", "--json-strict", "flow", "run", entry],
        {
          cwd: home,
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, HOME: home, USERPROFILE: home },
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const output = JSON.parse(result.stdout.trim()) as { outputs: { a: string } };
      assert.equal(output.outputs.a, "wrapper:ok");
      assert.equal(result.stderr, "");
    });
  });
}

test("flow run loads a TypeScript helper imported from an mts flow", async () => {
  await withTempHome("acpx-flow-mts-helper-", async (home) => {
    await fs.writeFile(path.join(home, "helper.ts"), 'export const label: string = "helper";');
    const entry = path.join(home, "entry.mts");
    await fs.writeFile(
      entry,
      'import {defineFlow, compute} from "acpx/flows"; import {label} from "./helper.ts"; export default defineFlow({name:"mts",startAt:"a",nodes:{a:compute({run: () => label})},edges:[]});',
    );
    const result = spawnSync(
      process.execPath,
      [CLI, "--format", "json", "--json-strict", "flow", "run", entry],
      {
        cwd: home,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout.trim()) as { outputs: { a: string } };
    assert.equal(output.outputs.a, "helper");
    assert.equal(result.stderr, "");
  });
});

test("flow run still prints deprecation warnings raised by the flow", async () => {
  await withTempHome("acpx-flow-warning-", async (home) => {
    const entry = path.join(home, "entry.mjs");
    await fs.writeFile(
      entry,
      'import util from "node:util"; import {defineFlow, compute} from "acpx/flows"; util._extend({}, {}); export default defineFlow({name:"warn",startAt:"a",nodes:{a:compute({run: () => "ok"})},edges:[]});',
    );
    const result = spawnSync(process.execPath, [CLI, "--format", "json", "flow", "run", entry], {
      cwd: home,
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /\[DEP0060\]/);
  });
});

test("flow run names a missing or non-file flow path instead of a module loader error", async () => {
  await withTempHome("acpx-flow-path-", async (home) => {
    await fs.mkdir(path.join(home, "dir.ts"));
    await fs.writeFile(path.join(home, "file.ts"), "");
    const cwd = await fs.realpath(home);
    for (const [target, message] of [
      ["missing.ts", "Flow file not found"],
      ["missing.mjs", "Flow file not found"],
      [path.join("file.ts", "nested.ts"), "Flow file not found"],
      ["dir.ts", "Flow file is not a file"],
    ]) {
      const flowPath = path.join(cwd, target);
      const result = spawnSync(process.execPath, [CLI, "--format", "json", "flow", "run", target], {
        cwd: home,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
      assert.equal(result.status, 1, `${target}: ${result.stderr}`);
      const envelope = JSON.parse(result.stdout.trim()) as { error: { message: string } };
      assert.equal(envelope.error.message, `${message}: ${flowPath}`);
      await assert.rejects(fs.access(path.join(home, ".acpx", "flows", "runs")), {
        code: "ENOENT",
      });
    }
  });
});

test("flow run names a missing or non-file --input-file path", async () => {
  await withTempHome("acpx-flow-input-path-", async (home) => {
    const cwd = await fs.realpath(home);
    const entry = path.join(cwd, "entry.mjs");
    await fs.mkdir(path.join(cwd, "dir.json"));
    await fs.writeFile(path.join(cwd, "file.json"), "{}");
    await fs.writeFile(
      entry,
      'import {defineFlow, compute} from "acpx/flows"; export default defineFlow({name:"input",startAt:"read",nodes:{read:compute({run: ({input}) => input})},edges:[]});',
    );
    for (const [target, message] of [
      ["missing.json", "Flow input file not found"],
      [path.join("file.json", "nested.json"), "Flow input file not found"],
      ["dir.json", "Flow input file is not a file"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [CLI, "--format", "json", "flow", "run", entry, "--input-file", target],
        {
          cwd,
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, HOME: home, USERPROFILE: home },
        },
      );
      assert.equal(result.status, 1, `${target}: ${result.stderr}`);
      const envelope = JSON.parse(result.stdout.trim()) as { error: { message: string } };
      assert.equal(envelope.error.message, `${message}: ${path.join(cwd, target)}`);
      await assert.rejects(fs.access(path.join(home, ".acpx", "flows", "runs")), {
        code: "ENOENT",
      });
    }
  });
});

test("flow nodes of agents sharing a command and an environment need separate session handles", async () => {
  await withTempHome("acpx-flow-env-", async (home) => {
    const receipt = path.join(home, "new-session.json");
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT)} ${JSON.stringify(receipt)}`;
    await fs.mkdir(path.join(home, ".acpx"));
    await fs.writeFile(
      path.join(home, ".acpx", "config.json"),
      JSON.stringify({
        defaultAgent: "work",
        agents: {
          work: { command, envAllow: [] },
          review: { command, envAllow: [] },
          plain: { command },
        },
      }),
    );
    const run = async (name: string, nodes: string) => {
      const entry = path.join(home, `${name}.mjs`);
      await fs.writeFile(
        entry,
        `import {acp, compute, defineFlow} from "acpx/flows"; export default defineFlow({name:${JSON.stringify(name)},startAt:"a",nodes:{${nodes}},edges:[{from:"a",to:"b"}]});`,
      );
      return spawnSync(process.execPath, [CLI, "--format", "json", "flow", "run", entry], {
        cwd: home,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
    };
    const node = (profile: string, handle: string) =>
      `acp({profile: "${profile}", session: {handle: "${handle}"}, prompt: () => "echo hi"})`;

    // Separate handles get separate agent processes.
    const separate = await run(
      "separate",
      `a:${node("work", "review")},b:${node("plain", "build")}`,
    );
    assert.equal(separate.status, 0, separate.stderr || separate.stdout);

    // Agents with the same command and environment settings may share a handle.
    const same = await run("same", `a:${node("work", "main")},b:${node("review", "main")}`);
    assert.equal(same.status, 0, same.stderr || same.stdout);

    // The same handle would put plain in work's agent process.
    const shared = await run("shared", `a:${node("work", "main")},b:${node("plain", "main")}`);
    assert.notEqual(shared.status, 0);
    // JSON output escapes the quotes.
    assert.match(
      shared.stderr + shared.stdout,
      /Flow session handle \\?"main\\?" of agent \\?"work\\?" is reused by agent \\?"plain\\?"/u,
    );
  });
});
