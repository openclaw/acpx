import fs from "node:fs/promises";

// Node's EISDIR read error names no path, so every CLI file read maps it here.
export function cliFileReadError(error: unknown, label: string, resolvedPath: string): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new Error(`${label} not found: ${resolvedPath}`, { cause: error });
  }
  if (code === "EISDIR") {
    return new Error(`${label} is not a file: ${resolvedPath}`, { cause: error });
  }
  return error;
}

// Map the read error itself instead of a stat() pre-check, so pipes such as `--file <(cmd)` still work.
export async function readCliInputFile(resolvedPath: string, label: string): Promise<string> {
  try {
    return await fs.readFile(resolvedPath, "utf8");
  } catch (error) {
    throw cliFileReadError(error, label, resolvedPath);
  }
}
