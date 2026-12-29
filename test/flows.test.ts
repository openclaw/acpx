import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp/client.js";
import { TimeoutError } from "../src/async-control.js";
import { decision, decisionEdge } from "../src/flows/decision.js";
import { validateFlowDefinition } from "../src/flows/graph.js";
import { extractJsonObject, parseJsonObject, parseStrictJsonObject } from "../src/flows/json.js";
import { createRunId } from "../src/flows/runtime-support.js";
import {
  FlowRunner,
  acp,
  action,
  checkpoint,
  compute,
  defineFlow,
  shell,
} from "../src/flows/runtime.js";
import type {
  FlowDefinition,
  FlowRunState,
  FunctionActionNodeDefinition,
  ShellActionExecution,
  ShellActionNodeDefinition,
} from "../src/flows/runtime.js";
import { type FlowRunStore, flowRunsBaseDir } from "../src/flows/store.js";
import { listSessions } from "../src/session/persistence.js";
import type { PromptInput } from "../src/types.js";

const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const MOCK_AGENT_COMMAND = `node ${JSON.stringify(MOCK_AGENT_PATH)}`;
const TEST_CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const TEST_QUEUE_OWNER_ARGS = JSON.stringify([TEST_CLI_PATH, "__queue-owner"]);
const FLOW_AUTHORING_TEST_ROOTS = [
  path.resolve(process.cwd(), "examples/flows"),
  path.resolve(process.cwd(), "test/fixtures"),
];

test("timed-out persistent flow sessions retain their initialized protocol capabilities", async () => {
  await withTempHome(async () => {
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session`,
        cwd: process.cwd(),
      }),
      permissionMode: "deny-all",
      outputRoot: path.join(os.homedir(), "runs"),
    });
    const flow = defineFlow({
      name: "capability-timeout",
      startAt: "ask",
      nodes: {
        ask: acp({ timeoutMs: 2_000, prompt: () => "sleep 9000" }),
      },
      edges: [],
    });
    await assert.rejects(runner.run(flow, {}), TimeoutError);
    const [record] = await listSessions();
    assert.ok(record);
    assert.equal(record.protocolVersion, 1);
    assert.equal(record.agentCapabilities?.loadSession, true);
  });
});

async function collectFlowFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const flowFiles: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      flowFiles.push(...(await collectFlowFiles(entryPath)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".flow.ts")) {
      flowFiles.push(entryPath);
    }
  }

  return flowFiles;
}

test("extractJsonObject parses direct, fenced, and embedded JSON", () => {
  assert.deepEqual(extractJsonObject('{"ok":true}'), { ok: true });
  assert.deepEqual(extractJsonObject("[1,2,3]"), [1, 2, 3]);
  assert.deepEqual(extractJsonObject('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(extractJsonObject('before {"ok":true} after'), { ok: true });
  assert.deepEqual(extractJsonObject('status {not json} then {"ok":true}'), { ok: true });
  assert.deepEqual(extractJsonObject('before [{"ok":"yes"}] after'), [{ ok: "yes" }]);
  assert.deepEqual(extractJsonObject('before {"message":"brace } in string","ok":true} after'), {
    message: "brace } in string",
    ok: true,
  });
  assert.deepEqual(extractJsonObject('before {"quote":"\\"","ok":true} after'), {
    quote: '"',
    ok: true,
  });
});

test("parseJsonObject supports strict and fenced-only modes", () => {
  assert.deepEqual(parseStrictJsonObject('{"ok":true}'), { ok: true });
  assert.deepEqual(parseJsonObject('```json\n{"ok":true}\n```', { mode: "fenced" }), {
    ok: true,
  });
  assert.throws(
    () => parseJsonObject(undefined as unknown as string),
    /Expected JSON output, got empty text/,
  );
  assert.throws(
    () => parseJsonObject(null as unknown as string),
    /Expected JSON output, got empty text/,
  );
  assert.throws(
    () => parseJsonObject(Symbol("empty") as unknown as string),
    /Could not parse JSON from assistant output:\nSymbol\(empty\)/,
  );
  assert.throws(() => parseStrictJsonObject('before {"ok":true} after'), /Could not parse JSON/);
  assert.throws(
    () => parseJsonObject('before {"ok":true} after', { mode: "fenced" }),
    /Could not parse JSON/,
  );
  assert.throws(
    () => parseJsonObject("before [1, 2} after", { mode: "compat" }),
    /Could not parse JSON/,
  );
});

test("compat JSON recovery preserves large and late candidates", () => {
  assert.deepEqual(extractJsonObject(`${"x".repeat(1_048_577)}{"ok":true}`), { ok: true });
  assert.deepEqual(extractJsonObject(`${"[x] ".repeat(1_000)}{"ok":true}`), { ok: true });
  const value = { text: "x".repeat(1_048_577) };
  const json = JSON.stringify(value);
  for (const text of [json, `\`\`\`json\n${json}\n\`\`\``, `before ${json} after`]) {
    assert.deepEqual(extractJsonObject(text), value);
  }
});

test("compat JSON recovery preserves candidate ordering and independent string state", () => {
  for (const text of [
    'before { broken {"ok":true} } after',
    'before [mismatch} then {"ok":true}',
  ]) {
    assert.deepEqual(extractJsonObject(text), { ok: true });
  }
  assert.deepEqual(extractJsonObject('before [{"ok":true}] after'), [{ ok: true }]);
  assert.deepEqual(extractJsonObject('"quoted {} prose" {"later":true}'), {});
  assert.deepEqual(extractJsonObject('{"message":"{}", nope} {"later":true}'), {});
});

