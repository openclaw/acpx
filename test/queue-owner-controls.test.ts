import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeAgentCommandInput } from "../src/acp/client-process.js";
import { withTimeout } from "../src/async-control.js";
import { sendSession } from "../src/session/execution/queue-owner-runtime.js";
import {
  closeSession,
  setSessionConfigOption,
  setSessionMode,
  setSessionModeOnOwner,
  setSessionConfigOptionOnOwner,
  setSessionModel,
} from "../src/session/execution/session-control.js";
import { resolveSessionRecord } from "../src/session/persistence.js";
import {
  isProcessAlive,
  readQueueOwnerRecord,
  terminateProcess,
} from "../src/session/queue/lease-store.js";
import type { AcpJsonRpcMessage, AcpMessageDirection, OutputFormatter } from "../src/types.js";
import { makeSessionRecord, withTempHome, writeSessionRecordFile } from "./runtime-test-helpers.js";

const AGENT = `
import fs from 'node:fs';
import readline from 'node:readline';
const [logPath, releasePath] = process.argv.slice(2);
let mode = 'auto', model = 'default-model', effort = 'medium';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const options = () => [
  {id:'model', name:'Model', category:'model', type:'select', currentValue:model, options:['default-model','smart-model','slow-model'].map(value=>({value,name:value}))},
  {id:'effort', name:'Effort', type:'select', currentValue:effort, options:['medium','high'].map(value=>({value,name:value}))},
];
readline.createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line), {id,method,params} = request;
  fs.appendFileSync(logPath,JSON.stringify({pid:process.pid,...request})+'\\n');
  const reply = result => send({id,result});
  if(method==='initialize') reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
  else if(method==='session/load') reply({configOptions:options(),modes:{currentModeId:mode,availableModes:[{id:'auto',name:'Auto'},{id:'plan',name:'Plan'}]}});
  else if(method==='session/new') send({id,error:{code:-32603,message:'Unexpected fresh session'}});
  else if(method==='session/set_mode'){if((params.modeId==='plan'&&fs.existsSync(releasePath+'.retired'))||(params.modeId==='auto'&&fs.existsSync(releasePath+'.reject'))){send({id,error:{code:-32602,message:'Retired or rejected mode'}});return;}mode=params.modeId;reply({});}
  else if(method==='session/set_config_option'){
    if(params.value==='slow-model') return;
    if(params.configId==='model')model=params.value;
    else if(params.configId==='effort')effort=params.value;
    reply({configOptions:options()});
  }else if(method==='session/prompt'){
    const finish=()=>{send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({pid:process.pid,mode,model,effort})}}}});reply({stopReason:'end_turn'});};
    if(params.prompt[0].text==='hold'){
      const tick=setInterval(()=>{if(fs.existsSync(releasePath)){clearInterval(tick);finish();}},10);
    }else finish();
  }else if(id!==undefined)reply({});
}).on('close',()=>process.exit(0));
`;

type BackendState = { pid: number; mode: string; model: string; effort: string };

test(
  "a timed-out prompt model request retires the adapter before the next turn",
  { timeout: 20_000 },
  async () => {
    await withTempHome("acpx-model-timeout-", async (home) => {
      const agent = path.join(home, "agent.mjs");
      await fs.writeFile(agent, AGENT);
      const record = makeSessionRecord({
        acpxRecordId: "model-timeout-record",
        acpSessionId: "saved-provider",
        cwd: home,
        ...normalizeAgentCommandInput([
          process.execPath,
          agent,
          path.join(home, "wire.jsonl"),
          path.join(home, "release"),
        ]),
      });
      await writeSessionRecordFile(home, record);
      const messages: AcpJsonRpcMessage[] = [];
      const options = {
        sessionId: record.acpxRecordId,
        prompt: [{ type: "text" as const, text: "state" }],
        permissionMode: "deny-all" as const,
        ttlMs: 60_000,
        timeoutMs: 5_000,
        queueOwnerArgs: [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "__queue-owner"],
        outputFormatter: capture(messages),
      };
      try {
        await sendSession(options);
        const first = backendState(messages);
        messages.length = 0;
        await assert.rejects(
          sendSession({ ...options, timeoutMs: 500, sessionOptions: { model: "slow-model" } }),
          /Timed out/,
        );
        assert.equal(
          isProcessAlive(first.pid),
          false,
          "unresolved model request must not retain its adapter",
        );
        messages.length = 0;
        await sendSession(options);
        const after = backendState(messages);
        assert.notEqual(after.pid, first.pid);
        assert.equal(after.model, "default-model");
      } finally {
        await closeSession(record.acpxRecordId);
      }
    });
  },
);

