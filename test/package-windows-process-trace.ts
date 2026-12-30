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
          code: error?.code ?? (error ? null : 0),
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

export async function probeWindowsProcessHelpers(env: NodeJS.ProcessEnv, cwd: string) {
  const systemRoot = env.SystemRoot;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) {
    return [];
  }
  const powershell = path.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const cim = `(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${process.pid}').CreationDate.ToUniversalTime().ToString('o')`;
  const startTime = `[Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToUniversalTime().ToString('o')`;
  const wmi = `$p = Get-WmiObject -Class Win32_Process -Filter 'ProcessId = ${process.pid}'; $p.ConvertToDateTime($p.CreationDate).ToUniversalTime().ToString('o')`;
  const cases = [
    { label: "powershell", command: "[Console]::WriteLine('ready')", closeInput: false, env },
    { label: "powershell-eof", command: "[Console]::WriteLine('ready')", closeInput: true, env },
    { label: "cim", command: cim, closeInput: false, env },
    { label: "cim-eof", command: cim, closeInput: true, env },
    { label: "process-start-time", command: startTime, closeInput: true, env },
    { label: "wmi", command: wmi, closeInput: true, env },
    { label: "cim-runner-environment", command: cim, closeInput: true, env: process.env },
  ];
  const results = [];
  for (const { label, command, closeInput, env: probeEnv } of cases) {
    // Run serially so the probes do not compete during Windows PowerShell startup.
    const result = await new Promise((resolve) => {
      const started = performance.now();
      const child = childProcess.execFile(
        powershell,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
        { cwd, env: probeEnv, timeout: 5_000, killSignal: "SIGKILL", windowsHide: true },
        (error, stdout, stderr) =>
          resolve({
            label,
            elapsedMs: Math.round(performance.now() - started),
            code: error?.code ?? (error ? null : 0),
            signal: error?.signal,
            stdoutBytes: stdout.length,
            stderrBytes: stderr.length,
          }),
      );
      if (closeInput) {
        child.stdin?.end();
      }
    });
    results.push(result);
  }
  return results;
}
