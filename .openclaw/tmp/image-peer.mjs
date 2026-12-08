import fs from "node:fs";
import readline from "node:readline";
const [modePath, logPath, gatePath] = process.argv.slice(2);
const image = fs.readFileSync(modePath,"utf8").trim() === "image";
const send = (message) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...message})+"\n");
for await (const line of readline.createInterface({input:process.stdin})) {
  const message = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({pid:process.pid,image,...message})+"\n");
  if (message.id === undefined) continue;
  const {id,method,params} = message;
  if (method === "initialize") send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image}},authMethods:[]}});
  else if (method === "session/new") send({id,result:{sessionId:"restored-session"}});
  else if (method === "session/load") send({id,result:{}});
  else if (method === "session/prompt") {
    if (params.prompt.some(b=>b.type==="text" && b.text==="hold")) {
      const timer=setInterval(()=>{
        if (!fs.existsSync(gatePath)) return;
        clearInterval(timer);
        send({id,result:{stopReason:"end_turn"}});
      },20);
    } else {
      send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"accepted"}}}});
      send({id,result:{stopReason:"end_turn"}});
    }
  } else send({id,result:{}});
}
