import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
const root=process.cwd(), cli=path.join(root,"dist/cli.js"), peer=path.join(root,".openclaw/tmp/image-peer.mjs");
const expected=process.argv[2]||"main";
const home=fs.mkdtempSync(path.join(os.tmpdir(),"acpx-optional-proof-"));
const mode=path.join(home,"mode"), log=path.join(home,"wire.jsonl"), gate=path.join(home,"release");
const command=[process.execPath,peer,mode,log,gate].map(s=>JSON.stringify(s)).join(" ");
const env={...process.env,HOME:home};
const base=["--agent",command,"--cwd",home,"--format","json","--ttl","0.2"];
const image={type:"image",mimeType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="};
const optional={...image,_meta:{"acpx/optional":true}};
const text={type:"text",text:"continue with the textual history"};
const promptFile=path.join(home,"prompt.json");
const messages=()=>fs.existsSync(log)?fs.readFileSync(log,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse):[];
const prompts=()=>messages().filter(m=>m.method==="session/prompt");
function run(label,args,blocks,exit) {
  if(blocks) fs.writeFileSync(promptFile,JSON.stringify(blocks));
  const before=prompts().length;
  const argv=[cli,...base,...args,...(blocks?["--file",promptFile]:[])];
  const r=spawnSync(process.execPath,argv,{env,encoding:"utf8",timeout:20000});
  const received=prompts().slice(before);
  console.log(JSON.stringify({label,command:"node dist/cli.js "+[...base,...args,...(blocks?["--file",promptFile]:[])].join(" "),exit:r.status,stderr:r.stderr.trim(),sent:received.map(m=>({pid:m.pid,image:m.image,prompt:m.params.prompt})),output:r.stdout.trim()}));
  assert.equal(r.status,exit,label);
  return received;
}
console.log(JSON.stringify({revision:spawnSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).stdout.trim(),node:process.version,platform:process.platform,arch:process.arch,expected}));
try {
  fs.writeFileSync(mode,"text");
  const omitted=run("text-only exec optional",["exec"],[text,optional],expected==="main"?2:0);
  assert.deepEqual(omitted.map(m=>m.params.prompt),expected==="main"?[]:[[text]]);
  run("text-only exec required",["exec"],[text,image],2);
  run("text-only exec mixed",["exec"],[text,optional,image],2);
  fs.writeFileSync(mode,"image");
  const kept=run("image-capable exec optional",["exec"],[text,optional],0);
  assert.deepEqual(kept[0].params.prompt,[text,optional]);
  run("create image-capable saved session",["sessions","new"],null,0);
  fs.writeFileSync(mode,"text");
  const restored=run("resumed text-only optional",["prompt"],[text,optional],expected==="main"?2:0);
  assert.ok(messages().some(m=>m.method==="session/load" && m.image===false),"live text-only load");
  assert.deepEqual(restored.map(m=>m.params.prompt),expected==="main"?[]:[[text]]);
  await sleep(700);
  fs.writeFileSync(mode,"image");
  const upgraded=run("resumed image-capable optional",["prompt"],[text,optional],0);
  assert.equal(upgraded.at(-1).image,true);
  assert.deepEqual(upgraded.at(-1).params.prompt,[text,optional]);
  await sleep(700);
  fs.writeFileSync(mode,"text");
  const first=spawn(process.execPath,[cli,...base,"prompt","hold"],{env,stdio:["ignore","pipe","pipe"]});
  let out="",err=""; first.stdout.on("data",b=>out+=b);first.stderr.on("data",b=>err+=b);
  const done=new Promise(resolve=>first.on("close",code=>resolve(code)));
  for(let n=0;!prompts().some(m=>m.params.prompt.some(b=>b.text==="hold"));n++){
    assert.ok(n<500,"queue owner starts");
    await sleep(20);
  }
  const before=prompts().length;
  run("enqueue optional on busy text-only peer",["prompt","--no-wait"],[text,optional],0);
  fs.writeFileSync(gate,"release");
  assert.equal(await done,0,err);
  await sleep(1000);
  const queued=prompts().slice(before);
  console.log(JSON.stringify({label:"queued delivery",sent:queued.map(m=>({image:m.image,prompt:m.params.prompt}))}));
  assert.deepEqual(queued.map(m=>m.params.prompt),expected==="main"?[]:[[text]]);
  console.log("PROOF PASS: "+expected);
} finally {
  fs.writeFileSync(gate,"release");
  await sleep(500);
  fs.rmSync(home,{recursive:true,force:true});
}
