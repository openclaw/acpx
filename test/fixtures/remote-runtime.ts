import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpRuntimeOptions } from "../../src/runtime/public/contract.js";

const ORIGIN = "https://modules.example/acpx/dist/";
const dist = path.join(process.cwd(), "dist");
const localEntry = pathToFileURL(path.join(dist, "runtime.js")).href;

// Serve the built files under an https: URL, as a host that loads modules by URL does.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(ORIGIN)) {
      return { url: specifier, format: "module", shortCircuit: true };
    }
    if (!context.parentURL?.startsWith(ORIGIN)) {
      return nextResolve(specifier, context);
    }
    if (specifier.startsWith("./")) {
      return {
        url: new URL(specifier, context.parentURL).href,
        format: "module",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, { ...context, parentURL: localEntry });
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(ORIGIN)) {
      return nextLoad(url, context);
    }
    const source = readFileSync(path.join(dist, url.slice(ORIGIN.length)), "utf8");
    return { format: "module", source, shortCircuit: true };
  },
});

const [entry, cwd, agentPath] = process.argv.slice(2);
const runtimeUrl = entry === "remote" ? `${ORIGIN}runtime.js` : localEntry;
const runtime = (await import(runtimeUrl)) as typeof import("../../src/runtime.js");

let clientInfo: unknown;
const options: AcpRuntimeOptions = {
  cwd,
  sessionStore: runtime.createRuntimeStore({ stateDir: path.join(cwd, "state") }),
  agentRegistry: { resolve: () => [process.execPath, agentPath], list: () => ["mock"] },
  permissionMode: "deny-all",
  onAcpMessage(direction, message) {
    if (direction === "outbound" && "method" in message && message.method === "initialize") {
      clientInfo = (message.params as { clientInfo?: unknown }).clientInfo;
    }
  },
};
const embedded = runtime.createAcpRuntime(options);
try {
  const handle = await embedded.ensureSession({
    sessionKey: "remote",
    agent: "mock",
    mode: "persistent",
    cwd,
  });
  const result = await embedded.startTurn({
    handle,
    text: "echo hello",
    mode: "prompt",
    requestId: "remote-turn",
  }).result;
  process.stdout.write(`${JSON.stringify({ clientInfo, status: result.status })}\n`);
} finally {
  await embedded.shutdown?.();
}
