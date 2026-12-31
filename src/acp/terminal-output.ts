// Until the first overflow, end is the length of the output. Once the
// buffer is full, end is also where the oldest retained byte starts.
export class TerminalOutput {
  private buffer = Buffer.alloc(0);
  private end = 0;
  truncated = false;

  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Number.isNaN(limit) ? Infinity : Math.max(0, Math.floor(limit));
  }

  append(chunk: Buffer | string): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length === 0) {
      return;
    }

    this.reserve(bytes.length);
    this.truncated ||= this.end + bytes.length > this.limit;

    if (bytes.length >= this.limit) {
      this.end = bytes.copy(this.buffer, 0, bytes.length - this.limit);
      return;
    }
    const copied = bytes.copy(this.buffer, this.end);
    this.end += copied;
    if (copied < bytes.length) {
      this.end = bytes.copy(this.buffer, 0, copied);
    }
  }

  private reserve(incoming: number): void {
    const needed = this.end + incoming;
    if (needed <= this.buffer.length || this.buffer.length === this.limit) {
      return;
    }
    const capacity = Math.min(this.limit, Math.max(needed, this.buffer.length * 2));
    const next = Buffer.alloc(capacity);
    if (incoming < this.limit) {
      this.buffer.copy(next, 0, 0, this.end);
    }
    this.buffer = next;
  }

  read(): string {
    if (!this.truncated) {
      return this.buffer.toString("utf8", 0, this.end);
    }
    // Put a wrapped tail in order once for repeated reads. Save the shorter
    // span and decode the result as one string, including split code points.
    if (this.end < this.buffer.length) {
      const split = this.buffer.length - this.end;
      if (this.end <= split) {
        const prefix = Buffer.from(this.buffer.subarray(0, this.end));
        this.buffer.copyWithin(0, this.end);
        this.buffer.set(prefix, split);
      } else {
        const suffix = Buffer.from(this.buffer.subarray(this.end));
        this.buffer.copyWithin(split, 0, this.end);
        this.buffer.set(suffix);
      }
      this.end = this.buffer.length;
    }
    // A byte limit can split a code point, even across separate writes.
    let start = 0;
    while (start < this.buffer.length && (this.buffer[start] & 0b1100_0000) === 0b1000_0000) {
      start++;
    }
    return this.buffer.toString("utf8", start);
  }

  clear(): void {
    this.buffer = Buffer.alloc(0);
    this.end = 0;
    this.truncated = false;
  }
}
