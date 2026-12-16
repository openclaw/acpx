import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { resolveClientCapabilities } from "../src/acp/client-protocol.js";
import { AcpClient } from "../src/acp/client.js";
import { withTempDir } from "./runtime-test-helpers.js";

const agent = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

for (const enabled of [false, true]) {
  test(`capabilities stay ${enabled} until the connection is replaced`, async () => {
    await withTempDir("acpx-capabilities-", async (cwd) => {
      const file = path.join(cwd, "input.txt");
      await fs.writeFile(file, "capability input");
      const messages: AnyMessage[] = [];
      let output = "";
      const client = new AcpClient({
        agentCommand: process.execPath,
        agentArgv: [process.execPath, agent],
        cwd,
        permissionMode: "approve-all",
        fs: enabled,
        terminal: enabled,
        onAcpMessage: (_direction, message) => {
          messages.push(message);
        },
        onSessionUpdate: ({ update }) => {
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            output += update.content.text;
          }
        },
      });
      try {
        await client.start();
        client.updateRuntimeOptions({ fs: !enabled, terminal: !enabled });
        for (const allowed of [enabled, !enabled]) {
          const session = await client.createSession();
          for (const [prompt, expectedOutput] of [
            [`read ${file}`, "capability input"],
            [
              `terminal ${JSON.stringify(process.execPath)} -e "process.stdout.write('capability output')"`,
              "capability output",
            ],
          ]) {
            messages.length = 0;
            output = "";
            assert.equal((await client.prompt(session.sessionId, prompt)).stopReason, "end_turn");
            assert.equal(output.includes(expectedOutput), allowed, output);
            assert.equal(
              messages.some((message) => "error" in message && message.error.code === -32601),
              !allowed,
              JSON.stringify(messages),
            );
          }
          await client.close();
          if (allowed === enabled) {
            await client.start();
          }
        }
      } finally {
        await client.close();
      }
    });
  });
}

test("client capabilities advertise the session compaction contract", () => {
  for (const devinAcp of [false, true]) {
    const capabilities = resolveClientCapabilities({
      devinAcp,
      fs: true,
      terminal: true,
      elicitationModes: [],
    });
    assert.deepEqual(capabilities.session, { compaction: {} });
  }
});

test("initialize handshake carries the session compaction advertisement", async () => {
  await withTempDir("acpx-capabilities-", async (cwd) => {
    let output = "";
    const client = new AcpClient({
      agentCommand: process.execPath,
      agentArgv: [process.execPath, agent],
      cwd,
      permissionMode: "approve-all",
      onSessionUpdate: ({ update }) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          output += update.content.text;
        }
      },
    });
    try {
      await client.start();
      const session = await client.createSession();
      output = "";
      assert.equal(
        (await client.prompt(session.sessionId, "client-capabilities")).stopReason,
        "end_turn",
      );
      const advertised = JSON.parse(output) as { session?: { compaction?: unknown } };
      assert.deepEqual(advertised.session, { compaction: {} });
    } finally {
      await client.close();
    }
  });
});
