import { QueueProtocolError } from "../../errors.js";

export function queueRequestByteLimit(
  raw = process.env.ACPX_QUEUE_MAX_REQUEST_BYTES,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 0 || !/^\d+$/.test(raw.trim())) {
    throw new Error(
      "ACPX_QUEUE_MAX_REQUEST_BYTES must be a non-negative safe integer; zero is unlimited",
    );
  }
  return limit || undefined;
}

export function queueRequestExceedsLimit(line: string, limit: number | undefined): boolean {
  return limit !== undefined && Buffer.byteLength(line, "utf8") > limit;
}

const REQUEST_FRAGMENT_BATCH_SIZE = 1024;

export class QueueRequestReader {
  private readonly fragments: string[] = [];
  private prefix = "";
  private bytes = 0;

  constructor(
    private readonly limit: number | undefined,
    private readonly onLine: (line: string) => void,
  ) {}

  push(chunk: string): boolean {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const fragment = chunk.slice(offset, newline < 0 ? chunk.length : newline);
      if (!this.append(fragment)) {
        return false;
      }
      if (newline < 0) {
        break;
      }
      const line = (this.prefix + this.fragments.join("")).trim();
      this.prefix = "";
      this.fragments.length = 0;
      this.bytes = 0;
      if (line) {
        this.onLine(line);
      }
      offset = newline + 1;
    }
    return true;
  }

  private append(fragment: string): boolean {
    if (this.limit !== undefined) {
      this.bytes += Buffer.byteLength(fragment, "utf8");
      if (this.bytes > this.limit) {
        return false;
      }
    }
    this.fragments.push(fragment);
    if (this.fragments.length === REQUEST_FRAGMENT_BATCH_SIZE) {
      this.prefix += this.fragments.join("");
      this.fragments.length = 0;
    }
    return true;
  }
}

export function assertQueueRequestSize(line: string): void {
  const limit = queueRequestByteLimit();
  if (queueRequestExceedsLimit(line, limit)) {
    throw new QueueProtocolError(
      `Queue request exceeded ACPX_QUEUE_MAX_REQUEST_BYTES (${limit} bytes); raise or unset the limit`,
      {
        detailCode: "QUEUE_REQUEST_TOO_LARGE",
        origin: "queue",
        retryable: false,
      },
    );
  }
}
