import { recognizeAntigravityNotice, type AntigravityNotice } from "./antigravity-notice.js";
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from "./contract.js";

export type AntigravityNoticeMatch = {
  notice: AntigravityNotice;
  /** Half-open UTF-16 range in concatenated assistant output, excluding thoughts and tools. */
  start: number;
  end: number;
};

const MAX_SEGMENT_LENGTH = 4096;

/** Create one observer per Antigravity turn. Never treats text as a protocol error. */
export function createAntigravityNoticeTracker() {
  let segment: string | undefined = "";
  let end = 0;
  let messageId: string | undefined;

  function append(event: Extract<AcpRuntimeEvent, { type: "text_delta" }>): void {
    end += event.text.length;
    if (segment === undefined) {
      return;
    }
    messageId ??= event.messageId;
    if (
      event.tag !== "agent_message_chunk" ||
      event.stream !== "output" ||
      segment.length + event.text.length > MAX_SEGMENT_LENGTH ||
      (event.messageId && messageId !== event.messageId)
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
      } else if (segment?.trim()) {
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
