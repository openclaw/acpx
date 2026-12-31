import { recognizeAntigravityNotice, type AntigravityNotice } from "./antigravity-notice.js";
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from "./contract.js";

export type AntigravityNoticeMatch = {
  notice: AntigravityNotice;
  /** Half-open UTF-16 range in concatenated assistant output, excluding thoughts and tools. */
  start: number;
  end: number;
};

const MAX_SEGMENT_LENGTH = 4096;
const MAX_MESSAGE_ID_UNITS = 4096;

/** Create one observer per Antigravity turn. Never treats text as a protocol error. */
export function createAntigravityNoticeTracker() {
  let segment: string | undefined = "";
  let end = 0;
  let messageId: string | undefined;
  let hasText = false;
  const nonblankMessageIds = new Set<string>();
  let remainingIdUnits = MAX_MESSAGE_ID_UNITS;

  function trackMessage(id: string): void {
    const known = nonblankMessageIds.has(id);
    if (!known && id.length > remainingIdUnits) {
      segment = undefined;
      return;
    }
    if (id !== messageId && (known || messageId !== undefined)) {
      segment = undefined;
    }
    messageId = id;
    if (!known && hasText) {
      nonblankMessageIds.add(id);
      remainingIdUnits -= id.length;
    }
  }

  function append(event: Extract<AcpRuntimeEvent, { type: "text_delta" }>): void {
    end += event.text.length;
    hasText ||= /\S/.test(event.text);
    const id = event.messageId ?? messageId;
    if (id) {
      trackMessage(id);
    }
    if (segment === undefined) {
      return;
    }
    if (
      event.tag !== "agent_message_chunk" ||
      event.stream !== "output" ||
      segment.length + event.text.length > MAX_SEGMENT_LENGTH
    ) {
      segment = undefined;
      return;
    }
    segment += event.text;
  }

  function observe(event: AcpRuntimeEvent): void {
    if (event.type === "tool_call") {
      if (event.tag === "tool_call") {
        segment = "";
        messageId = undefined;
        hasText = false;
      } else if (hasText) {
        segment = undefined;
      }
    } else if (event.type === "text_delta" && event.stream !== "thought") {
      append(event);
    }
  }

  function finish(result: AcpRuntimeTurnResult): AntigravityNoticeMatch | undefined {
    if (!segment) {
      return undefined;
    }
    const notice = recognizeAntigravityNotice(segment, result);
    return notice ? { notice, start: end - segment.length, end } : undefined;
  }

  return { observe, finish };
}