test("compat JSON recovery bounds scanning and failed parse work", () => {
  const parserUrl = new URL("../src/flows/json.js", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import { extractJsonObject } from ${JSON.stringify(parserUrl)};
    for (const text of [
      '{'.repeat(100_000),
      '['.repeat(100_000) + '0,' + ']'.repeat(100_000),
    ]) assert.throws(() => extractJsonObject(text), /Could not parse JSON/);
    process.stdout.write('bounded');
  `,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "bounded");
});

test("compat recovery stops when ambiguous prefixes exhaust work before a valid candidate", () => {
  const json = JSON.stringify({ text: "x".repeat(1_000) });
  // Earlier unmatched openers consume scan work; the candidate also needs parse work.
  assert.deepEqual(extractJsonObject(`${"{".repeat(6)}${json}`), JSON.parse(json));
  assert.throws(() => extractJsonObject(`${"{".repeat(7)}${json}`), /Could not parse JSON/);
});

test("parseJsonObject parses fenced JSON without regex backtracking", () => {
  assert.deepEqual(parseJsonObject('```JSON\r\n{"ok":true}\n```', { mode: "fenced" }), {
    ok: true,
  });
  assert.deepEqual(parseJsonObject('```\n{"ok":true}\n```', { mode: "fenced" }), {
    ok: true,
  });
  assert.throws(() => parseJsonObject("```json\n", { mode: "fenced" }), /Could not parse JSON/);
});

for (const value of [
  { message: "literal ``` and ```` fences", ok: true },
  { "key```": 'escaped " before ``` and " after' },
  { message: "backslash \\ before ```", tail: "\\" },
  { message: 'backslash quote \\" before ```' },
  ["```", { nested: "```" }],
  "```",
]) {
  test(`parseJsonObject preserves fenced JSON string content ${JSON.stringify(value)}`, () => {
    const json = JSON.stringify(value);
    for (const opener of ["```json\n", "```JSON\r\n", "```\n"]) {
      const fenced = opener + json + "\n```";
      assert.deepEqual(parseJsonObject(fenced, { mode: "fenced" }), value);
      assert.deepEqual(parseJsonObject(fenced), value);
      assert.deepEqual(parseJsonObject(json, { mode: "strict" }), value);
      assert.throws(() => parseJsonObject(fenced, { mode: "strict" }), /Could not parse JSON/);
    }
  });
}

test("parseJsonObject requires a closing fence outside a complete JSON string", () => {
  for (const text of [
    '```json\n{"message":"```"}',
    '```json\n{"message":"unterminated ```\n```',
    '```json\n{"message":"```",}\n```',
    '```json\n{"ok":true} trailing "quote"\n```',
  ]) {
    assert.throws(() => parseJsonObject(text, { mode: "fenced" }), /Could not parse JSON/);
  }
  assert.deepEqual(
    parseJsonObject('```json\n{"first":true}\n```\n{"second":true}', { mode: "fenced" }),
    { first: true },
  );
});

test("fenced JSON scanning stays bounded with repeated literal fences", () => {
  const parserUrl = new URL("../src/flows/json.js", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import { parseJsonObject } from ${JSON.stringify(parserUrl)};
    const fence = String.fromCharCode(96).repeat(3);
    const value = { text: (fence + String.fromCharCode(34, 92)).repeat(100_000) };
    const text = fence + 'json' + String.fromCharCode(10) + JSON.stringify(value);
    assert.deepEqual(parseJsonObject(text + String.fromCharCode(10) + fence, { mode: 'fenced' }), value);
    assert.throws(() => parseJsonObject(text, { mode: 'fenced' }), /Could not parse JSON/);
    process.stdout.write('bounded');
  `,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "bounded");
});

test("createRunId slugifies flow names without regex backtracking", () => {
  assert.match(
    createRunId("  Publish: BIG Result!!!  "),
    /^\d{4}-.*-publish-big-result-[a-f0-9-]+$/,
  );
});

test("decision builds an acp node that scaffolds the prompt and validates the choice", async () => {
  const node = decision({
    choices: ["continue", "checkpoint"] as const,
    question: "Decide.",
  });

  assert.equal(node.nodeType, "acp");
  assert.equal(typeof node.prompt, "function");
  assert.equal(typeof node.parse, "function");

  const promptText = (await node.prompt({
    input: undefined,
    outputs: {},
    results: {},
    state: {} as never,
    services: {},
  })) as string;
  assert.match(promptText, /Decide\./);
  assert.match(promptText, /Return exactly one JSON object with this shape:/);
  assert.match(promptText, /"route": "continue" \| "checkpoint"/);
  assert.match(promptText, /"reason": "short justification"/);

  const valid = (await node.parse?.('{"route":"continue","reason":"clear"}', {} as never)) as
    | Record<string, unknown>
    | undefined;
  assert.deepEqual(valid, { route: "continue", reason: "clear" });

  await assert.rejects(
    async () => node.parse?.('{"route":"sideways"}', {} as never),
    /Decision returned invalid route="sideways"; expected one of "continue", "checkpoint"/,
  );
  await assert.rejects(
    async () => node.parse?.('{"reason":"none"}', {} as never),
    /Decision returned invalid route=undefined/,
  );
  await assert.rejects(
    async () => node.parse?.("[1,2,3]", {} as never),
    /Decision response must be a JSON object/,
  );
});

test("decision honors a custom field name and forwards acp options", async () => {
  const node = decision({
    field: "verdict",
    choices: ["yes", "no"] as const,
    question: () => Promise.resolve("Approve?"),
    profile: "claude",
    timeoutMs: 1234,
  });

  assert.equal(node.profile, "claude");
  assert.equal(node.timeoutMs, 1234);

  const promptText = (await node.prompt({
    input: undefined,
    outputs: {},
    results: {},
    state: {} as never,
    services: {},
  })) as string;
  assert.match(promptText, /"verdict": "yes" \| "no"/);

  const valid = (await node.parse?.('{"verdict":"yes"}', {} as never)) as
    | Record<string, unknown>
    | undefined;
  assert.deepEqual(valid, { verdict: "yes" });
});

test("decisionEdge produces a switch edge keyed on the chosen field", () => {
  const edge = decisionEdge({
    from: "classify",
    choices: ["continue", "checkpoint"] as const,
    cases: { continue: "continue_lane", checkpoint: "checkpoint_lane" },
  });
  assert.deepEqual(edge, {
    from: "classify",
    switch: {
      on: "$.route",
      cases: { continue: "continue_lane", checkpoint: "checkpoint_lane" },
    },
  });

  const customField = decisionEdge({
    from: "approve",
    field: "verdict",
    choices: ["yes", "no"] as const,
    cases: { yes: "ship", no: "rollback" },
  });
  assert.equal("switch" in customField && customField.switch.on, "$.verdict");
});

test("decision validates choices, field names, and edge cases", () => {
  assert.throws(
    () =>
      decision({
        choices: [],
        question: "Choose.",
      }),
    /Decision choices must include at least one value/,
  );

  assert.throws(
    () =>
      decision({
        choices: ["yes", "yes"],
        question: "Choose.",
      }),
    /Decision choices must be unique/,
  );

  assert.throws(
    () =>
      decision({
        field: "bad.path",
        choices: ["yes"],
        question: "Choose.",
      }),
    /Decision field must be a simple JSON key/,
  );

  assert.throws(
    () =>
      decisionEdge({
        from: "classify",
        choices: ["yes", "no"] as const,
        cases: { yes: "ship" } as Record<"yes" | "no", string>,
      }),
    /Decision edge is missing case for choice "no"/,
  );
});

test("FlowRunner routes through decision helpers", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-decision-cwd-"));

    try {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: MOCK_AGENT_COMMAND,
          cwd,
        }),
        permissionMode: "approve-all",
        ttlMs: 1_000,
      });
      const choices = ["continue", "checkpoint"] as const;
      const flow = defineFlow({
        name: "decision-branch-test",
        startAt: "classify",
        nodes: {
          classify: decision({
            session: {
              isolated: true,
            },
            choices,
            question: ({ input }) => {
              const route = (input as { route: string }).route;
              return `echo ${JSON.stringify({ route, reason: "mocked" })}`;
            },
          }),
          continue_lane: action({
            run: () => ({ ok: true }),
          }),
          checkpoint_lane: checkpoint({
            run: () => ({ ok: false }),
          }),
        },
        edges: [
          decisionEdge({
            from: "classify",
            choices,
            cases: {
              continue: "continue_lane",
              checkpoint: "checkpoint_lane",
            },
          }),
        ],
      });

      const result = await runner.run(flow, { route: "continue" });
      assert.equal(result.state.status, "completed");
      assert.deepEqual(result.state.outputs.classify, { route: "continue", reason: "mocked" });
      assert.deepEqual(result.state.outputs.continue_lane, { ok: true });
      assert.equal(result.state.outputs.checkpoint_lane, undefined);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("flow node helpers validate node-local shape before runtime", () => {
  const acpNode = acp({
    prompt: () => "hello",
    cwd: ({ state }) => state.runId,
    session: {
      handle: "main",
      isolated: true,
    },
    parse: (text) => ({ text }),
    timeoutMs: 100,
    heartbeatMs: 10,
    statusDetail: "Prompting",
  });
  assert.equal(acpNode.nodeType, "acp");
  assert.equal(acpNode.session?.handle, "main");

  const extensibleNode = compute({
    run: () => ({ ok: true }),
    metadata: {
      label: "keep",
    },
  } as Parameters<typeof compute>[0] & {
    metadata: {
      label: string;
    };
  });
  assert.deepEqual((extensibleNode as unknown as { metadata: { label: string } }).metadata, {
    label: "keep",
  });

  assert.throws(
    () =>
      acp({
        prompt: () => "",
        cwd: 1,
      } as unknown as Parameters<typeof acp>[0]),
    /Invalid acp node definition: cwd: .*cwd must be a function/,
  );

  assert.throws(
    () =>
      acp({
        parse: (text: string) => text,
      } as unknown as Parameters<typeof acp>[0]),
    /Invalid acp node definition: prompt: prompt must be a function/,
  );

  assert.throws(
    () =>
      action({
        run: () => ({ ok: true }),
        exec: () => ({
          command: process.execPath,
        }),
      } as unknown as Omit<FunctionActionNodeDefinition & ShellActionNodeDefinition, "nodeType">),
    /Invalid action node definition: action nodes must define exactly one of run or exec/,
  );

  assert.throws(
    () =>
      shell({
        exec: () => ({
          command: process.execPath,
        }),
        run: () => ({ ok: true }),
      } as unknown as Omit<ShellActionNodeDefinition, "nodeType">),
    /Invalid shell action node definition: shell action nodes must not define run/,
  );

  assert.throws(
    () =>
      shell({
        parse: (result: { stdout: string }) => result.stdout,
      } as unknown as Omit<ShellActionNodeDefinition, "nodeType">),
    /Invalid shell action node definition: exec: exec must be a function/,
  );

  const checkpointNode = checkpoint({
    summary: "Ready for review",
    run: () => ({ approved: true }),
  });
  assert.equal(checkpointNode.summary, "Ready for review");
  assert.equal(typeof checkpointNode.run, "function");

  assert.deepEqual(checkpoint(), {
    nodeType: "checkpoint",
  });
});

test("defineFlow validates flow definition shape before execution", () => {
  const extensibleFlow = defineFlow({
    run: {
      title: "Extensible flow",
    },
    permissions: {
      requiredMode: "approve-all",
      requireExplicitGrant: true,
      reason: "integration test",
    },
    name: "extensible-flow",
    startAt: "start",
    metadata: {
      keep: true,
    },
    nodes: {
      start: {
        ...compute({
          run: () => ({ ok: true }),
        }),
        metadata: {
          label: "start",
        },
      },
    },
    edges: [],
  });
  assert.deepEqual(extensibleFlow.metadata, {
    keep: true,
  });
  assert.deepEqual(
    (extensibleFlow.nodes.start as unknown as { metadata: { label: string } }).metadata,
    {
      label: "start",
    },
  );

  assert.throws(
    () =>
      defineFlow({
        run: {
          title: 1,
        },
        name: "invalid-node-flow",
        startAt: "start",
        nodes: {
          start: {
            nodeType: "acp",
            prompt: "echo hello",
          },
        },
        edges: [],
      } as unknown as FlowDefinition),
    /Invalid flow definition: run\.title:/,
  );

  assert.throws(
    () =>
      defineFlow({
        permissions: {
          requiredMode: "bad-mode",
        },
        name: "invalid-permissions-flow",
        startAt: "start",
        nodes: {
          start: compute({
            run: () => ({ ok: true }),
          }),
        },
        edges: [],
      } as unknown as FlowDefinition),
    /Invalid flow definition: permissions\.requiredMode:/,
  );

  assert.throws(
    () =>
      defineFlow({
        name: "invalid-node-flow",
        startAt: "start",
        nodes: {
          start: {
            nodeType: "acp",
            prompt: "echo hello",
          },
        },
        edges: [],
      } as unknown as FlowDefinition),
    /Invalid flow node "start": prompt: prompt must be a function/,
  );

  assert.throws(
    () =>
      defineFlow({
        name: "ambiguous-edge-flow",
        startAt: "start",
        nodes: {
          start: compute({
            run: () => ({ ok: true }),
          }),
          next: compute({
            run: () => ({ ok: true }),
          }),
        },
        edges: [
          {
            from: "start",
            to: "next",
            switch: {
              on: "$.route",
              cases: {
                ok: "next",
              },
            },
          },
        ],
      }),
    /Invalid flow definition: edges\.0: edge must define exactly one of to or switch/,
  );

  assert.throws(
    () =>
      defineFlow({
        name: "invalid-edge-flow",
        startAt: "start",
        nodes: {
          start: compute({
            run: () => ({ ok: true }),
          }),
        },
        edges: [
          {
            from: "start",
            switch: {
              on: 1,
              cases: {
                ok: "start",
              },
            },
          },
        ],
      } as unknown as FlowDefinition),
    /Invalid flow definition: edges\.0:/,
  );
});

test("defineFlow allows staged assembly before full graph validation", () => {
  const nodes: FlowDefinition["nodes"] = {};
  const flow = defineFlow({
    name: "staged-flow",
    startAt: "start",
    nodes,
    edges: [],
  });

  nodes.start = compute({
    run: () => ({ ok: true }),
  });

  assert.equal(flow.nodes.start?.nodeType, "compute");
  assert.doesNotThrow(() => validateFlowDefinition(flow));
});

test("validateFlowDefinition accepts structural copies of defined flows", () => {
  const flow = {
    ...defineFlow({
      name: "copied-flow",
      startAt: "done",
      nodes: {
        done: compute({
          run: () => ({ ok: true }),
        }),
      },
      edges: [],
    }),
  } as FlowDefinition;

  assert.doesNotThrow(() => validateFlowDefinition(flow));
});

test('repo flow modules use defineFlow(...) and import from "acpx/flows"', async () => {
  const flowPaths = (await Promise.all(FLOW_AUTHORING_TEST_ROOTS.map(collectFlowFiles))).flat();

  assert.ok(flowPaths.length > 0, "expected repo flow modules to exist");

  for (const flowPath of flowPaths) {
    const source = await fs.readFile(flowPath, "utf8");
    const relativePath = path.relative(process.cwd(), flowPath);

    assert.match(
      source,
      /from ["']acpx\/flows["']/,
      `${relativePath} must import flow helpers from "acpx/flows"`,
    );
    assert.doesNotMatch(
      source,
      /from ["'](?:\.\.\/)+src\/flows(?:\.js)?["']/,
      `${relativePath} must not import flow helpers via relative src/flows paths`,
    );
    assert.match(
      source,
      /defineFlow\(/,
      `${relativePath} must define its flow with defineFlow(...)`,
    );
  }
});

test("FlowRunner executes isolated ACP nodes and branches deterministically", async () => {
  await withTempHome(async (homeDir) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-cwd-"));

    try {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: "display-only-invalid-command",
          agentArgv: ["node", MOCK_AGENT_PATH],
          cwd,
        }),
        permissionMode: "approve-all",
        ttlMs: 1_000,
      });

      const flow = defineFlow({
        name: "branch-test",
        startAt: "first",
        nodes: {
          first: acp({
            session: {
              isolated: true,
            },
            async prompt({ input }) {
              const next = (input as { next: string }).next;
              return `echo ${JSON.stringify({ next })}`;
            },
            parse: (text) => extractJsonObject(text),
          }),
          second: acp({
            session: {
              isolated: true,
            },
            async prompt() {
              return 'echo {"seen":"second"}';
            },
            parse: (text) => extractJsonObject(text),
          }),
          route: compute({
            run: ({ outputs }) => ({
              next: (outputs.first as { next: string }).next,
            }),
          }),
          yes: action({
            run: () => ({ ok: true }),
          }),
          no: action({
            run: () => ({ ok: false }),
          }),
        },
        edges: [
          { from: "first", to: "second" },
          { from: "second", to: "route" },
          {
            from: "route",
            switch: {
              on: "$.next",
              cases: {
                yes: "yes",
                no: "no",
              },
            },
          },
        ],
      });

      const result = await runner.run(flow, { next: "yes" });
      assert.equal(result.state.status, "completed");
      assert.deepEqual(result.state.outputs.yes, { ok: true });
      assert.equal(result.state.outputs.no, undefined);
      assert.ok(
        Object.values(result.state.sessionBindings).every(
          (binding) => binding.agentArgv?.[1] === MOCK_AGENT_PATH,
        ),
      );
      assert.match(result.runDir, new RegExp(escapeRegExp(flowRunsBaseDir(homeDir))));
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner resolves and persists dynamic run titles", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-run-title-"));

    try {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: MOCK_AGENT_COMMAND,
          cwd: outputRoot,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "title-test",
        run: {
          title: ({ input }) => {
            const payload = input as { repo: string; prNumber: number };
            const repoName = payload.repo.split("/").at(-1);
            return `PR-triage-${repoName}-${payload.prNumber}`;
          },
        },
        startAt: "done",
        nodes: {
          done: compute({
            run: () => ({ ok: true }),
          }),
        },
        edges: [],
      });

      const result = await runner.run(flow, {
        repo: "openclaw/acpx",
        prNumber: 128,
      });
      const manifest = JSON.parse(
        await fs.readFile(path.join(result.runDir, "manifest.json"), "utf8"),
      ) as {
        runTitle?: string;
      };
      const runProjection = JSON.parse(
        await fs.readFile(path.join(result.runDir, "projections", "run.json"), "utf8"),
      ) as {
        runTitle?: string;
      };

      assert.equal(result.state.runTitle, "PR-triage-acpx-128");
      assert.equal(manifest.runTitle, "PR-triage-acpx-128");
      assert.equal(runProjection.runTitle, "PR-triage-acpx-128");
    } finally {
      await fs.rm(outputRoot, { recursive: true, force: true });
    }
  });
});

test("FlowRunner writes isolated ACP bundle traces and artifacts", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-isolated-trace-"));

    try {
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session`,
          agentArgv: ["node", MOCK_AGENT_PATH, "--supports-load-session"],
          cwd,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "isolated-trace-test",
        startAt: "only",
        nodes: {
          only: acp({
            session: {
              isolated: true,
            },
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [],
      });

      const result = await runner.run(flow, {});
      const manifest = JSON.parse(
        await fs.readFile(path.join(result.runDir, "manifest.json"), "utf8"),
      ) as {
        sessions: Array<{ id: string; recordPath: string; eventsPath: string }>;
      };
      const steps = JSON.parse(
        await fs.readFile(path.join(result.runDir, "projections", "steps.json"), "utf8"),
      ) as Array<{
        attemptId: string;
        trace?: {
          sessionId?: string;
          promptArtifact?: { path: string };
          rawResponseArtifact?: { path: string };
          conversation?: {
            messageStart: number;
            messageEnd: number;
            eventStartSeq: number;
            eventEndSeq: number;
          };
        };
      }>;
      const traceEvents = (await fs.readFile(path.join(result.runDir, "trace.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type?: string });

      assert.equal(result.state.status, "completed");
      assert.equal(manifest.sessions.length, 1);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]?.attemptId, "only#1");
      assert.equal(steps[0]?.trace?.sessionId, manifest.sessions[0]?.id);
      assert.equal(steps[0]?.trace?.conversation?.messageStart, 0);
      assert.equal(steps[0]?.trace?.conversation?.eventStartSeq, 1);
      assert.ok(steps[0]?.trace?.promptArtifact?.path);
      assert.ok(steps[0]?.trace?.rawResponseArtifact?.path);
      assert.ok(traceEvents.some((event) => event.type === "acp_prompt_prepared"));
      assert.ok(traceEvents.some((event) => event.type === "acp_response_parsed"));

      const record = JSON.parse(
        await fs.readFile(path.join(result.runDir, manifest.sessions[0].recordPath), "utf8"),
      ) as { messages: unknown[]; lastSeq: number };
      const bundledEvents = (
        await fs.readFile(path.join(result.runDir, manifest.sessions[0].eventsPath), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { seq?: number; direction?: string });

      assert.ok(record.messages.length >= 2);
      assert.equal(record.lastSeq, bundledEvents.length);
      assert.equal(bundledEvents[0]?.seq, 1);
      assert.ok(
        bundledEvents.every(
          (event) => event.direction === "inbound" || event.direction === "outbound",
        ),
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner writes persistent ACP bundle traces and session bindings", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-persistent-trace-"));

    try {
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: "display-only-invalid-command --supports-load-session",
          agentArgv: ["node", MOCK_AGENT_PATH, "--supports-load-session"],
          cwd,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "persistent-trace-test",
        startAt: "only",
        nodes: {
          only: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [],
      });

      const result = await runner.run(flow, {});
      const manifest = JSON.parse(
        await fs.readFile(path.join(result.runDir, "manifest.json"), "utf8"),
      ) as {
        sessions: Array<{ id: string; recordPath: string; eventsPath: string }>;
      };
      const steps = JSON.parse(
        await fs.readFile(path.join(result.runDir, "projections", "steps.json"), "utf8"),
      ) as Array<{
        session?: { bundleId?: string };
        trace?: {
          sessionId?: string;
          conversation?: {
            messageStart: number;
            messageEnd: number;
            eventStartSeq: number;
            eventEndSeq: number;
          };
        };
      }>;
      const traceEvents = (await fs.readFile(path.join(result.runDir, "trace.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type?: string; sessionId?: string });

      assert.equal(result.state.status, "completed");
      assert.equal(manifest.sessions.length, 1);
      assert.equal(Object.values(result.state.sessionBindings).length, 1);
      assert.deepEqual(Object.values(result.state.sessionBindings)[0]?.agentArgv, [
        "node",
        MOCK_AGENT_PATH,
        "--supports-load-session",
      ]);
      assert.equal(steps[0]?.session?.bundleId, manifest.sessions[0]?.id);
      assert.equal(steps[0]?.trace?.sessionId, manifest.sessions[0]?.id);
      assert.ok(steps[0]?.trace?.conversation?.eventEndSeq);
      assert.ok(traceEvents.some((event) => event.type === "session_bound"));
      assert.ok(traceEvents.some((event) => event.type === "acp_response_parsed"));

      const record = JSON.parse(
        await fs.readFile(path.join(result.runDir, manifest.sessions[0].recordPath), "utf8"),
      ) as { messages: unknown[]; lastSeq: number; agentArgv?: string[] };
      const bundledEvents = (
        await fs.readFile(path.join(result.runDir, manifest.sessions[0].eventsPath), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { seq?: number });

      assert.ok(record.messages.length >= 2);
      assert.deepEqual(record.agentArgv, ["node", MOCK_AGENT_PATH, "--supports-load-session"]);
      assert.equal(record.lastSeq, bundledEvents.length);
      assert.equal(bundledEvents[0]?.seq, 1);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner keeps the first persistent prompt on the creating client when empty sessions cannot be reloaded", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-persistent-first-turn-"));

    try {
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-fails-on-empty`,
          cwd,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "persistent-first-turn-test",
        startAt: "only",
        nodes: {
          only: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [],
      });

      const result = await runner.run(flow, {});
      assert.equal(result.state.status, "completed");
      assert.deepEqual(result.state.outputs.only, { ok: true });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner fails persistent ACP sessions when session/load cannot resume the saved session", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-persistent-resume-"));

    try {
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session --load-session-not-found`,
          cwd,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "persistent-resume-not-found-test",
        startAt: "first",
        nodes: {
          first: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
          second: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [{ from: "first", to: "second" }],
      });

      await assert.rejects(
        async () => await runner.run(flow, {}),
        /Persistent ACP session .* could not be resumed: .*resource not found/i,
      );

      const runDir = await waitForRunDir(outputRoot, "persistent-resume-not-found-test");
      const state = await readRunJson(runDir);
      assert.equal(state.status, "failed");
      assert.match(String(state.error), /Persistent ACP session .* could not be resumed/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner fails persistent ACP sessions when the agent cannot reload the same session", async () => {
  await withTempHome(async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-persistent-no-load-"));

    try {
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: MOCK_AGENT_COMMAND,
          cwd,
        }),
        permissionMode: "approve-all",
        outputRoot,
      });

      const flow = defineFlow({
        name: "persistent-resume-unsupported-test",
        startAt: "first",
        nodes: {
          first: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
          second: acp({
            prompt: () => 'echo {"ok":true}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [{ from: "first", to: "second" }],
      });

      await assert.rejects(
        async () => await runner.run(flow, {}),
        /session\/load|loadSession|persistent ACP/i,
      );

      const runDir = await waitForRunDir(outputRoot, "persistent-resume-unsupported-test");
      const state = await readRunJson(runDir);
      assert.equal(state.status, "failed");
      assert.match(String(state.error), /session\/load|loadSession|persistent ACP/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test("FlowRunner stops at checkpoint nodes and marks the run as waiting", async () => {
  await withTempHome(async () => {
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot: await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-")),
    });

    const flow = defineFlow({
      name: "checkpoint-test",
      startAt: "prepare",
      nodes: {
        prepare: action({
          run: () => ({ prepared: true }),
        }),
        wait_for_human: checkpoint({
          summary: "needs review",
        }),
        after_wait: action({
          run: () => ({ unreachable: true }),
        }),
      },
      edges: [
        { from: "prepare", to: "wait_for_human" },
        { from: "wait_for_human", to: "after_wait" },
      ],
    });

    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "waiting");
    assert.equal(result.state.waitingOn, "wait_for_human");
    assert.deepEqual(result.state.outputs.prepare, { prepared: true });
    assert.equal(result.state.outputs.after_wait, undefined);
  });
});

test("FlowRunner marks a checkpoint run failed when waiting snapshot persistence fails", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const store = (
      runner as unknown as { store: { writeSnapshot: (...args: unknown[]) => Promise<void> } }
    ).store;
    const originalWriteSnapshot = store.writeSnapshot.bind(store);
    let injected = false;
    store.writeSnapshot = async (...args: unknown[]) => {
      const state = args[1] as { status?: string };
      const event = args[2] as { type?: string };
      if (!injected && state.status === "waiting" && event.type === "node_outcome") {
        injected = true;
        throw new Error("checkpoint snapshot failed");
      }
      await originalWriteSnapshot(...args);
    };

    const flow = defineFlow({
      name: "checkpoint-persist-failure-test",
      startAt: "wait_for_human",
      nodes: {
        wait_for_human: checkpoint({
          summary: "needs review",
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), /checkpoint snapshot failed/);

    const runDir = await waitForRunDir(outputRoot, "checkpoint-persist-failure-test");
    const state = await readRunJson(runDir);
    assert.equal(state.status, "failed");
    assert.equal(state.error, "checkpoint snapshot failed");
  });
});

test("FlowRunner executes native shell actions and parses structured output", async () => {
  await withTempHome(async () => {
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot: await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-")),
    });

    const flow = defineFlow({
      name: "shell-test",
      startAt: "transform",
      nodes: {
        transform: shell({
          exec: () => ({
            command: process.execPath,
            args: ["-e", 'process.stdout.write(JSON.stringify({ok:true, value:"shell"}))'],
          }),
          parse: (result) => extractJsonObject(result.stdout),
        }),
      },
      edges: [],
    });

    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "completed");
    assert.deepEqual(result.state.outputs.transform, { ok: true, value: "shell" });
  });
});

test("FlowRunner marks a completed run failed when the final snapshot write fails", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const store = (
      runner as unknown as { store: { writeSnapshot: (...args: unknown[]) => Promise<void> } }
    ).store;
    const originalWriteSnapshot = store.writeSnapshot.bind(store);
    let injected = false;
    store.writeSnapshot = async (...args: unknown[]) => {
      const event = args[2] as { type?: string };
      if (!injected && event.type === "run_completed") {
        injected = true;
        throw new Error("completion snapshot failed");
      }
      await originalWriteSnapshot(...args);
    };

    const flow = defineFlow({
      name: "completion-persist-failure-test",
      startAt: "done",
      nodes: {
        done: compute({
          run: () => ({ ok: true }),
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), /completion snapshot failed/);

    const runDir = await waitForRunDir(outputRoot, "completion-persist-failure-test");
    const state = await readRunJson(runDir);
    assert.equal(state.status, "failed");
    assert.equal(state.error, "completion snapshot failed");
  });
});

test("full flow validation rejects multiple outgoing edges from the same node", () => {
  const flow = defineFlow({
    name: "ambiguous-edges",
    startAt: "start",
    nodes: {
      start: compute({
        run: () => ({ ok: true }),
      }),
      one: action({
        run: () => ({ branch: 1 }),
      }),
      two: action({
        run: () => ({ branch: 2 }),
      }),
    },
    edges: [
      { from: "start", to: "one" },
      { from: "start", to: "two" },
    ],
  });

  assert.throws(
    () => validateFlowDefinition(flow),
    /Flow node must not declare multiple outgoing edges: start/,
  );
});

test("FlowRunner persists active node state while a shell step is running", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "heartbeat-test",
      startAt: "slow",
      nodes: {
        slow: shell({
          heartbeatMs: 25,
          exec: () => ({
            command: process.execPath,
            args: [
              "-e",
              "setTimeout(() => process.stdout.write(JSON.stringify({done:true})), 150)",
            ],
          }),
          parse: (result) => extractJsonObject(result.stdout),
        }),
      },
      edges: [],
    });

    const runPromise = runner.run(flow, {});
    const runDir = await waitForRunDir(outputRoot, "heartbeat-test");
    const activeState = await waitFor(async () => {
      const state = await readRunJson(runDir);
      if (state.currentNode === "slow" && state.status === "running") {
        return state;
      }
      return null;
    }, 2_000);

    assert.equal(activeState.currentNode, "slow");
    assert.equal(activeState.currentNodeType, "action");
    assert.ok(typeof activeState.currentNodeStartedAt === "string");
    assert.ok(typeof activeState.lastHeartbeatAt === "string");

    const result = await runPromise;
    assert.equal(result.state.status, "completed");
    assert.equal(result.state.currentNode, undefined);
  });
});

