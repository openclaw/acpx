import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findGitRepositoryRoot } from "../src/session/persistence.js";

export async function withNonRepositoryDir<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const root = process.env.ACPX_TEST_NON_REPOSITORY_ROOT ?? os.tmpdir();
  const directory = await fs.mkdtemp(path.join(root, "acpx-no-repository-"));
  try {
    assert.equal(findGitRepositoryRoot(directory), undefined, "fixture must be outside Git");
    return await run(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
