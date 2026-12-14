import fs from "node:fs/promises";
import path from "node:path";
import { assertPersistedKeyPolicy } from "../../persisted-key-policy.js";
import { parseSessionRecord } from "../../session/persistence/parse.js";
import { pruneSessions } from "../../session/persistence/repository.js";
import { serializeSessionRecordForDisk } from "../../session/persistence/serialize.js";
import { writePrivateJsonFile } from "../../state-files.js";
import type {
  AcpFileSessionStore,
  AcpFileSessionStoreOptions,
  AcpFileSessionStorePruneOptions,
  AcpFileSessionStorePruneResult,
  AcpSessionRecord,
} from "./contract.js";
import { AcpRuntimeError } from "./errors.js";

function safeSessionId(sessionId: string): string {
  return encodeURIComponent(sessionId);
}

class FileSessionStore implements AcpFileSessionStore {
  constructor(private readonly stateDir: string) {}

  private get sessionDir(): string {
    return path.join(this.stateDir, "sessions");
  }

  private filePath(sessionId: string): string {
    return path.join(this.sessionDir, `${safeSessionId(sessionId)}.json`);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
  }

  async load(sessionId: string): Promise<AcpSessionRecord | undefined> {
    await this.ensureDir();
    let payload: string;
    try {
      payload = await fs.readFile(this.filePath(sessionId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return undefined;
    }
    const record = parseSessionRecord(parsed);
    return record?.acpxRecordId === sessionId ? record : undefined;
  }

  async save(record: AcpSessionRecord): Promise<void> {
    const persisted = serializeSessionRecordForDisk(record);
    assertPersistedKeyPolicy(persisted);

    await writePrivateJsonFile(this.filePath(record.acpxRecordId), persisted);
  }

  async prune(
    options: AcpFileSessionStorePruneOptions = {},
  ): Promise<AcpFileSessionStorePruneResult> {
    const { before, olderThanMs } = options;
    const invalidAge =
      olderThanMs !== undefined && !(Number.isFinite(olderThanMs) && olderThanMs >= 0);
    if (invalidAge || (before !== undefined && Number.isNaN(before.getTime()))) {
      throw new AcpRuntimeError(
        "ACP_INVALID_RUNTIME_OPTION",
        "prune requires a valid before date or a finite, non-negative olderThanMs",
      );
    }
    return await pruneSessions({
      before,
      olderThanMs,
      dryRun: options.dryRun,
      sessionDir: this.sessionDir,
    });
  }
}

export function createFileSessionStore(options: AcpFileSessionStoreOptions): AcpFileSessionStore {
  return new FileSessionStore(path.resolve(options.stateDir));
}
