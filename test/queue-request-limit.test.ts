import assert from "node:assert/strict";
import test from "node:test";
import {
  QueueRequestReader,
  assertQueueRequestSize,
  queueRequestByteLimit,
  queueRequestExceedsLimit,
} from "../src/session/queue/request-limit.js";

test("request lines count untrimmed UTF-8 bytes per line, including unfinished input", () => {
  const lines: string[] = [];
  const reader = new QueueRequestReader(7, (line) => lines.push(line));
  assert.equal(reader.push(" \r\n é"), true);
  assert.equal(reader.push("🌲\nsecond\r\né"), true);
  assert.deepEqual(lines, ["é🌲", "second"]);
  assert.equal(reader.push("🌲 "), true);
  assert.equal(reader.push(" "), false);
  assert.deepEqual(lines, ["é🌲", "second"]);
});

test("a complete oversized line stops delivery before later lines in the same read", () => {
  const lines: string[] = [];
  const reader = new QueueRequestReader(4, (line) => lines.push(line));
  assert.equal(reader.push("ok\n é"), true);
  assert.equal(reader.push("é\nnext\n"), false);
  assert.deepEqual(lines, ["ok"]);
});

test("request lines survive thousands of small fragments and reset their byte count", () => {
  const lines: string[] = [];
  const value = "éabc".repeat(800);
  const reader = new QueueRequestReader(Buffer.byteLength(value), (line) => lines.push(line));
  for (const char of value) {
    assert.equal(reader.push(char), true);
  }
  assert.deepEqual(lines, []);
  assert.equal(reader.push("\nnext\n"), true);
  assert.deepEqual(lines, [value, "next"]);
});

test("queue limits validate opt-in settings and count UTF-8 bytes", () => {
  assert.equal(queueRequestByteLimit("0"), undefined);
  assert.equal(queueRequestByteLimit(""), undefined);
  assert.equal(queueRequestByteLimit("1024"), 1024);
  for (const raw of ["-1", "1.5", "Infinity", "9007199254740992"]) {
    assert.throws(() => queueRequestByteLimit(raw), /ACPX_QUEUE_MAX_REQUEST_BYTES/);
  }
  assert.equal(queueRequestExceedsLimit("é", 2), false);
  assert.equal(queueRequestExceedsLimit("é", 1), true);
  const previous = process.env.ACPX_QUEUE_MAX_REQUEST_BYTES;
  process.env.ACPX_QUEUE_MAX_REQUEST_BYTES = "1";
  try {
    assert.throws(() => assertQueueRequestSize("é"), {
      detailCode: "QUEUE_REQUEST_TOO_LARGE",
      retryable: false,
    });
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_QUEUE_MAX_REQUEST_BYTES;
    } else {
      process.env.ACPX_QUEUE_MAX_REQUEST_BYTES = previous;
    }
  }
});