for (const rejectWrite of [false, true]) {
  test(`FlowRunner bounds pending heartbeat writes and resumes after ${rejectWrite ? "failure" : "success"}`, async (t) => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-heartbeat-"));
    let startStep = () => {};
    let finishStep = () => {};
    let finishWrite = () => {};
    const started = new Promise<void>((resolve) => {
      startStep = resolve;
    });
    const step = new Promise<void>((resolve) => {
      finishStep = resolve;
    });
    const write = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const runner = new FlowRunner({
      resolveAgent: () => ({ agentName: "unused", agentCommand: "unused", cwd: process.cwd() }),
      permissionMode: "approve-all",
      outputRoot,
    });
    const store = (runner as unknown as { store: FlowRunStore }).store;
    let writes = 0;
    t.mock.method(store, "writeLive", async () => {
      writes += 1;
      await write;
      if (rejectWrite) {
        throw new Error("slow heartbeat storage failed");
      }
    });
    t.mock.timers.enable({ apis: ["setInterval"] });

    const running = runner.run(
      defineFlow({
        name: "slow-heartbeat-storage",
        startAt: "wait",
        nodes: {
          wait: compute({
            heartbeatMs: 25,
            run: async () => {
              startStep();
              await step;
              return { ok: true };
            },
          }),
        },
        edges: [],
      }),
      {},
    );

    try {
      await started;
      t.mock.timers.tick(25);
      assert.equal(writes, 1);
      t.mock.timers.tick(100);
      assert.equal(writes, 1, "slow storage must not accumulate concurrent heartbeat writes");
      finishWrite();
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(25);
      assert.equal(writes, 2, "heartbeats must resume after the pending write settles");
      finishStep();
      assert.equal((await running).state.status, "completed");
    } finally {
      finishWrite();
      finishStep();
      await running;
      await fs.rm(outputRoot, { recursive: true, force: true });
    }
  });
}