test(
  "idle owner replaces a retired legacy mode without relaxing prompt replay",
  { timeout: 30000 },
  async () => {
    await withTempHome("acpx-retired-owner-", async (home) => {
      const agent = path.join(home, "agent.mjs");
      const log = path.join(home, "wire.jsonl");
      const release = path.join(home, "release");
      await fs.writeFile(agent, AGENT);
      const record = makeSessionRecord({
        acpxRecordId: "retired-owner-control",
        acpSessionId: "saved-provider",
        cwd: home,
        ...normalizeAgentCommandInput([process.execPath, agent, log, release]),
      });
      await writeSessionRecordFile(home, record);
      const messages: AcpJsonRpcMessage[] = [];
      const prompt = () =>
        sendSession({
          sessionId: record.acpxRecordId,
          prompt: [{ type: "text", text: "state" }],
          permissionMode: "deny-all",
          resumePolicy: "same-session-only",
          ttlMs: 60_000,
          timeoutMs: 5_000,
          queueOwnerArgs: [
            fileURLToPath(new URL("../src/cli.js", import.meta.url)),
            "__queue-owner",
          ],
          outputFormatter: capture(messages),
        });
      const rows = async () =>
        (await fs.readFile(log, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                pid: number;
                method: string;
                params?: { sessionId?: string; modeId?: string; configId?: string; value?: string };
              },
          );
      try {
        await prompt();
        await setSessionModeOnOwner({
          sessionId: record.acpxRecordId,
          modeId: "plan",
          timeoutMs: 5_000,
        });
        await setSessionModel({
          sessionId: record.acpxRecordId,
          modelId: "smart-model",
          timeoutMs: 5_000,
        });
        await setSessionConfigOption({
          sessionId: record.acpxRecordId,
          configId: "effort",
          value: "high",
          timeoutMs: 5_000,
        });
        const owner = await readQueueOwnerRecord(record.acpxRecordId);
        assert.ok(owner);
        await fs.writeFile(release + ".retired", "yes");
        assert.equal(await terminateProcess(backendState(messages).pid), true);
        messages.length = 0;
        const controlStart = (await rows()).length;
        await assert.rejects(
          prompt(),
          /Failed to replay saved session mode plan.*Run "acpx <agent> set-mode <mode>"/s,
        );
        await assert.rejects(
          setSessionConfigOptionOnOwner({
            sessionId: record.acpxRecordId,
            configId: "mode",
            value: "auto",
            timeoutMs: 5_000,
          }),
          /Failed to replay saved session mode plan/,
        );
        await fs.writeFile(release + ".reject", "yes");
        await assert.rejects(
          setSessionModeOnOwner({
            sessionId: record.acpxRecordId,
            modeId: "auto",
            timeoutMs: 5_000,
          }),
          /Retired or rejected mode/,
        );
        assert.equal(
          (await resolveSessionRecord(record.acpxRecordId)).acpx?.desired_mode_id,
          "plan",
        );
        await fs.rm(release + ".reject");
        const accepted = await setSessionModeOnOwner({
          sessionId: record.acpxRecordId,
          modeId: "auto",
          timeoutMs: 5_000,
        });
        assert.ok(accepted, "the running queue owner must handle the replacement");
        assert.equal((await readQueueOwnerRecord(record.acpxRecordId))?.pid, owner.pid);
        assert.equal(accepted.record.acpSessionId, record.acpSessionId);
        assert.equal(accepted.record.acpx?.desired_mode_id, "auto");
        assert.equal(accepted.record.acpx?.session_options?.model, "smart-model");
        assert.equal(accepted.record.acpx?.desired_config_options?.effort, "high");
        const controls = (await rows()).slice(controlStart);
        assert.equal(
          controls.some((row) => row.method === "session/new" || row.method === "session/prompt"),
          false,
        );
        assert.deepEqual(
          controls
            .filter((row) => row.method === "session/set_mode")
            .map((row) => row.params?.modeId),
          ["plan", "plan", "auto", "auto"],
        );
        messages.length = 0;
        await prompt();
        assert.equal(backendState(messages).mode, "auto");
      } finally {
        await closeSession(record.acpxRecordId);
        for (const pid of new Set((await rows()).map((row) => row.pid))) {
          assert.equal(isProcessAlive(pid), false);
        }
      }
    });
  },
);

type DirectionalDelivery = {
  message: AcpJsonRpcMessage;
  direction: AcpMessageDirection | undefined;
};

function capture(
  messages: AcpJsonRpcMessage[],
  deliveries?: DirectionalDelivery[],
): OutputFormatter {
  return {
    setContext() {},
    onAcpMessage(message, direction?: AcpMessageDirection) {
      messages.push(message);
      deliveries?.push({ message, direction });
    },
    onError() {},
    onPermissionEscalation() {},
    flush() {},
  };
}

function assertPromptDirections(deliveries: DirectionalDelivery[]): void {
  const request = deliveries.find(
    ({ message }) => "method" in message && message.method === "session/prompt" && "id" in message,
  );
  assert.ok(request);
  assert.ok("id" in request.message);
  assert.equal(request.direction, "outbound");
  const requestId = request.message.id;
  const update = deliveries.find(
    ({ message }) => "method" in message && message.method === "session/update",
  );
  assert.ok(update);
  assert.equal(update.direction, "inbound");
  const response = deliveries.find(
    ({ message }) =>
      "id" in message && message.id === requestId && !("method" in message) && "result" in message,
  );
  assert.ok(response);
  assert.equal(response.direction, "inbound");
}

