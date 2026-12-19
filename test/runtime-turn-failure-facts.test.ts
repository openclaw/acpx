import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { normalizeAgentCommandInput } from "../src/acp/client-process.js";
import {
  createAcpRuntime,
  createAgentRegistry,
  createFileSessionStore,
  createSharedAcpRuntime,
  type AcpRuntime,
  type AcpRuntimeEvent,
  type AcpRuntimeHandle,
  type AcpRuntimeTurnResult,
} from "../src/runtime.js";
import { findSession } from "../src/session/persistence.js";
import { withTempHome } from "./runtime-test-helpers.js";

const run = promisify(execFile);
const CLI = fileURLToPath(import.meta.resolve("acpx/dist/cli.js"));
const AGENT = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

const REASON = "You've hit your usage limit. Try again later.";
const SECRET = "synthetic-secret-0f1e2d3c";

type FailureCase = {
  name: string;
  error: { streamText?: string; code: number; message: string; data?: unknown };
  expectedAcp: unknown;
};

const CASES: FailureCase[] = [
  {
    name: "keeps a structured reason beside the protocol message",
    error: {
      code: -32603,
      message: "Internal error",
      data: {
        message: REASON,
        details: "",
        codexErrorInfo: "usageLimitExceeded",
        apiKey: SECRET,
        nested: { authorization: `Bearer ${SECRET}`, message: SECRET, details: SECRET },
      },
    },
    expectedAcp: {
      code: -32603,
      message: "Internal error",
      data: { message: REASON, details: "" },
    },
  },
  {
    name: "does not attach streamed text to a generic protocol error",
    error: { streamText: REASON, code: -32603, message: "Internal error" },
    expectedAcp: { code: -32603, message: "Internal error" },
  },
  {
    name: "keeps details without a message",
    error: { code: -32603, message: "Internal error", data: { details: "upstream 503" } },
    expectedAcp: { code: -32603, message: "Internal error", data: { details: "upstream 503" } },
  },
  {
    name: "drops malformed and blank selected fields",
    error: {
      code: -32603,
      message: "Internal error",
      data: { message: { text: SECRET }, details: 42, token: SECRET },
    },
    expectedAcp: { code: -32603, message: "Internal error" },
  },
  {
    name: "drops a whitespace message",
    error: { code: -32603, message: "Internal error", data: { message: "  \n" } },
    expectedAcp: { code: -32603, message: "Internal error" },
  },
  {
    name: "drops non-object data",
    error: { code: -32603, message: "Internal error", data: SECRET },
    expectedAcp: { code: -32603, message: "Internal error" },
  },
  {
    name: "drops array data",
    error: { code: -32603, message: "Internal error", data: [{ message: SECRET }] },
    expectedAcp: { code: -32603, message: "Internal error" },
  },
];

type Backend = {
  name: string;
  expected: { code: string; detailCode?: string; retryable?: boolean; origin: string };
  withSession: (
    check: (runtime: AcpRuntime, handle: AcpRuntimeHandle) => Promise<void>,
  ) => Promise<void>;
};

const BACKENDS: Backend[] = [
  {
    name: "in-process runtime",
    expected: { code: "RUNTIME", origin: "runtime" },
    withSession: async (check) =>
      await withTempHome("acpx-turn-failure-facts-", async (home) => {
        const runtime = createAcpRuntime({
          cwd: home,
          sessionStore: createFileSessionStore({ stateDir: path.join(home, "state") }),
          agentRegistry: createAgentRegistry({
            overrides: { mock: [process.execPath, AGENT, "--supports-load-session"] },
          }),
          permissionMode: "deny-all",
        });
        try {
          const handle = await runtime.ensureSession({
            sessionKey: "facts",
            agent: "mock",
            mode: "persistent",
          });
          await check(runtime, handle);
        } finally {
          await runtime.shutdown();
        }
      }),
  },
  {
    name: "shared runtime",
    expected: {
      code: "RUNTIME",
      detailCode: "QUEUE_RUNTIME_PROMPT_FAILED",
      retryable: undefined,
      origin: "runtime",
    },
    withSession: async (check) =>
      await withTempHome("acpx-shared-turn-failure-facts-", async (home) => {
        const argv = [process.execPath, AGENT, "--supports-load-session"];
        const command = normalizeAgentCommandInput(argv).agentCommand;
        const runtime = createSharedAcpRuntime({
          cwd: home,
          agentRegistry: createAgentRegistry({ overrides: { mock: argv } }),
          permissionMode: "deny-all",
          ttlMs: 60_000,
        });
        await fs.mkdir(path.join(home, ".acpx"), { recursive: true });
        await fs.writeFile(
          path.join(home, ".acpx", "config.json"),
          JSON.stringify({ defaultAgent: "mock", agents: { mock: { argv } } }),
        );
        try {
          const handle = await runtime.ensureSession({
            sessionKey: "facts",
            agent: "mock",
            mode: "persistent",
          });
          await check(runtime, handle);
        } finally {
          if (await findSession({ agentCommand: command, cwd: home, name: "facts" })) {
            await run(process.execPath, [CLI, "--cwd", home, "sessions", "close", "facts"], {
              env: process.env,
              timeout: 15_000,
            });
          }
          await runtime.shutdown();
        }
      }),
  },
];

async function failTurn(
  runtime: AcpRuntime,
  handle: AcpRuntimeHandle,
  requestId: string,
  error: FailureCase["error"],
): Promise<{ events: AcpRuntimeEvent[]; result: AcpRuntimeTurnResult }> {
  const turn = runtime.startTurn({
    handle,
    text: `prompt-error ${JSON.stringify(error)}`,
    mode: "prompt",
    requestId,
  });
  const events: AcpRuntimeEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
  }
  return { events, result: await turn.result };
}

for (const backend of BACKENDS) {
  test(
    `${backend.name} reports selected ACP facts for a failed turn`,
    { timeout: 60_000 },
    async (t) => {
      await backend.withSession(async (runtime, handle) => {
        for (const [index, failure] of CASES.entries()) {
          await t.test(failure.name, async () => {
            const { events, result } = await failTurn(
              runtime,
              handle,
              `facts-${index}`,
              failure.error,
            );
            assert.deepEqual(result, {
              status: "failed",
              error: {
                message: failure.error.message,
                ...backend.expected,
                acp: failure.expectedAcp,
              },
            });
            const serialized = JSON.stringify(result);
            assert.equal(serialized.includes(SECRET), false, serialized);
            assert.equal(serialized.includes("codexErrorInfo"), false, serialized);
            if (failure.error.streamText !== undefined) {
              assert.equal(serialized.includes(failure.error.streamText), false, serialized);
              assert.ok(
                events.some(
                  (event) => event.type === "text_delta" && event.text === failure.error.streamText,
                ),
                "the reason text must reach the turn as streamed output",
              );
            }
          });
        }
      });
    },
  );
}