test("FlowRunner lets ACP nodes run in a dynamic working directory", async () => {
  await withTempHome(async () => {
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-base-cwd-"));
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-worktree-"));

    try {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session`,
          cwd: baseCwd,
        }),
        permissionMode: "approve-all",
        outputRoot: await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-")),
      });

      const flow = defineFlow({
        name: "dynamic-cwd-test",
        startAt: "prepare",
        nodes: {
          prepare: action({
            run: () => ({ worktree }),
          }),
          inspect: acp({
            cwd: ({ outputs }) => (outputs.prepare as { worktree: string }).worktree,
            prompt: () => {
              const script = "process.stdout.write(process.cwd())";
              return `terminal ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
            },
            parse: (text) => text.trim().split("\n")[0] ?? "",
          }),
        },
        edges: [{ from: "prepare", to: "inspect" }],
      });

      const result = await runner.run(flow, {});
      assert.equal(result.state.status, "completed");
      assert.equal(
        await fs.realpath(String(result.state.outputs.inspect)),
        await fs.realpath(worktree),
      );
      const bindings = Object.values(result.state.sessionBindings);
      assert.equal(bindings.length, 1);
      assert.equal(await fs.realpath(bindings[0]?.cwd ?? ""), await fs.realpath(worktree));
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
      await fs.rm(worktree, { recursive: true, force: true });
    }
  });
});