function backendState(messages: AcpJsonRpcMessage[]): BackendState {
  const text = messages
    .filter((message) => "method" in message && message.method === "session/update")
    .map((message) => {
      const params =
        "params" in message
          ? (message.params as { update?: { content?: { text?: string } } })
          : undefined;
      return params?.update?.content?.text ?? "";
    })
    .join("");
  return JSON.parse(text) as BackendState;
}

for (const control of ["mode", "model", "effort"]) {
  test(`idle owner applies ${control} on its retained adapter`, { timeout: 20_000 }, async () => {
    await withTempHome("acpx-owner-controls-", async (home) => {
      const agent = path.join(home, "agent.mjs"),
        log = path.join(home, "wire.jsonl");
      await fs.writeFile(agent, AGENT);
      const record = makeSessionRecord({
        acpxRecordId: "control-record",
        acpSessionId: "saved-provider",
        cwd: home,
        ...normalizeAgentCommandInput([process.execPath, agent, log, path.join(home, "release")]),
      });
      await writeSessionRecordFile(home, record);
      const messages: AcpJsonRpcMessage[] = [];
      const deliveries: DirectionalDelivery[] = [];
      const prompt = () =>
        sendSession({
          sessionId: record.acpxRecordId,
          prompt: [{ type: "text", text: "state" }],
          permissionMode: "deny-all",
          ttlMs: 60_000,
          queueOwnerArgs: [
            fileURLToPath(new URL("../src/cli.js", import.meta.url)),
            "__queue-owner",
          ],
          timeoutMs: 5_000,
          outputFormatter: capture(messages, deliveries),
        });
      try {
        await prompt();
        assertPromptDirections(deliveries);
        const first = backendState(messages);
        messages.length = 0;
        deliveries.length = 0;
        if (control === "mode") {
          await setSessionMode({
            sessionId: record.acpxRecordId,
            modeId: "plan",
            timeoutMs: 5_000,
          });
        } else if (control === "model") {
          await setSessionModel({
            sessionId: record.acpxRecordId,
            modelId: "smart-model",
            timeoutMs: 5_000,
          });
        } else {
          await setSessionConfigOption({
            sessionId: record.acpxRecordId,
            configId: "effort",
            value: "high",
            timeoutMs: 5_000,
          });
        }
        await prompt();
        assertPromptDirections(deliveries);
        const after = backendState(messages);
        assert.equal(after.pid, first.pid, "controls must retain the warm adapter");
        assert.equal(
          after[control as "mode" | "model" | "effort"],
          control === "mode" ? "plan" : control === "model" ? "smart-model" : "high",
        );
      } finally {
        await closeSession(record.acpxRecordId);
      }
      const pids = (await fs.readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { pid: number }).pid);
      assert.equal(new Set(pids).size, 1, "idle control must not allocate a second adapter");
      for (const pid of new Set(pids)) {
        assert.equal(isProcessAlive(pid), false);
      }
    });
  });
}

test(
  "active mode acknowledgement survives final prompt checkpoint without a notification",
  { timeout: 20_000 },
  async () => {
    await withTempHome("acpx-active-control-", async (home) => {
      const agent = path.join(home, "agent.mjs"),
        log = path.join(home, "wire.jsonl"),
        release = path.join(home, "release");
      await fs.writeFile(agent, AGENT);
      const record = makeSessionRecord({
        acpxRecordId: "active-control",
        acpSessionId: "saved-provider",
        cwd: home,
        ...normalizeAgentCommandInput([process.execPath, agent, log, release]),
      });
      await writeSessionRecordFile(home, record);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const messages: AcpJsonRpcMessage[] = [];
      const prompt = sendSession({
        sessionId: record.acpxRecordId,
        prompt: [{ type: "text", text: "hold" }],
        permissionMode: "deny-all",
        ttlMs: 60_000,
        queueOwnerArgs: [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "__queue-owner"],
        timeoutMs: 5_000,
        outputFormatter: capture(messages),
        onPromptStarted: started,
      });
      void prompt.catch(() => {});
      try {
        await withTimeout(Promise.race([ready, prompt]), 5_000);
        await setSessionMode({ sessionId: record.acpxRecordId, modeId: "plan", timeoutMs: 5_000 });
        assert.equal(
          (await resolveSessionRecord(record.acpxRecordId)).acpx?.desired_mode_id,
          "plan",
        );
        await fs.writeFile(release, "go");
        await prompt;
        assert.equal(backendState(messages).mode, "plan");
        assert.equal(
          (await resolveSessionRecord(record.acpxRecordId)).acpx?.desired_mode_id,
          "plan",
        );
      } finally {
        await fs.writeFile(release, "go");
        await prompt.catch(() => {});
        await closeSession(record.acpxRecordId);
      }
    });
  },
);
