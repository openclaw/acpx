import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

const tracePath = process.env.ACPX_TEST_PROCESS_TRACE;

if (tracePath) {
  const original = childProcess.execFile;
  childProcess.execFile = new Proxy(original, {
    apply(target, receiver: unknown, call: Parameters<typeof original>) {
      const [file, args, options, callback] = call;
      const helper = path.win32.basename(file).toLowerCase();
      if (
        typeof callback !== "function" ||
        !Array.isArray(args) ||
        !["powershell.exe", "taskkill.exe"].includes(helper)
      ) {
        return Reflect.apply(target, receiver, call);
      }

      const started = performance.now();
      return target(file, args, options, (error, stdout, stderr) => {
        callback(error, stdout, stderr);
        const record = {
          helper,
          owner: process.argv.includes("__queue-owner"),
          filtered: args.some((arg: string) => arg.includes(" -Filter ")),
          elapsedMs: Math.round(performance.now() - started),
          code: error?.code ?? 0,
          signal: error?.signal,
          birthRows: String(stdout)
            .split("\n")
            .filter((line) => /\.\d{7}Z\s*$/u.test(line)).length,
        };
        try {
          appendFileSync(tracePath, `${JSON.stringify(record)}\n`);
        } catch {
          // Optional test diagnostics must leave the child process outcome authoritative.
        }
      });
    },
  });
  syncBuiltinESMExports();
}