test("FlowRunner keeps same session handles isolated by working directory", async () => {
  await withTempHome(async () => {
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-base-cwd-"));
    const worktreeA = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-worktree-a-"));
    const worktreeB = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-worktree-b-"));

    try {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --supports-load-session`,
          cwd: baseCwd,
        }),
        permissionMode: "approve-all",
        outputRoot: await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-")),
      });

      const flow = defineFlow({
        name: "session-cwd-split-test",
        startAt: "first",
        nodes: {
          first: acp({
            session: {
              handle: "main",
            },
            cwd: () => worktreeA,
            prompt: () => 'echo {"where":"A"}',
            parse: (text) => extractJsonObject(text),
          }),
          second: acp({
            session: {
              handle: "main",
            },
            cwd: () => worktreeB,
            prompt: () => 'echo {"where":"B"}',
            parse: (text) => extractJsonObject(text),
          }),
        },
        edges: [{ from: "first", to: "second" }],
      });

      const result = await runner.run(flow, {});
      assert.equal(result.state.status, "completed");
      assert.deepEqual(result.state.outputs.first, { where: "A" });
      assert.deepEqual(result.state.outputs.second, { where: "B" });
      const bindings = Object.values(result.state.sessionBindings);
      assert.equal(bindings.length, 2);
      const bindingCwds = new Set(bindings.map((binding) => binding.cwd));
      assert.deepEqual(bindingCwds, new Set([worktreeA, worktreeB]));
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
      await fs.rm(worktreeA, { recursive: true, force: true });
      await fs.rm(worktreeB, { recursive: true, force: true });
    }
  });
});

test("FlowRunner marks timed out shell steps explicitly", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "timeout-test",
      startAt: "slow",
      nodes: {
        slow: shell({
          exec: () => ({
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 1000)"],
            timeoutMs: 50,
          }),
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    const runDir = await waitForRunDir(outputRoot, "timeout-test");
    const state = await readRunJson(runDir);
    assert.equal(state.status, "timed_out");
    assert.match(String(state.error), /Timed out after 50ms/);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.nodeId, "slow");
    assert.equal(slowResult.nodeType, "action");
    assert.equal(slowResult.outcome, "timed_out");
    assert.equal(slowResult.error, "Timed out after 50ms");
    assert.equal(typeof slowResult.startedAt, "string");
    assert.equal(typeof slowResult.finishedAt, "string");
    assert.equal(typeof slowResult.durationMs, "number");
  });
});

test("FlowRunner preserves shell timeoutMs 0 as no action deadline", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
      defaultNodeTimeoutMs: 5_000,
    });

    const flow = defineFlow({
      name: "timeout-zero-ok",
      startAt: "ok",
      nodes: {
        ok: shell({
          exec: () => ({
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 80)"],
            // Explicit zero: no shell-action deadline (must not become 1ms SIGTERM).
            timeoutMs: 0,
          }),
        }),
      },
      edges: [],
    });

    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "completed");
  });
});

test("FlowRunner can route timed out nodes by outcome", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "timeout-route-test",
      startAt: "slow",
      nodes: {
        slow: shell({
          exec: () => ({
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 1000)"],
            timeoutMs: 50,
          }),
        }),
        after_timeout: action({
          run: ({ results }) => ({
            routed: true,
            outcome: results.slow?.outcome,
          }),
        }),
      },
      edges: [
        {
          from: "slow",
          switch: {
            on: "$result.outcome",
            cases: {
              timed_out: "after_timeout",
            },
          },
        },
      ],
    });

    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "completed");
    assert.equal(result.state.results.slow?.outcome, "timed_out");
    assert.deepEqual(result.state.outputs.after_timeout, {
      routed: true,
      outcome: "timed_out",
    });
  });
});

test("FlowRunner times out async shell exec callbacks", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "shell-exec-timeout-test",
      startAt: "slow",
      nodes: {
        slow: shell({
          timeoutMs: 50,
          exec: async () => await new Promise<ShellActionExecution>(() => {}),
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    const runDir = await waitForRunDir(outputRoot, "shell-exec-timeout-test");
    const state = await readRunJson(runDir);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.outcome, "timed_out");
  });
});

test("FlowRunner times out async shell parse callbacks", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    let parseEntered = false;
    let parseSignal: AbortSignal | undefined;
    const flow = defineFlow({
      name: "shell-parse-timeout-test",
      startAt: "slow",
      nodes: {
        slow: shell({
          timeoutMs: 2_000,
          exec: () => ({
            command: process.execPath,
            args: ["-e", 'process.stdout.write("ok")'],
          }),
          parse: async (result, context) => {
            assert.equal(result.stdout, "ok");
            assert.equal(result.exitCode, 0);
            assert.equal(result.signal, null);
            assert.equal(context.signal?.aborted, false);
            parseEntered = true;
            parseSignal = context.signal;
            return await new Promise(() => {});
          },
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    assert.equal(parseEntered, true, "the deadline must expire during parsing, not startup");
    assert.equal(parseSignal?.aborted, true);
    const runDir = await waitForRunDir(outputRoot, "shell-parse-timeout-test");
    const state = await readRunJson(runDir);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.outcome, "timed_out");
  });
});

test("FlowRunner times out async ACP prompt callbacks", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: MOCK_AGENT_COMMAND,
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "acp-prompt-timeout-test",
      startAt: "slow",
      nodes: {
        slow: acp({
          session: {
            isolated: true,
          },
          timeoutMs: 50,
          prompt: async () => await new Promise<PromptInput>(() => {}),
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    const runDir = await waitForRunDir(outputRoot, "acp-prompt-timeout-test");
    const state = await readRunJson(runDir);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.outcome, "timed_out");
  });
});

test("FlowRunner times out async ACP parse callbacks", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: MOCK_AGENT_COMMAND,
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });
    let parseCalls = 0;
    const flow = defineFlow({
      name: "acp-parse-timeout-test",
      startAt: "slow",
      nodes: {
        slow: acp({
          session: {
            isolated: true,
          },
          timeoutMs: 5_000,
          prompt: () => "hello",
          parse: async () => {
            parseCalls += 1;
            return await new Promise(() => {});
          },
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    assert.equal(parseCalls, 1, "the deadline must exercise an admitted parser callback");
    const runDir = await waitForRunDir(outputRoot, "acp-parse-timeout-test");
    const state = await readRunJson(runDir);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.outcome, "timed_out");
  });
});

test("FlowRunner respects per-node timeouts while creating persistent ACP sessions", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });
    const runnerHarness = runner as unknown as {
      ensureSessionBinding: () => Promise<unknown>;
    };
    runnerHarness.ensureSessionBinding = async () => await new Promise(() => {});

    const flow = defineFlow({
      name: "acp-session-create-timeout-test",
      startAt: "slow",
      nodes: {
        slow: acp({
          timeoutMs: 50,
          prompt: () => "hello",
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    const runDir = await waitForRunDir(outputRoot, "acp-session-create-timeout-test");
    const state = await readRunJson(runDir);
    const slowResult = (state.results as Record<string, Record<string, unknown>>).slow;
    assert.equal(slowResult.outcome, "timed_out");
  });
});

test("FlowRunner times out async checkpoint callbacks", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "checkpoint-timeout-test",
      startAt: "wait",
      nodes: {
        wait: checkpoint({
          timeoutMs: 50,
          run: async () => await new Promise(() => {}),
        }),
      },
      edges: [],
    });

    await assert.rejects(async () => await runner.run(flow, {}), TimeoutError);
    const runDir = await waitForRunDir(outputRoot, "checkpoint-timeout-test");
    const state = await readRunJson(runDir);
    const waitResult = (state.results as Record<string, Record<string, unknown>>).wait;
    assert.equal(waitResult.outcome, "timed_out");
  });
});

test("FlowRunner stores successful node results separately from outputs", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-store-"));
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "unused",
        agentCommand: "unused",
        cwd: process.cwd(),
      }),
      permissionMode: "approve-all",
      outputRoot,
    });

    const flow = defineFlow({
      name: "result-state-test",
      startAt: "first",
      nodes: {
        first: compute({
          run: () => ({ next: "done" }),
        }),
        done: action({
          run: ({ results }) => ({
            firstOutcome: results.first?.outcome,
          }),
        }),
      },
      edges: [{ from: "first", to: "done" }],
    });

    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "completed");
    assert.equal(result.state.results.first?.outcome, "ok");
    assert.deepEqual(result.state.outputs.first, { next: "done" });
    assert.deepEqual(result.state.outputs.done, { firstOutcome: "ok" });
  });
});

test("FlowRunner preserves failures instead of following direct or output edges", async () => {
  await withTempHome(async (homeDir) => {
    const runner = new FlowRunner({
      resolveAgent: () => ({ agentName: "unused", agentCommand: "unused", cwd: homeDir }),
      permissionMode: "deny-all",
      outputRoot: path.join(homeDir, "runs"),
    });
    const failure = new Error("original failure");
    for (const target of ["direct", "$output.route", "invalid.path"]) {
      const flow = defineFlow({
        name: "failure-route",
        startAt: "fail",
        nodes: {
          fail: compute({
            run: () => {
              throw failure;
            },
          }),
          after: compute({ run: () => assert.fail("failed node must not continue") }),
        },
        edges:
          target === "direct"
            ? [{ from: "fail", to: "after" }]
            : [{ from: "fail", switch: { on: target, cases: { go: "after" } } }],
      });
      await assert.rejects(runner.run(flow, {}), (error: unknown) => error === failure);
    }
  });
});

test("FlowRunner records callback and output serialization failures as failed steps", async () => {
  await withTempHome(async (homeDir) => {
    const outputRoot = path.join(homeDir, "runs");
    const runner = new FlowRunner({
      resolveAgent: () => ({ agentName: "unused", agentCommand: "unused", cwd: homeDir }),
      permissionMode: "deny-all",
      outputRoot,
    });
    for (const makeNode of [compute, action, checkpoint]) {
      for (const value of [undefined, null, false, new Error("callback failed"), 1n]) {
        const flow = defineFlow({
          name: "callback-failure",
          startAt: "callback",
          nodes: {
            callback: makeNode({
              run: () => {
                if (typeof value === "bigint") {
                  return value;
                }
                throw value;
              },
            }),
          },
          edges: [],
        });
        await assert.rejects(runner.run(flow, {}), (error: unknown) => {
          if (typeof value === "bigint") {
            assert.match(String(error), /BigInt/i);
          } else {
            assert.equal(error, value);
          }
          return true;
        });
        const runDir = await waitForRunDir(outputRoot, flow.name);
        const state = await readRunJson(runDir);
        assert.equal(state.status, "failed");
        const result = (state.results as Record<string, Record<string, unknown>>).callback;
        assert.equal(result.outcome, "failed");
        assert.equal(result.nodeType, flow.nodes.callback.nodeType);
        assert.equal(result.output, undefined);
        assert.deepEqual(state.outputs, {});
        await fs.rm(runDir, { recursive: true });
      }
    }
  });
});

async function withTempHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  const previousHome = process.env.HOME;
  const previousQueueOwnerArgs = process.env.ACPX_QUEUE_OWNER_ARGS;
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-home-"));
  process.env.HOME = homeDir;
  process.env.ACPX_QUEUE_OWNER_ARGS = TEST_QUEUE_OWNER_ARGS;

  try {
    await run(homeDir);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousQueueOwnerArgs === undefined) {
      delete process.env.ACPX_QUEUE_OWNER_ARGS;
    } else {
      process.env.ACPX_QUEUE_OWNER_ARGS = previousQueueOwnerArgs;
    }
    await fs.rm(homeDir, { recursive: true, force: true });
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function waitForRunDir(outputRoot: string, flowName: string): Promise<string> {
  return await waitFor(async () => {
    const entries = await fs.readdir(outputRoot);
    const match = entries.find((entry) => entry.includes(flowName));
    return match ? path.join(outputRoot, match) : null;
  }, 2_000);
}

async function readRunJson(runDir: string): Promise<Record<string, unknown>> {
  const payload = await fs.readFile(path.join(runDir, "projections", "run.json"), "utf8");
  return JSON.parse(payload) as Record<string, unknown>;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value != null) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw lastError instanceof Error ? lastError : new Error("Timed out waiting for condition");
}

test("FlowRunner does not launch a shell action when its executor resolves after timeout", async () => {
  await withTempHome(async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-late-"));
    const marker = path.join(outputRoot, "must-not-exist");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new FlowRunner({
      resolveAgent: () => ({ agentName: "unused", agentCommand: "unused", cwd: outputRoot }),
      permissionMode: "deny-all",
      outputRoot,
    });
    const flow = defineFlow({
      name: "late-executor",
      startAt: "late",
      nodes: {
        late: shell({
          timeoutMs: 20,
          exec: async () => {
            await gate;
            return {
              command: process.execPath,
              args: [
                "-e",
                `require('node:fs').writeFileSync(${JSON.stringify(marker)},'launched')`,
              ],
              timeoutMs: 0,
            };
          },
        }),
      },
      edges: [],
    });
    try {
      await assert.rejects(runner.run(flow, {}), TimeoutError);
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await assert.rejects(fs.access(marker), { code: "ENOENT" });
    } finally {
      release();
      await fs.rm(outputRoot, { recursive: true, force: true });
    }
  });
});

const GRAPH_KEYS = ["", "__proto__", "constructor", "toString"] as const;
const INHERITED_KEYS = ["__proto__", "constructor", "toString"] as const;

async function withGraphKeyRunner(
  run: (runner: FlowRunner, root: string) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-flow-keys-"));
  try {
    const runner = new FlowRunner({
      resolveAgent: () => ({ agentName: "unused", agentCommand: "unused", cwd: root }),
      permissionMode: "deny-all",
      outputRoot: root,
    });
    await run(runner, root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function readGraphKeyRun(runDir: string): Promise<FlowRunState> {
  return JSON.parse(
    await fs.readFile(path.join(runDir, "projections", "run.json"), "utf8"),
  ) as FlowRunState;
}

function assertOwnSuccessfulNode(state: FlowRunState, key: string, output: unknown): void {
  assert.equal(Object.hasOwn(state.outputs, key), true, `own output ${JSON.stringify(key)}`);
  assert.equal(Object.hasOwn(state.results, key), true, `own result ${JSON.stringify(key)}`);
  assert.deepEqual(state.outputs[key], output);
  assert.equal(state.results[key].nodeId, key);
  assert.equal(state.results[key].outcome, "ok");
  assert.deepEqual(state.results[key].output, output);
}

test("flow keys: FlowRunner preserves every exact graph key through callbacks and persistence", async () => {
  await withGraphKeyRunner(async (runner) => {
    const visited: string[] = [];
    const nodes = Object.fromEntries(
      GRAPH_KEYS.map((key, index) => [
        key,
        compute({
          run: ({ state }) => {
            visited.push(key);
            const previous = GRAPH_KEYS[index - 1];
            if (previous !== undefined) {
              assertOwnSuccessfulNode(state, previous, { nodeId: previous });
            }
            return { nodeId: key };
          },
        }),
      ]),
    );
    const flow = defineFlow({
      name: "exact-graph-keys",
      startAt: "",
      nodes,
      edges: GRAPH_KEYS.slice(1).map((to, index) => ({ from: GRAPH_KEYS[index], to })),
    });
    const result = await runner.run(flow, {});
    assert.equal(result.state.status, "completed");
    assert.deepEqual(visited, [...GRAPH_KEYS]);
    assert.deepEqual(
      result.state.steps.map((step) => step.nodeId),
      [...GRAPH_KEYS],
    );
    const saved = await readGraphKeyRun(result.runDir);
    assert.equal(saved.status, "completed");
    assert.deepEqual(
      saved.steps.map((step) => step.nodeId),
      [...GRAPH_KEYS],
    );
    for (const key of GRAPH_KEYS) {
      assertOwnSuccessfulNode(result.state, key, { nodeId: key });
      assertOwnSuccessfulNode(saved, key, { nodeId: key });
    }
    assert.deepEqual(Object.keys(saved.outputs), [...GRAPH_KEYS]);
    assert.deepEqual(Object.keys(saved.results), [...GRAPH_KEYS]);
    const snapshot = JSON.parse(
      await fs.readFile(path.join(result.runDir, "flow.json"), "utf8"),
    ) as {
      startAt: string;
      nodes: Record<string, unknown>;
    };
    assert.equal(snapshot.startAt, "");
    assert.deepEqual(Object.keys(snapshot.nodes), [...GRAPH_KEYS]);
  });
});

test("flow keys: FlowRunner routes own raw switch keys and targets including empty strings", async () => {
  await withGraphKeyRunner(async (runner) => {
    for (const key of GRAPH_KEYS) {
      const visited: string[] = [];
      const output = { marker: "selected", key };
      const flow = defineFlow({
        name: "own-case-keys",
        startAt: "choose",
        nodes: {
          choose: compute({ run: () => ({ route: key }) }),
          [key]: compute({
            run: () => {
              visited.push(key);
              return output;
            },
          }),
          observe: compute({
            run: ({ state }) => {
              assertOwnSuccessfulNode(state, key, output);
              return "observed";
            },
          }),
        },
        edges: [
          { from: "choose", switch: { on: "$.route", cases: { [key]: key } } },
          { from: key, to: "observe" },
        ],
      });
      const result = await runner.run(flow, {});
      assert.equal(result.state.status, "completed");
      assert.deepEqual(visited, [key]);
      assert.deepEqual(
        result.state.steps.map((step) => step.nodeId),
        ["choose", key, "observe"],
      );
      assertOwnSuccessfulNode(result.state, key, output);
      assertOwnSuccessfulNode(await readGraphKeyRun(result.runDir), key, output);
    }
  });
});

test("flow keys: FlowRunner follows a direct edge to an empty-string node", async () => {
  await withGraphKeyRunner(async (runner) => {
    const result = await runner.run(
      defineFlow({
        name: "empty-direct-target",
        startAt: "first",
        nodes: {
          first: compute({ run: () => "first" }),
          "": compute({ run: () => "empty target" }),
        },
        edges: [{ from: "first", to: "" }],
      }),
      {},
    );
    assert.deepEqual(
      result.state.steps.map((step) => step.nodeId),
      ["first", ""],
    );
    assertOwnSuccessfulNode(await readGraphKeyRun(result.runDir), "", "empty target");
  });
});

test("flow keys: FlowRunner routes failed results to an empty-string recovery node", async () => {
  await withGraphKeyRunner(async (runner) => {
    const result = await runner.run(
      defineFlow({
        name: "empty-recovery-target",
        startAt: "work",
        nodes: {
          work: compute({
            run: () => {
              throw new Error("recoverable");
            },
          }),
          "": compute({ run: () => ({ recovered: true }) }),
        },
        edges: [{ from: "work", switch: { on: "$result.outcome", cases: { failed: "" } } }],
      }),
      {},
    );
    for (const state of [result.state, await readGraphKeyRun(result.runDir)]) {
      assert.equal(state.status, "completed");
      assert.deepEqual(
        state.steps.map((step) => step.nodeId),
        ["work", ""],
      );
      assert.equal(state.results.work.outcome, "failed");
      assert.equal(state.results.work.error, "recoverable");
      assert.equal(Object.hasOwn(state.outputs, "work"), false);
      assertOwnSuccessfulNode(state, "", { recovered: true });
    }
  });
});

test("flow keys: FlowRunner publishes special-key checkpoint outputs and exact waiting IDs", async () => {
  await withGraphKeyRunner(async (runner) => {
    for (const key of ["", "__proto__"]) {
      const output = { summary: "review marker", key };
      const result = await runner.run(
        defineFlow({
          name: "special-checkpoint",
          startAt: key,
          nodes: {
            [key]: checkpoint({ run: () => output }),
            after: compute({ run: () => assert.fail("checkpoint successor must not run") }),
          },
          edges: [{ from: key, to: "after" }],
        }),
        {},
      );
      for (const state of [result.state, await readGraphKeyRun(result.runDir)]) {
        assert.equal(state.status, "waiting");
        assert.equal(state.waitingOn, key);
        assert.deepEqual(
          state.steps.map((step) => step.nodeId),
          [key],
        );
        assertOwnSuccessfulNode(state, key, output);
        assert.equal(Object.hasOwn(state.results, "after"), false);
      }
    }
  });
});

test("flow keys: FlowRunner rejects inherited node references before executing callbacks", async () => {
  await withGraphKeyRunner(async (runner, root) => {
    for (const missing of INHERITED_KEYS) {
      for (const position of ["start", "from", "to", "case"] as const) {
        let called = false;
        const node = compute({
          run: () => {
            called = true;
            return { route: "go" };
          },
        });
        const flow = defineFlow({
          name: "missing-own-node",
          startAt: position === "start" ? missing : "start",
          nodes: { start: node, done: node },
          edges:
            position === "start"
              ? []
              : position === "case"
                ? [{ from: "start", switch: { on: "$.route", cases: { go: missing } } }]
                : [
                    {
                      from: position === "from" ? missing : "start",
                      to: position === "to" ? missing : "done",
                    },
                  ],
        });
        const diagnostic =
          position === "start"
            ? /Flow start node is missing:/
            : position === "from"
              ? /Flow edge references unknown from-node:/
              : position === "to"
                ? /Flow edge references unknown to-node:/
                : /Flow switch references unknown to-node:/;
        await assert.rejects(runner.run(flow, {}), diagnostic);
        assert.equal(called, false);
      }
    }
    assert.deepEqual(await fs.readdir(root), []);
  });
});

test("flow keys: FlowRunner rejects unmatched inherited switch cases and persists the routing failure", async () => {
  await withGraphKeyRunner(async (runner, root) => {
    for (const missing of INHERITED_KEYS) {
      let successorCalled = false;
      const before = new Set(await fs.readdir(root));
      const flow = defineFlow({
        name: "missing-own-case",
        startAt: "choose",
        nodes: {
          choose: compute({ run: () => ({ route: missing }) }),
          done: compute({
            run: () => {
              successorCalled = true;
              return "unexpected";
            },
          }),
        },
        edges: [{ from: "choose", switch: { on: "$.route", cases: { allowed: "done" } } }],
      });
      await assert.rejects(runner.run(flow, {}), /No flow switch case for \$\.route=/);
      assert.equal(successorCalled, false);
      const created = (await fs.readdir(root)).filter((name) => !before.has(name));
      assert.equal(created.length, 1);
      const saved = await readGraphKeyRun(path.join(root, created[0]));
      assert.equal(saved.status, "failed");
      assert.match(saved.error ?? "", /No flow switch case for \$\.route=/);
      assert.deepEqual(
        saved.steps.map((step) => step.nodeId),
        ["choose"],
      );
      assertOwnSuccessfulNode(saved, "choose", { route: missing });
      assert.equal(Object.hasOwn(saved.results, "done"), false);
    }
  });
});

test("flow keys: defineFlow validates original own __proto__ node and case values", () => {
  assert.throws(
    () =>
      defineFlow({
        name: "invalid-prototype-node",
        startAt: "__proto__",
        nodes: { ["__proto__"]: { nodeType: "compute", run: "not callable" } },
        edges: [],
      } as unknown as FlowDefinition),
    /Invalid flow node "__proto__":/,
  );
  assert.throws(
    () =>
      defineFlow({
        name: "invalid-prototype-case",
        startAt: "choose",
        nodes: { choose: compute({ run: () => ({ route: "__proto__" }) }) },
        edges: [{ from: "choose", switch: { on: "$.route", cases: { ["__proto__"]: 7 } } }],
      } as unknown as FlowDefinition),
    /Invalid flow definition:/,
  );
});

for (const key of ["ordinary", "__proto__", "constructor", "toString"]) {
  test(`flow keys: a standalone ${key} node publishes own output and result`, async () => {
    await withGraphKeyRunner(async (runner) => {
      const output = { marker: key };
      const result = await runner.run(
        defineFlow({
          name: "standalone-key",
          startAt: key,
          nodes: { [key]: compute({ run: () => output }) },
          edges: [],
        }),
        {},
      );
      assertOwnSuccessfulNode(result.state, key, output);
      assertOwnSuccessfulNode(await readGraphKeyRun(result.runDir), key, output);
    });
  });
}

test("flow keys: an own switch ignores an inherited direct target", async () => {
  await withGraphKeyRunner(async (runner) => {
    const visited: string[] = [];
    const edge = {
      from: "choose",
      switch: { on: "$.route", cases: { go: "selected" } },
    };
    Object.setPrototypeOf(edge, { to: "unselected" });
    const result = await runner.run(
      defineFlow({
        name: "own-switch",
        startAt: "choose",
        nodes: {
          choose: compute({ run: () => ({ route: "go" }) }),
          selected: compute({
            run: () => {
              visited.push("selected");
              return "selected";
            },
          }),
          unselected: compute({
            run: () => {
              visited.push("unselected");
              return "unselected";
            },
          }),
        },
        edges: [edge],
      }),
      {},
    );
    assert.deepEqual(visited, ["selected"]);
    assert.deepEqual(
      result.state.steps.map((step) => step.nodeId),
      ["choose", "selected"],
    );
  });
});

test("flow keys: an own direct edge cannot recover through an inherited result switch", async () => {
  await withGraphKeyRunner(async (runner) => {
    let successorCalled = false;
    const edge = { from: "work", to: "after" };
    Object.setPrototypeOf(edge, {
      switch: { on: "$result.outcome", cases: { failed: "after" } },
    });
    const flow = defineFlow({
      name: "own-direct-failure",
      startAt: "work",
      nodes: {
        work: compute({
          run: () => {
            throw new Error("unhandled work failure");
          },
        }),
        after: compute({
          run: () => {
            successorCalled = true;
            return "unexpected";
          },
        }),
      },
      edges: [edge],
    });
    await assert.rejects(runner.run(flow, {}), /unhandled work failure/);
    assert.equal(successorCalled, false);
  });
});

type LoggedFlowRequest = {
  pid: number;
  method?: string;
  params?: { configId?: string; value?: string; sessionId?: string };
};

async function readFlowRequests(log: string): Promise<LoggedFlowRequest[]> {
  return (await fs.readFile(log, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedFlowRequest);
}

for (const isolated of [false, true]) {
  for (const selection of ["none", "run", "node"] as const) {
    test(`flow settings: legacy model metadata stays inert (${isolated ? "isolated" : "persistent"}, ${selection})`, async () => {
      await withTempHome(async (home) => {
        const log = path.join(home, "requests.ndjson");
        const runner = new FlowRunner({
          resolveAgent: () => ({
            agentName: "mock",
            agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
            cwd: home,
          }),
          permissionMode: "deny-all",
          outputRoot: path.join(home, "runs"),
          sessionOptions: {
            ...(selection === "none" ? {} : { model: "smart-model" }),
            env: { ACPX_TEST_REQUEST_LOG: log },
          },
        });
        const metadata = [42, "legacy-routing-note", { label: "legacy" }];
        const nodes = Object.fromEntries(
          metadata.map((model, index) => {
            const definition = {
              model,
              ...(selection === "node" && (isolated || index === 0)
                ? { modelId: "fast-model" }
                : {}),
              session: { isolated },
              prompt: () => `echo step-${index}`,
            };
            const node = acp(definition);
            assert.deepEqual((node as typeof node & { model: unknown }).model, model);
            return [`step-${index}`, node];
          }),
        );
        const result = await runner.run(
          defineFlow({
            name: "legacy-model-metadata",
            startAt: "step-0",
            nodes,
            edges: [
              { from: "step-0", to: "step-1" },
              { from: "step-1", to: "step-2" },
            ],
          }),
          {},
        );
        assert.equal(result.state.status, "completed");
        const requests = await readFlowRequests(log);
        assert.equal(requests.filter((entry) => entry.method === "session/prompt").length, 3);
        const modelSelections = requests.filter(
          (entry) =>
            entry.method === "session/set_config_option" && entry.params?.configId === "model",
        );
        if (selection === "none") {
          assert.deepEqual(modelSelections, []);
          assert.ok(
            result.state.steps.every((step) => step.session?.requestedSettings === undefined),
          );
        } else {
          const expectedModel = selection === "node" ? "fast-model" : "smart-model";
          assert.ok(modelSelections.length >= 3);
          assert.ok(modelSelections.every((entry) => entry.params?.value === expectedModel));
          assert.ok(
            result.state.steps.every(
              (step) => step.session?.requestedSettings?.model === expectedModel,
            ),
          );
        }
        const snapshot = JSON.parse(
          await fs.readFile(path.join(result.runDir, "flow.json"), "utf8"),
        ) as { nodes: Record<string, { modelId?: string }> };
        for (const [id, node] of Object.entries(snapshot.nodes)) {
          assert.equal(Object.hasOwn(node, "model"), false);
          assert.equal(node.modelId, nodes[id].modelId);
        }
        if (!isolated) {
          assert.equal(
            new Set(result.state.steps.map((step) => step.session?.acpSessionId)).size,
            1,
          );
        }
      });
    });
  }
}

for (const isolated of [false, true]) {
  test(`flow settings: ${isolated ? "isolated" : "persistent"} first-turn ordering and bundle evidence`, async () => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session --load-session-fails-on-empty`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        sessionOptions: {
          model: "smart-model",
          systemPrompt: { append: "keep this" },
          env: { ACPX_TEST_REQUEST_LOG: log },
        },
        configOptions: [{ configId: "reasoning_effort", value: "low" }],
      });
      const selections = [
        { configId: "reasoning_effort", value: "high" },
        { configId: "reasoning_effort", value: "xhigh" },
      ];
      const flow = defineFlow({
        name: "settings",
        startAt: "ask",
        nodes: {
          ask: acp({
            modelId: "fast-model",
            configOptions: selections,
            session: { isolated },
            prompt: () => "echo PONG",
          }),
        },
        edges: [],
      });
      const result = await runner.run(flow, {});
      const requests = await readFlowRequests(log);
      const controls = requests.filter((entry) =>
        ["session/set_config_option", "session/prompt"].includes(entry.method ?? ""),
      );
      assert.deepEqual(
        controls.map((entry) =>
          entry.method === "session/prompt"
            ? "prompt"
            : `${entry.params?.configId}=${entry.params?.value}`,
        ),
        [
          "model=fast-model",
          "reasoning_effort=low",
          "reasoning_effort=high",
          "reasoning_effort=xhigh",
          "prompt",
        ],
      );
      assert.equal(
        new Set(controls.map((entry) => entry.pid)).size,
        1,
        "first prompt must use creating client",
      );
      assert.equal(
        requests.some((entry) => entry.method === "session/load"),
        false,
      );
      const binding = result.state.steps[0].session;
      assert.ok(binding);
      assert.deepEqual(binding.requestedSettings, {
        model: "fast-model",
        configOptions: [{ configId: "reasoning_effort", value: "low" }, ...selections],
      });
      assert.deepEqual(binding.acceptedSettings?.model, {
        requested: "fast-model",
        applied: true,
        accepted: "fast-model",
      });
      assert.equal(binding.acceptedSettings?.configOptions.at(-1)?.acceptedValue, "xhigh");
      assert.equal(binding.acceptedSettings?.configOptions.at(-1)?.reported, true);
      const saved = JSON.parse(
        await fs.readFile(
          path.join(result.runDir, "sessions", binding.bundleId, "binding.json"),
          "utf8",
        ),
      ) as typeof binding;
      assert.deepEqual(saved.acceptedSettings, binding.acceptedSettings);
      const snapshot = JSON.parse(
        await fs.readFile(path.join(result.runDir, "flow.json"), "utf8"),
      ) as { nodes: { ask: { modelId: string; configOptions: typeof selections } } };
      assert.equal(snapshot.nodes.ask.modelId, "fast-model");
      assert.deepEqual(snapshot.nodes.ask.configOptions, selections);
    });
  });

  test(`flow settings: ${isolated ? "isolated" : "persistent"} rejection sends no prompt`, async () => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --set-session-config-invalid-params`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
      });
      await assert.rejects(
        runner.run(
          defineFlow({
            name: "reject-settings",
            startAt: "ask",
            nodes: {
              ask: acp({
                configOptions: [{ configId: "reasoning_effort", value: "high" }],
                session: { isolated },
                prompt: () => "echo never",
              }),
            },
            edges: [],
          }),
          {},
        ),
        /Invalid params/,
      );
      assert.equal(
        (await readFlowRequests(log)).some((entry) => entry.method === "session/prompt"),
        false,
      );
    });
  });

  test(`flow settings: ${isolated ? "isolated" : "persistent"} missing catalog and opaque option ids`, async () => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      const startupAgent = await writeFlowStartupModelAgent(home);
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${JSON.stringify(startupAgent)} --omit-set-config-options`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        suppressSdkConsoleErrors: true,
        sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
      });
      const configId = " Adapter.Option/Id ";
      const result = await runner.run(
        defineFlow({
          name: "opaque-settings",
          startAt: "ask",
          nodes: {
            ask: acp({
              modelId: "unadvertised",
              configOptions: [{ configId, value: " raw=value " }],
              session: { isolated },
              prompt: () => "echo PONG",
            }),
          },
          edges: [],
        }),
        {},
      );
      assert.deepEqual(result.state.steps[0].session?.acceptedSettings, {
        model: { requested: "unadvertised", applied: false },
        configOptions: [
          { configId, value: " raw=value ", acceptedValue: " raw=value ", reported: false },
        ],
      });
      assert.ok(
        (await readFlowRequests(log)).some(
          (entry) => entry.params?.configId === configId && entry.params.value === " raw=value ",
        ),
      );
    });
  });
}

