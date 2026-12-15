import type { ChildProcess } from "node:child_process";

// Internal classification: ordinary command failure is soft, host admission is not.
export class CommandProbeAdmissionError extends Error {
  constructor(readonly reason: unknown) {
    super("Agent command admission rejected", { cause: reason });
    this.name = "CommandProbeAdmissionError";
  }
}

export async function admitCommandProbe<T>(admit: () => T | Promise<T>): Promise<T> {
  try {
    return await admit();
  } catch (error) {
    throw new CommandProbeAdmissionError(error);
  }
}

/** Collect only this short adapter command; its client owns process retirement. */
export function captureCommandProbeOutput(
  child: ChildProcess,
  timeoutMs: number,
  retire: () => Promise<void>,
): { result: Promise<string | undefined>; dispose: () => void } {
  let stdout = "";
  let stderr = "";
  let settled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveResult!: (value: string | undefined) => void;
  const result = new Promise<string | undefined>((resolve) => {
    resolveResult = resolve;
  });
  const finish = (value: string | undefined) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    resolveResult(value);
  };
  const fail = () => {
    if (disposed) {
      return;
    }
    finish(undefined);
    // The owning operation awaits this same idempotent retirement in finally.
    void retire().catch(() => {});
  };
  const onStdout = (chunk: string) => {
    if (!settled) {
      stdout += chunk;
    }
  };
  const onStderr = (chunk: string) => {
    if (!settled) {
      stderr += chunk;
    }
  };
  const onClose = () => finish(`${stdout}\n${stderr}`);

  const attach = (pipe: ChildProcess["stdout"], onData: (chunk: string) => void) => {
    pipe?.setEncoding("utf8").on("data", onData).on("error", fail);
  };
  const { stdout: initialOut, stderr: initialErr } = child;
  attach(initialOut, onStdout);
  attach(initialErr, onStderr);
  const onSpawn = () => {
    if (child.stdout !== initialOut) {
      attach(child.stdout, onStdout);
    }
    if (child.stderr !== initialErr) {
      attach(child.stderr, onStderr);
    }
  };
  child.once("spawn", onSpawn);
  child.on("error", fail);
  child.once("close", onClose);
  timer = setTimeout(fail, timeoutMs);

  return {
    result,
    dispose: () => {
      disposed = true;
      finish(undefined);
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("spawn", onSpawn);
      child.off("close", onClose);
      // Keep benign error listeners through late stream destruction; remove no
      // lifecycle or descendant listener owned by the client.
    },
  };
}
