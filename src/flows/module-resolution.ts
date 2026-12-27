import Module, * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";

type ResolveFilename = (
  specifier: string,
  parent: unknown,
  isMain?: boolean,
  options?: unknown,
) => string;

const moduleResolver = Module as unknown as { _resolveFilename: ResolveFilename };
const resolveFilenameKey = "_resolveFilename";
let installed = false;

/** Resolve the public flow entrypoint in both ESM and CommonJS dependency graphs. */
export function installFlowRuntimeResolution(runtimeUrl: string): void {
  if (installed) {
    return;
  }
  const hook = `
    let runtimeUrl;
    export function initialize(data) { runtimeUrl = data.runtimeUrl; }
    export function resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === "acpx/flows" ? runtimeUrl : specifier, context);
    }
  `;
  // Node 26 deprecates module.register(); Node 22.13 and 22.14 predate module.registerHooks().
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({
      resolve: (specifier, context, nextResolve) =>
        specifier === "acpx/flows"
          ? { url: runtimeUrl, shortCircuit: true }
          : nextResolve(specifier, context),
    });
  } else {
    nodeModule.register(`data:text/javascript,${encodeURIComponent(hook)}`, {
      data: { runtimeUrl },
    });
  }
  // Node 22.13 supports ESM hooks but predates synchronous CommonJS hooks.
  const resolve = moduleResolver[resolveFilenameKey];
  const runtimePath = fileURLToPath(runtimeUrl);
  moduleResolver[resolveFilenameKey] = function (specifier, parent, isMain, options) {
    return resolve.call(
      this,
      specifier === "acpx/flows" ? runtimePath : specifier,
      parent,
      isMain,
      options,
    );
  };
  installed = true;
}