test("flow settings: shared handles inherit, compare final repeated selections, and reconnect before prompting", async () => {
  await withTempHome(async (home) => {
    const log = path.join(home, "requests.ndjson");
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
        cwd: home,
      }),
      permissionMode: "deny-all",
      outputRoot: path.join(home, "runs"),
      sessionOptions: { model: "smart-model", env: { ACPX_TEST_REQUEST_LOG: log } },
      configOptions: [{ configId: "reasoning_effort", value: "low" }],
    });
    const settings = {
      modelId: "fast-model",
      configOptions: [
        { configId: "reasoning_effort", value: "high" },
        { configId: "reasoning_effort", value: "xhigh" },
      ],
    };
    const result = await runner.run(
      defineFlow({
        name: "reuse-settings",
        startAt: "first",
        nodes: {
          first: acp({ ...settings, prompt: () => "echo one" }),
          second: acp({ prompt: () => "echo two" }),
          third: acp({
            modelId: "fast-model",
            configOptions: [{ configId: "reasoning_effort", value: "xhigh" }],
            prompt: () => "echo three",
          }),
          fourth: acp({
            modelId: "smart-model",
            configOptions: [{ configId: "reasoning_effort", value: "low" }],
            session: { handle: "other" },
            prompt: () => "echo four",
          }),
        },
        edges: [
          { from: "first", to: "second" },
          { from: "second", to: "third" },
          { from: "third", to: "fourth" },
        ],
      }),
      {},
    );
    assert.equal(result.state.status, "completed");
    assert.equal(Object.keys(result.state.sessionBindings).length, 2);
    assert.equal(
      result.state.steps[0].session?.acpSessionId,
      result.state.steps[2].session?.acpSessionId,
    );
    assert.deepEqual(
      result.state.steps[1].session?.requestedSettings,
      result.state.steps[0].session?.requestedSettings,
    );
    const requests = await readFlowRequests(log);
    const loads = requests.flatMap((entry, index) =>
      entry.method === "session/load" ? [index] : [],
    );
    assert.equal(loads.length, 2);
    for (const load of loads) {
      const prompt = requests.findIndex(
        (entry, index) => index > load && entry.method === "session/prompt",
      );
      const controls = requests
        .slice(load + 1, prompt)
        .filter((entry) => entry.method === "session/set_config_option");
      assert.equal(controls[0].params?.configId, "model");
      assert.equal(controls.at(-1)?.params?.value, "xhigh");
      assert.equal(requests[load].params?.sessionId, requests[prompt].params?.sessionId);
    }
  });
});

