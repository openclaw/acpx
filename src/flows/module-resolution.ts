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
  // Node 26 warns that module.register() is deprecated (DEP0205). Keep it: with only sync hooks,
  // tsx 4.23 fails to load CommonJS .ts helpers from .mts flows. Drop only that one warning.
  const warnings: { emitWarning(this: void, ...args: unknown[]): void } = process;
  const { emitWarning } = warnings;
  warnings.emitWarning = (...args) => {
    if (args[2] !== "DEP0205") {
      Reflect.apply(emitWarning, process, args);
    }
  };
  try {
    nodeModule.register(`data:text/javascript,${encodeURIComponent(hook)}`, {
      data: { runtimeUrl },
    });
  } finally {
    warnings.emitWarning = emitWarning;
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