for (const conflict of [
  { modelId: "smart-model" },
  { configOptions: [{ configId: "reasoning_effort", value: "low" }] },
]) {
  test(`flow settings: conflicting shared handle fails before another prompt (${JSON.stringify(conflict)})`, async () => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
      });
      await assert.rejects(
        runner.run(
          defineFlow({
            name: "conflict-settings",
            startAt: "first",
            nodes: {
              first: acp({
                modelId: "fast-model",
                configOptions: [{ configId: "reasoning_effort", value: "high" }],
                prompt: () => "echo one",
              }),
              second: acp({ ...conflict, prompt: () => "echo never" }),
            },
            edges: [{ from: "first", to: "second" }],
          }),
          {},
        ),
        /Conflicting/,
      );
      assert.equal(
        (await readFlowRequests(log)).filter((entry) => entry.method === "session/prompt").length,
        1,
      );
    });
  });
}

test("flow settings schema rejects empty or malformed selections", () => {
  for (const settings of [
    { modelId: " " },
    { modelId: 42 },
    { configOptions: [{ configId: "", value: "high" }] },
    { configOptions: [{ configId: "effort", value: " " }] },
    { configOptions: {} },
  ]) {
    assert.throws(
      () => acp({ ...settings, prompt: () => "x" } as Parameters<typeof acp>[0]),
      /Invalid acp node definition/,
    );
  }
});

async function writeFlowStartupModelAgent(home: string): Promise<string> {
  const bin = path.join(
    home,
    process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp",
  );
  const content =
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${MOCK_AGENT_PATH}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"\n`;
  await fs.writeFile(bin, content, { mode: 0o755 });
  return bin;
}

for (const isolated of [false, true]) {
  test(`flow settings: ${isolated ? "isolated" : "persistent"} timed-out selection sends no prompt`, async (t) => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      const original = AcpClient.prototype.setSessionConfigOption;
      t.mock.method(
        AcpClient.prototype,
        "setSessionConfigOption",
        async function (this: AcpClient, ...args: Parameters<AcpClient["setSessionConfigOption"]>) {
          await original.apply(this, args);
          return await new Promise<Awaited<ReturnType<AcpClient["setSessionConfigOption"]>>>(
            (_resolve, reject) => {
              const signal = args[4]?.signal;
              assert.ok(signal);
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            },
          );
        },
      );
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
      });
      await assert.rejects(
        runner.run(
          defineFlow({
            name: "timeout-settings",
            startAt: "ask",
            nodes: {
              ask: acp({
                timeoutMs: 2000,
                configOptions: [{ configId: "reasoning_effort", value: "high" }],
                session: { isolated },
                prompt: () => "echo never",
              }),
            },
            edges: [],
          }),
          {},
        ),
        TimeoutError,
      );
      const requests = await readFlowRequests(log);
      assert.ok(requests.some((entry) => entry.method === "session/set_config_option"));
      assert.equal(
        requests.some((entry) => entry.method === "session/prompt"),
        false,
      );
    });
  });
}

for (const drift of ["none", "model", "option"] as const) {
  test(
    "flow settings: first-prompt reconnect preserves pinned settings (" + drift + ")",
    async (t) => {
      await withTempHome(async (home) => {
        const log = path.join(home, "requests.ndjson");
        let reconnecting = false;
        const originalLoad = AcpClient.prototype.loadSessionWithOptions;
        t.mock.method(
          AcpClient.prototype,
          "loadSessionWithOptions",
          async function (
            this: AcpClient,
            ...args: Parameters<AcpClient["loadSessionWithOptions"]>
          ) {
            reconnecting = true;
            return await originalLoad.apply(this, args);
          },
        );
        const originalSet = AcpClient.prototype.setSessionConfigOption;
        t.mock.method(
          AcpClient.prototype,
          "setSessionConfigOption",
          async function (
            this: AcpClient,
            ...args: Parameters<AcpClient["setSessionConfigOption"]>
          ) {
            const response = await originalSet.apply(this, args);
            if (!reconnecting) {
              if (args[1] === "reasoning_effort") {
                // Lose the configured initial connection before its first prompt.
                await this.close();
              }
              return response;
            }
            return {
              ...response,
              configOptions: response.configOptions?.map((option) =>
                drift !== "none" && option.id === (drift === "model" ? "model" : "reasoning_effort")
                  ? Object.assign({}, option, {
                      currentValue: drift === "model" ? "smart-model" : "low",
                    })
                  : option,
              ),
            };
          },
        );
        const runner = new FlowRunner({
          resolveAgent: () => ({
            agentName: "mock",
            agentCommand:
              MOCK_AGENT_COMMAND + " --advertise-config-options --supports-load-session",
            cwd: home,
          }),
          permissionMode: "deny-all",
          outputRoot: path.join(home, "runs"),
          sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
        });
        const run = runner.run(
          defineFlow({
            name: "first-prompt-reconnect",
            startAt: "ask",
            nodes: {
              ask: acp({
                modelId: "fast-model",
                configOptions: [{ configId: "reasoning_effort", value: "high" }],
                prompt: () => "echo first",
              }),
            },
            edges: [],
          }),
          {},
        );
        if (drift === "none") {
          assert.equal((await run).state.status, "completed");
        } else {
          await assert.rejects(run, /Cannot replay pinned/);
        }
        const requests = await readFlowRequests(log);
        assert.equal(requests.filter((entry) => entry.method === "session/new").length, 1);
        assert.equal(requests.filter((entry) => entry.method === "session/load").length, 1);
        assert.equal(
          requests.filter((entry) => entry.method === "session/prompt").length,
          drift === "none" ? 1 : 0,
        );
      });
    },
  );
}

test("flow settings: reconnect cannot silently drop the pinned model", async (t) => {
  await withTempHome(async (home) => {
    const log = path.join(home, "requests.ndjson");
    const original = AcpClient.prototype.loadSessionWithOptions;
    t.mock.method(
      AcpClient.prototype,
      "loadSessionWithOptions",
      async function (this: AcpClient, ...args: Parameters<AcpClient["loadSessionWithOptions"]>) {
        const loaded = await original.apply(this, args);
        return {
          ...loaded,
          models: undefined,
          configOptions: loaded.configOptions?.filter((option) => option.category !== "model"),
        };
      },
    );
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
        cwd: home,
      }),
      permissionMode: "deny-all",
      outputRoot: path.join(home, "runs"),
      sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
    });
    await assert.rejects(
      runner.run(
        defineFlow({
          name: "replay-fails",
          startAt: "first",
          nodes: {
            first: acp({
              modelId: "fast-model",
              configOptions: [{ configId: "reasoning_effort", value: "high" }],
              prompt: () => "echo one",
            }),
            second: acp({ prompt: () => "echo never" }),
          },
          edges: [{ from: "first", to: "second" }],
        }),
        {},
      ),
      /did not advertise|Cannot replay/,
    );
    const requests = await readFlowRequests(log);
    assert.equal(requests.filter((entry) => entry.method === "session/prompt").length, 1);
    assert.equal(requests.filter((entry) => entry.method === "session/new").length, 1);
    assert.equal(requests.filter((entry) => entry.method === "session/load").length, 1);
  });
});

for (const drift of ["option", "model"] as const) {
  test(`flow settings: reconnect rejects a different accepted ${drift} before prompting`, async (t) => {
    await withTempHome(async (home) => {
      const log = path.join(home, "requests.ndjson");
      let reconnecting = false;
      const originalLoad = AcpClient.prototype.loadSessionWithOptions;
      t.mock.method(
        AcpClient.prototype,
        "loadSessionWithOptions",
        async function (this: AcpClient, ...args: Parameters<AcpClient["loadSessionWithOptions"]>) {
          const loaded = await originalLoad.apply(this, args);
          reconnecting = true;
          return loaded;
        },
      );
      const originalSet = AcpClient.prototype.setSessionConfigOption;
      t.mock.method(
        AcpClient.prototype,
        "setSessionConfigOption",
        async function (this: AcpClient, ...args: Parameters<AcpClient["setSessionConfigOption"]>) {
          const response = await originalSet.apply(this, args);
          if (!reconnecting) {
            return response;
          }
          return {
            ...response,
            configOptions: response.configOptions?.map((option) =>
              option.id === (drift === "model" ? "model" : "reasoning_effort")
                ? Object.assign({}, option, {
                    currentValue: drift === "model" ? "smart-model" : "low",
                  })
                : option,
            ),
          };
        },
      );
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
        sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
      });
      await assert.rejects(
        runner.run(
          defineFlow({
            name: "replay-acceptance-drift",
            startAt: "first",
            nodes: {
              first: acp({
                modelId: "fast-model",
                configOptions: [{ configId: "reasoning_effort", value: "high" }],
                prompt: () => "echo one",
              }),
              second: acp({ prompt: () => "echo never" }),
            },
            edges: [{ from: "first", to: "second" }],
          }),
          {},
        ),
        drift === "model"
          ? /Cannot replay pinned model for persistent session handle "main"/
          : /Cannot replay pinned config option "reasoning_effort" for persistent session handle "main"/,
      );
      const requests = await readFlowRequests(log);
      assert.equal(requests.filter((entry) => entry.method === "session/prompt").length, 1);
      assert.equal(requests.filter((entry) => entry.method === "session/new").length, 1);
      assert.equal(requests.filter((entry) => entry.method === "session/load").length, 1);
    });
  });
}

test("flow settings: unconfigured persistent and isolated bundles omit settings evidence", async () => {
  await withTempHome(async (home) => {
    const log = path.join(home, "requests.ndjson");
    const runner = new FlowRunner({
      resolveAgent: () => ({
        agentName: "mock",
        agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options --supports-load-session`,
        cwd: home,
      }),
      permissionMode: "deny-all",
      outputRoot: path.join(home, "runs"),
      sessionOptions: { env: { ACPX_TEST_REQUEST_LOG: log } },
    });
    const result = await runner.run(
      defineFlow({
        name: "no-settings",
        startAt: "first",
        nodes: {
          first: acp({ prompt: () => "echo one" }),
          second: acp({ prompt: () => "echo two" }),
          isolated: acp({ session: { isolated: true }, prompt: () => "echo three" }),
        },
        edges: [
          { from: "first", to: "second" },
          { from: "second", to: "isolated" },
        ],
      }),
      {},
    );
    for (const step of result.state.steps) {
      const binding = step.session;
      assert.ok(binding);
      assert.equal(Object.hasOwn(binding, "requestedSettings"), false);
      assert.equal(Object.hasOwn(binding, "acceptedSettings"), false);
      const saved = JSON.parse(
        await fs.readFile(
          path.join(result.runDir, "sessions", binding.bundleId, "binding.json"),
          "utf8",
        ),
      ) as typeof binding;
      assert.equal(Object.hasOwn(saved, "requestedSettings"), false);
      assert.equal(Object.hasOwn(saved, "acceptedSettings"), false);
    }
    const savedSteps = JSON.parse(
      await fs.readFile(path.join(result.runDir, "projections", "steps.json"), "utf8"),
    ) as typeof result.state.steps;
    for (const step of savedSteps) {
      assert.ok(step.session);
      assert.equal(Object.hasOwn(step.session, "requestedSettings"), false);
      assert.equal(Object.hasOwn(step.session, "acceptedSettings"), false);
    }
    const requests = await readFlowRequests(log);
    assert.equal(requests.filter((entry) => entry.method === "session/prompt").length, 3);
    assert.equal(
      requests.some((entry) => entry.method === "session/set_config_option"),
      false,
    );
    assert.equal(requests.filter((entry) => entry.method === "session/load").length, 1);
  });
});

for (const omitted of ["catalog", "option", "non-list catalog"] as const) {
  test(`flow settings: accepted option is unreported when reply omits ${omitted}`, async (t) => {
    await withTempHome(async (home) => {
      const original = AcpClient.prototype.setSessionConfigOption;
      t.mock.method(
        AcpClient.prototype,
        "setSessionConfigOption",
        async function (this: AcpClient, ...args: Parameters<AcpClient["setSessionConfigOption"]>) {
          const response = await original.apply(this, args);
          return {
            ...response,
            configOptions:
              omitted === "catalog"
                ? undefined
                : omitted === "non-list catalog"
                  ? ({} as unknown as typeof response.configOptions)
                  : response.configOptions?.filter((option) => option.id !== "reasoning_effort"),
          };
        },
      );
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: `${MOCK_AGENT_COMMAND} --advertise-config-options`,
          cwd: home,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
      });
      const result = await runner.run(
        defineFlow({
          name: "unreported-option",
          startAt: "ask",
          nodes: {
            ask: acp({
              configOptions: [{ configId: "reasoning_effort", value: "high" }],
              prompt: () => "echo one",
            }),
          },
          edges: [],
        }),
        {},
      );
      assert.deepEqual(result.state.steps[0].session?.acceptedSettings?.configOptions, [
        {
          configId: "reasoning_effort",
          value: "high",
          acceptedValue: "high",
          reported: false,
        },
      ]);
    });
  });
}

test("fenced JSON keeps the value of the first triple backticks", () => {
  const text = "It is ```42```.\n```json\n{}\n```";
  assert.equal(parseJsonObject(text, { mode: "fenced" }), 42);
  assert.equal(extractJsonObject(text), 42);
});

test("compat recovery does not prefer a later JSON block", () => {
  const example = '```json\n{"route":"docs"}\n```';
  for (const label of ["ts", "text", "console"]) {
    const text = `\`\`\`${label}\n{"route":"bug"}\n\`\`\`\n${example}`;
    assert.deepEqual(extractJsonObject(text), { route: "bug" });
    assert.deepEqual(parseJsonObject(text, { mode: "fenced" }), { route: "docs" });
  }
});

test("fenced JSON does not guess when a later block may be an example", () => {
  const code = "```ts\nlog(1)\n```\n";
  for (const text of [
    `${code}- \`\`\`json\n  {"route":"docs"}\n  \`\`\``,
    `${code}> \`\`\`json\n> {"route":"docs"}\n> \`\`\``,
    `${code}<!--\n\`\`\`json\n{"route":"docs"}\n\`\`\`\n-->`,
    `${code}\`\`\`json\n{"route":"docs"}`,
  ]) {
    assert.throws(() => parseJsonObject(text, { mode: "fenced" }), /Could not parse JSON/, text);
  }
});

test("fenced JSON keeps HTML comment text in a later block", () => {
  const text = '```ts\nf()\n```\n```json\n{"html":"<!-- note"}\n```';
  assert.deepEqual(parseJsonObject(text, { mode: "fenced" }), { html: "<!-- note" });
});

test("fenced JSON skips earlier blocks that are not JSON", () => {
  const answer = ["```json", '{"route":"bug"}', "```"];
  const replies: Record<string, string[]> = {
    "code with an empty object": ["```ts", "const options = {};", "```", ...answer],
    "shell code with an open quote": ["```sh", "echo \"it's done", "```", ...answer],
    "inline code after a code block": ["```ts", "log(1)", "```", "It prints ```42```.", ...answer],
    "inline code at the start of a line": [
      "```ts",
      "log(1)",
      "```",
      "```42``` is right.",
      ...answer,
    ],
    "an indented example at the start": [
      "    ``` json",
      "    42",
      "    ```",
      "```",
      '{"route":"bug"}',
      "```",
    ],
    "an example in a tilde fence": [
      "```ts",
      "log(1)",
      "```",
      "~~~md",
      "```json",
      "42",
      "```",
      "~~~",
      ...answer,
    ],
    "an indented example": [
      "```ts",
      "log(1)",
      "```",
      "",
      "    ```json",
      "    42",
      "    ```",
      "",
      ...answer,
    ],
    "an indented fence in an example": [
      "````md",
      "    ````",
      "```json",
      "42",
      "```",
      "````",
      ...answer,
    ],
    "a Jsonnet example": ["```ts", "f()", "```", "```jsonnet", '{"a":1}', "```", ...answer],
    "a fence behind a tab in an example": [
      "````md",
      "\t````",
      "```json",
      "42",
      "```",
      "````",
      ...answer,
    ],
    "indented code in a list": [
      "```ts",
      "f()",
      "```",
      "-     ```json",
      '      {"a":1}',
      "      ```",
      "",
      ...answer,
    ],
    "a fence behind a no-break space in an example": [
      "````md",
      "\u00a0   ````",
      "```json",
      "42",
      "```",
      "````",
      ...answer,
    ],
    "an example in a list": ["- ```ts", "  const options = {};", "  ```", "", ...answer],
    "an example in a numbered list": ["  10. ```ts", "      f()", "      ```", "", ...answer],
    "an example in an indented block": [" ````md", "```json", '{"a":1}', "```", " ````", ...answer],
    "an example in a tilde block with a backtick": [
      "```ts",
      "f()",
      "```",
      "~~~md `x`",
      "```json",
      '{"a":1}',
      "```",
      "~~~",
      ...answer,
    ],
    "an indented closing fence": ["```ts", "f()", "  ```", ...answer],
    "an example in an HTML comment": [
      "```ts",
      "f()",
      "```",
      "<!--",
      "```json",
      '{"a":1}',
      "```",
      "-->",
      ...answer,
    ],
    "comment text in code": ["```html", "<!-- note", "```", "", ...answer],
    "a fence inside code": ["```ts", "const marker = '```';", "```", ...answer],
    "a value in a block of another language": [
      "```sh",
      "ls",
      "```",
      "```text",
      "42",
      "```",
      ...answer,
    ],
    "a broken JSON block": ["```json", '{"broken":}', "```", ...answer],
    "a longer fence around an example": ["````md", "```json", '{"a":1}', "```", "````", ...answer],
    "another JSON block after it": ["```ts", "log(1)", "```", ...answer, "```", "{}", "```"],
  };
  for (const [name, lines] of Object.entries(replies)) {
    for (const newline of ["\n", "\r\n"]) {
      const text = lines.join(newline);
      assert.deepEqual(parseJsonObject(text, { mode: "fenced" }), { route: "bug" }, name);
      assert.throws(() => parseStrictJsonObject(text), /Could not parse JSON/);
    }
  }
});
