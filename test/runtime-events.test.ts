import assert from "node:assert/strict";
import test from "node:test";
import { createAntigravityNoticeTracker, recognizeAntigravityNotice } from "../src/runtime.js";
import { runtimeEventFromMessage } from "../src/runtime/public/events.js";

const endTurn = { status: "completed", stopReason: "end_turn" } as const;
const quotaWarning =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h5m40s.";
const generationWarning =
  "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts";

test("recognizeAntigravityNotice reports quota reset facts, including absent and zero durations", () => {
  for (const [text, expected] of [
    [`\r\n${quotaWarning}\r\n`, { resetIn: "2h5m40s", resetInSeconds: 7540 }],
    [
      "⚠ Individual quota reached. Resets in 1d1h1m1s.",
      { resetIn: "1d1h1m1s", resetInSeconds: 90061 },
    ],
    ["⚠ Individual quota reached. Resets in 0s.", { resetIn: "0s", resetInSeconds: 0 }],
    ["⚠ Individual quota reached.", {}],
  ] as const) {
    assert.deepEqual(recognizeAntigravityNotice(text, endTurn), {
      kind: "individual_quota",
      ...expected,
    });
  }
});

test("recognizeAntigravityNotice reports verification, exhausted attempts and matching backend codes", () => {
  assert.deepEqual(
    recognizeAntigravityNotice("\n⚠ Verification Required\n<!-- GOAL_COMPLETE -->\n", endTurn),
    { kind: "verification_required" },
  );
  assert.deepEqual(
    recognizeAntigravityNotice(generationWarning.replaceAll("\n", "\r\n"), endTurn),
    {
      kind: "generation_exhausted",
      attempts: 4,
    },
  );
  assert.deepEqual(recognizeAntigravityNotice("⚠ RESOURCE_EXHAUSTED (code 429): quota", endTurn), {
    kind: "backend_error",
    code: "RESOURCE_EXHAUSTED",
    status: 429,
    message: "quota",
  });
  assert.deepEqual(
    recognizeAntigravityNotice(
      "⚠ agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.: INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      endTurn,
    ),
    {
      kind: "backend_error",
      code: "INVALID_ARGUMENT",
      status: 400,
      message: "Request contains an invalid argument.",
    },
  );
});

const transportHeader =
  "⚠ agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): ";
const wrappedError = `${transportHeader}Bad request: `;

test("recognizeAntigravityNotice preserves the primary diagnostic and its entire nested message", () => {
  for (const nestedStatus of [400, 503]) {
    const message = `validation failed: FAILED_PRECONDITION (code ${nestedStatus}): missing field`;
    const notice = `${wrappedError}INVALID_ARGUMENT (code 400): ${message}`;
    assert.deepEqual(recognizeAntigravityNotice(notice, endTurn), {
      kind: "backend_error",
      code: "INVALID_ARGUMENT",
      status: 400,
      message,
    });
  }
});

test("recognizeAntigravityNotice never accepts a matching nested status in place of the primary", () => {
  for (const primaryStatus of [503, 200]) {
    const notice = `${wrappedError}UNAVAILABLE (code ${primaryStatus}): validation failed: FAILED_PRECONDITION (code 400): missing field`;
    assert.equal(recognizeAntigravityNotice(notice, endTurn), undefined);
  }
});

test("recognizeAntigravityNotice rejects malformed wrappers instead of reporting a nested error", () => {
  for (const summary of ["", "Bad request. ", "Bad request: detail. "]) {
    const notice = `${transportHeader}${summary}UNAVAILABLE (code 503): validation failed: FAILED_PRECONDITION (code 400): missing field`;
    assert.equal(recognizeAntigravityNotice(notice, endTurn), undefined);
  }
});

test("recognizeAntigravityNotice rejects quotes, prose, malformed notices and non-normal stops", () => {
  for (const text of [
    `For example:\n${quotaWarning}`,
    `> ${quotaWarning}`,
    `    ${quotaWarning}`,
    `"${quotaWarning}"`,
    `\`\`\`\n${quotaWarning}\n\`\`\``,
    `${quotaWarning}\nMore text`,
    `example\n${generationWarning}`,
    `${quotaWarning}\n⚠ Verification Required`,
    quotaWarning.slice(0, -1),
    ...["", "0", "1s1d", "10000m", "1.5h", "-2s"].map(
      (value) => `⚠ Individual quota reached. Resets in ${value}.`,
    ),
    "⚠ agent executor error: generating and executing: transport error (Internal, HTTP 500): oops: INVALID_ARGUMENT (code 400): bad",
    "⚠ UNAVAILABLE (code 503): unavailable\nmore",
    "⚠ OK (code 200): yes",
    "⚠ agent executor error: unknown",
  ]) {
    assert.equal(recognizeAntigravityNotice(text, endTurn), undefined, text);
  }
  for (const result of [
    { status: "cancelled" },
    { status: "completed" },
    { status: "completed", stopReason: "max_tokens" },
  ] as const) {
    assert.equal(recognizeAntigravityNotice(quotaWarning, result), undefined);
  }
});

function eventFromSessionUpdate(update: Record<string, unknown>) {
  return runtimeEventFromMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s1", update },
  });
}

test("runtimeEventFromMessage ignores non-update messages", () => {
  assert.equal(runtimeEventFromMessage(null), null);
  assert.equal(runtimeEventFromMessage({ jsonrpc: "2.0", id: 1, result: {} }), null);
  assert.equal(runtimeEventFromMessage({ method: "session/update", params: null }), null);
  assert.equal(eventFromSessionUpdate({ sessionUpdate: "unknown_update" }), null);
});

test("runtimeEventFromMessage handles text chunks, usage updates, tool updates, and tool inputs", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
    }),
    {
      type: "text_delta",
      text: "hello",
      stream: "output",
      tag: "agent_message_chunk",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      title: "Read",
      toolCallId: "call_READ_WITH_INPUT",
      rawInput: { path: "src/app.ts" },
      rawOutput: { stdout: "fresh output" },
    }),
    {
      type: "tool_call",
      text: "Read: fresh output",
      tag: "tool_call_update",
      toolCallId: "call_READ_WITH_INPUT",
      title: "Read",
      rawInput: { path: "src/app.ts" },
      rawOutput: { stdout: "fresh output" },
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_READ",
      status: "in_progress",
      rawOutput: {
        content: [{ type: "text", text: "partial output" }],
        details: { path: "src/app.ts" },
      },
      content: [
        {
          type: "content",
          content: { type: "text", text: "partial output" },
        },
      ],
      locations: [{ path: "src/app.ts", line: 12 }],
    }),
    {
      type: "tool_call",
      text: "tool call (in_progress): partial output",
      tag: "tool_call_update",
      toolCallId: "call_READ",
      status: "in_progress",
      rawOutput: {
        content: [{ type: "text", text: "partial output" }],
        details: { path: "src/app.ts" },
      },
      content: [
        {
          type: "content",
          content: { type: "text", text: "partial output" },
        },
      ],
      locations: [{ path: "src/app.ts", line: 12 }],
    },
  );

  const longOutput = "x".repeat(600);
  const parsedLongUpdate = eventFromSessionUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_LONG",
    rawOutput: { stdout: longOutput },
  });
  assert.equal(parsedLongUpdate?.type, "tool_call");
  assert.equal(parsedLongUpdate?.text.length, 511);
  assert.match(parsedLongUpdate?.text ?? "", /^tool call: x+…$/);

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_thought_chunk",
      text: "thinking",
    }),
    {
      type: "text_delta",
      text: "thinking",
      stream: "thought",
      tag: "agent_thought_chunk",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "usage_update",
      used: 12,
      size: 500,
    }),
    {
      type: "status",
      text: "usage updated: 12/500",
      tag: "usage_update",
      used: 12,
      size: 500,
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_ABC123",
      status: "in_progress",
    }),
    {
      type: "tool_call",
      text: "tool call (in_progress)",
      tag: "tool_call_update",
      toolCallId: "call_ABC123",
      status: "in_progress",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_SEARCH",
      title: "Search",
      status: "in_progress",
      rawInput: {
        command: "rg",
        args: ["-n", "needle"],
      },
    }),
    {
      type: "tool_call",
      text: "Search (in_progress): rg -n needle",
      tag: "tool_call",
      toolCallId: "call_SEARCH",
      status: "in_progress",
      rawInput: {
        command: "rg",
        args: ["-n", "needle"],
      },
      title: "Search",
    },
  );
});

test("runtimeEventFromMessage handles runtime status-style updates", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "/compact", description: "Compact context" }, { name: "/clear" }],
    }),
    {
      type: "status",
      text: "available commands updated (2)",
      tag: "available_commands_update",
      availableCommands: [
        { name: "/compact", description: "Compact context", hasInput: false },
        { name: "/clear", hasInput: false },
      ],
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "architect",
    }),
    {
      type: "status",
      text: "mode updated: architect",
      tag: "current_mode_update",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "config_option_update",
      id: "approval",
      currentValue: "manual",
    }),
    {
      type: "status",
      text: "config updated: approval=manual",
      tag: "config_option_update",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "session_info_update",
      summary: "ready",
    }),
    {
      type: "status",
      text: "ready",
      tag: "session_info_update",
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [{ content: "first step" }],
    }),
    {
      type: "status",
      text: "plan: first step",
      tag: "plan",
    },
  );

  assert.deepEqual(
    runtimeEventFromMessage({
      type: "client_operation",
      method: "write_file",
      status: "ok",
      summary: "saved notes.md",
    }),
    {
      type: "status",
      text: "write_file ok saved notes.md",
    },
  );
});

test("runtimeEventFromMessage ignores unsupported update content", () => {
  assert.equal(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", text: "ignored" },
    }),
    null,
  );
  assert.deepEqual(runtimeEventFromMessage({ type: "client_operation" }), {
    type: "status",
    text: "operation",
  });
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "plan", entries: [] }), {
    type: "status",
    text: "plan updated",
    tag: "plan",
    entries: [],
  });
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "usage_update", used: "bad" }), {
    type: "status",
    text: "usage updated",
    tag: "usage_update",
  });
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call",
      title: "run",
      status: "started",
      kind: "execute",
      toolCallId: "tool-1",
      rawInput: { command: "node", args: ["--version"] },
      locations: [{ path: "package.json" }],
    }),
    {
      type: "tool_call",
      text: "run (started): node --version",
      tag: "tool_call",
      title: "run",
      toolCallId: "tool-1",
      status: "started",
      kind: "execute",
      rawInput: { command: "node", args: ["--version"] },
      locations: [{ path: "package.json" }],
    },
  );
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      title: "read",
      content: [
        { type: "resource_link", title: "README.md", uri: "file:///README.md" },
        { type: "resource", resource: { text: "body" } },
        { type: "diff", path: "src/index.ts" },
        { type: "terminal", terminalId: "term-1" },
      ],
    }),
    {
      type: "tool_call",
      text: "read: README.md\nbody\ndiff src/index.ts\n[terminal] term-1",
      tag: "tool_call_update",
      title: "read",
      content: [
        { type: "resource_link", title: "README.md", uri: "file:///README.md" },
        { type: "resource", resource: { text: "body" } },
        { type: "diff", path: "src/index.ts" },
        { type: "terminal", terminalId: "term-1" },
      ],
    },
  );
  assert.equal(eventFromSessionUpdate({ sessionUpdate: "__proto__", content: "x" }), null);
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      content: [{ type: "__proto__", text: "x" }],
    }),
    {
      type: "tool_call",
      text: "tool call",
      tag: "tool_call_update",
      content: [{ type: "__proto__", text: "x" }],
    },
  );
});

test("runtimeEventFromMessage covers status and tool summary fallbacks", () => {
  assert.equal(
    runtimeEventFromMessage({ jsonrpc: "2.0", method: "session/update", params: {} }),
    null,
  );
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "available_commands_update" }), {
    type: "status",
    text: "available commands updated",
    tag: "available_commands_update",
    availableCommands: [],
  });
  assert.deepEqual(
    eventFromSessionUpdate({ sessionUpdate: "current_mode_update", modeId: "fast" }),
    {
      type: "status",
      text: "mode updated: fast",
      tag: "current_mode_update",
    },
  );
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "config_option_update", id: "mode" }), {
    type: "status",
    text: "config updated: mode",
    tag: "config_option_update",
  });
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "config_option_update" }), {
    type: "status",
    text: "config updated",
    tag: "config_option_update",
  });
  assert.deepEqual(
    eventFromSessionUpdate({ sessionUpdate: "session_info_update", message: "ready" }),
    {
      type: "status",
      text: "ready",
      tag: "session_info_update",
    },
  );
  assert.equal(eventFromSessionUpdate({ sessionUpdate: "plan", entries: ["skip"] }), null);
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { text: "hello" },
    }),
    {
      type: "text_delta",
      text: "hello",
      stream: "output",
      tag: "agent_message_chunk",
    },
  );
  assert.equal(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
    }),
    null,
  );
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "tool_call", rawInput: 42 }), {
    type: "tool_call",
    text: "tool call: 42",
    tag: "tool_call",
    title: "tool call",
    rawInput: 42,
  });
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "tool_call_update", rawOutput: true }), {
    type: "tool_call",
    text: "tool call: true",
    tag: "tool_call_update",
    rawOutput: true,
  });
  assert.deepEqual(
    eventFromSessionUpdate({ sessionUpdate: "tool_call_update", rawOutput: { stderr: "bad" } }),
    {
      type: "tool_call",
      text: "tool call: bad",
      tag: "tool_call_update",
      rawOutput: { stderr: "bad" },
    },
  );
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call_update",
      content: [
        { type: "resource_link", uri: "file:///fallback" },
        { type: "resource", resource: { uri: "file:///resource" } },
        { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
        { type: "terminal" },
      ],
    }),
    {
      type: "tool_call",
      text: "tool call: file:///fallback\nfile:///resource\n[audio] audio/wav\n[terminal]",
      tag: "tool_call_update",
      content: [
        { type: "resource_link", uri: "file:///fallback" },
        { type: "resource", resource: { uri: "file:///resource" } },
        { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
        { type: "terminal" },
      ],
    },
  );
});

test("runtimeEventFromMessage surfaces cost and _meta.usage breakdown on usage_update", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200_000,
      cost: { amount: 0.0123, currency: "USD" },
      _meta: {
        usage: {
          inputTokens: 800,
          outputTokens: 400,
          cachedReadTokens: 600,
          cachedWriteTokens: 50,
          thoughtTokens: 75,
          totalTokens: 1925,
        },
      },
    }),
    {
      type: "status",
      text: "usage updated: 1200/200000",
      tag: "usage_update",
      used: 1200,
      size: 200_000,
      cost: { amount: 0.0123, currency: "USD" },
      breakdown: {
        inputTokens: 800,
        outputTokens: 400,
        cachedReadTokens: 600,
        cachedWriteTokens: 50,
        thoughtTokens: 75,
        totalTokens: 1925,
      },
    },
  );

  // Cost is forwarded even when only one field is populated.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "usage_update",
      used: 10,
      size: 100,
      cost: { amount: 0.05 },
    }),
    {
      type: "status",
      text: "usage updated: 10/100",
      tag: "usage_update",
      used: 10,
      size: 100,
      cost: { amount: 0.05 },
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "usage_update",
      used: 25,
      size: 100,
      _meta: {
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
          thought_tokens: 1,
          total_tokens: 21,
        },
      },
    }),
    {
      type: "status",
      text: "usage updated: 25/100",
      tag: "usage_update",
      used: 25,
      size: 100,
      breakdown: {
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 3,
        cachedWriteTokens: 2,
        thoughtTokens: 1,
        totalTokens: 21,
      },
    },
  );

  // _meta without a usage record is ignored — no synthetic breakdown.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "usage_update",
      used: 5,
      size: 100,
      _meta: { somethingElse: "ignored" },
    }),
    {
      type: "status",
      text: "usage updated: 5/100",
      tag: "usage_update",
      used: 5,
      size: 100,
    },
  );
});

test("runtimeEventFromMessage surfaces full availableCommands list with hasInput flag", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        {
          name: "/compact",
          description: "Compact the conversation",
          // No input → hasInput should be false.
        },
        {
          name: "/search",
          description: "Search the workspace",
          input: { hint: "query" },
        },
        {
          // Missing name → dropped.
          description: "no name",
        },
        // Bare string entry — non-spec but should not crash.
        "/clear",
        {
          name: "  ", // whitespace-only name → dropped.
          description: "blank",
        },
        {
          name: "/cost",
          // No description, no input.
        },
      ],
    }),
    {
      type: "status",
      text: "available commands updated (3)",
      tag: "available_commands_update",
      availableCommands: [
        { name: "/compact", description: "Compact the conversation", hasInput: false },
        { name: "/search", description: "Search the workspace", hasInput: true },
        { name: "/cost", hasInput: false },
      ],
    },
  );
});

test("runtimeEventFromMessage preserves messageId and allowlisted _meta on agent_message_chunk text_delta", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_assistant_1",
      _meta: {
        origin: "assistant",
        kind: "model",
        source: "codex-acp",
        // nested objects and unknown keys are dropped
        nested: { source: "codex-acp" },
        dropList: ["nope"],
      },
      content: { type: "text", text: "hello from model" },
    }),
    {
      type: "text_delta",
      text: "hello from model",
      stream: "output",
      tag: "agent_message_chunk",
      messageId: "msg_assistant_1",
      meta: {
        origin: "assistant",
        kind: "model",
        source: "codex-acp",
      },
    },
  );

  // Diagnostic-shaped chunk: same tag, different origin metadata
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_diag_1",
      _meta: { origin: "adapter", kind: "diagnostic" },
      content: { type: "text", text: "warning: tool timeout" },
    }),
    {
      type: "text_delta",
      text: "warning: tool timeout",
      stream: "output",
      tag: "agent_message_chunk",
      messageId: "msg_diag_1",
      meta: { origin: "adapter", kind: "diagnostic" },
    },
  );
});

test("runtimeEventFromMessage drops unknown and secret-like _meta keys from text_delta", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_sec_1",
      _meta: {
        origin: "assistant",
        kind: "model",
        apiKey: "redacted",
        authorization: "redacted",
        token: "redacted",
        internalUrl: "https://internal.example/diagnostics",
        nested: { apiKey: "redacted" },
      },
      content: { type: "text", text: "safe body" },
    }),
    {
      type: "text_delta",
      text: "safe body",
      stream: "output",
      tag: "agent_message_chunk",
      messageId: "msg_sec_1",
      meta: { origin: "assistant", kind: "model" },
    },
  );
});

test("runtimeEventFromMessage omits origin fields when messageId/_meta are absent or empty", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "   ",
      _meta: {},
      content: { type: "text", text: "plain" },
    }),
    {
      type: "text_delta",
      text: "plain",
      stream: "output",
      tag: "agent_message_chunk",
    },
  );
});

test("text_delta messageId keeps its exact wire text", () => {
  for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk"]) {
    for (const id of ["msg", "msg ", " msg", "msg\n"]) {
      const event = eventFromSessionUpdate({
        sessionUpdate,
        messageId: id,
        content: { type: "text", text: "chunk" },
      });
      assert.ok(event?.type === "text_delta");
      assert.equal(event.messageId, id);
    }
    for (const absent of ["", " ", 42, null]) {
      const event = eventFromSessionUpdate({
        sessionUpdate,
        messageId: absent,
        content: { type: "text", text: "chunk" },
      });
      assert.ok(event?.type === "text_delta");
      assert.equal("messageId" in event, false);
    }
  }
});

test("runtimeEventFromMessage ignores non-ACP message_id and meta aliases", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      message_id: "msg_snake",
      meta: { origin: "assistant" },
      content: { type: "text", text: "aliased" },
    }),
    {
      type: "text_delta",
      text: "aliased",
      stream: "output",
      tag: "agent_message_chunk",
    },
  );
});

test("runtimeEventFromMessage preserves origin on agent_thought_chunk", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "agent_thought_chunk",
      messageId: "thought_1",
      _meta: { origin: "assistant" },
      content: { type: "text", text: "reasoning" },
    }),
    {
      type: "text_delta",
      text: "reasoning",
      stream: "thought",
      tag: "agent_thought_chunk",
      messageId: "thought_1",
      meta: { origin: "assistant" },
    },
  );
});

test("runtimeEventFromMessage surfaces structured plan entries", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "first step", status: "in_progress", priority: "high" },
        { content: "second step", status: "pending" },
      ],
    }),
    {
      type: "status",
      text: "plan: first step",
      tag: "plan",
      entries: [
        { content: "first step", status: "in_progress", priority: "high" },
        { content: "second step", status: "pending" },
      ],
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [{ content: "enveloped", status: "completed", priority: "low" }],
    }),
    {
      type: "status",
      text: "plan: enveloped",
      tag: "plan",
      entries: [{ content: "enveloped", status: "completed", priority: "low" }],
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "kept", status: "completed", priority: "urgent" },
        null,
        "skip",
        { content: "  ", status: "pending" },
        { content: "dropped", status: "bogus" },
        { content: "also kept", status: "pending", priority: "low" },
      ],
    }),
    {
      type: "status",
      text: "plan: kept",
      tag: "plan",
      entries: [
        { content: "kept", status: "completed" },
        { content: "also kept", status: "pending", priority: "low" },
      ],
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [{ content: "status-less still narrates" }],
    }),
    {
      type: "status",
      text: "plan: status-less still narrates",
      tag: "plan",
    },
  );
});

test("runtimeEventFromMessage preserves explicit empty plan replacements", () => {
  assert.deepEqual(eventFromSessionUpdate({ sessionUpdate: "plan", entries: [] }), {
    type: "status",
    text: "plan updated",
    tag: "plan",
    entries: [],
  });
});

test("runtimeEventFromMessage recovers plan snapshots with malformed leading entries", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "  ", status: "pending" },
        { content: "usable step", status: "in_progress", priority: "high" },
      ],
    }),
    {
      type: "status",
      text: "plan: usable step",
      tag: "plan",
      entries: [{ content: "usable step", status: "in_progress", priority: "high" }],
    },
  );
});

test("runtimeEventFromMessage preserves detached tool payloads and JSON field omission", () => {
  const update = {
    sessionUpdate: "tool_call_update",
    rawInput: { nested: { value: "input" }, omitted: undefined },
    rawOutput: { nested: { value: "output" } },
    locations: [{ path: "source.ts", line: 1 }],
    content: [{ type: "content", content: { type: "text", text: "result" } }],
  };
  const event = eventFromSessionUpdate(update);
  assert.ok(event?.type === "tool_call");
  const expected = {
    type: "tool_call",
    text: "tool call: result",
    tag: "tool_call_update",
    rawInput: { nested: { value: "input" } },
    rawOutput: { nested: { value: "output" } },
    locations: [{ path: "source.ts", line: 1 }],
    content: [{ type: "content", content: { type: "text", text: "result" } }],
  };
  assert.deepEqual(event, expected);

  update.rawInput.nested.value = "source input changed";
  update.rawOutput.nested.value = "source output changed";
  update.locations[0].path = "changed.ts";
  update.content[0].content.text = "source content changed";
  assert.deepEqual(event, expected);

  assert.ok(event.rawInput && typeof event.rawInput === "object" && "nested" in event.rawInput);
  const input = event.rawInput.nested;
  assert.ok(input && typeof input === "object" && "value" in input);
  input.value = "consumer input changed";
  assert.ok(event.rawOutput && typeof event.rawOutput === "object" && "nested" in event.rawOutput);
  const output = event.rawOutput.nested;
  assert.ok(output && typeof output === "object" && "value" in output);
  output.value = "consumer output changed";
  assert.ok(event.locations?.[0]);
  event.locations[0].path = "consumer.ts";
  const content = event.content?.[0];
  assert.ok(content?.type === "content" && content.content.type === "text");
  content.content.text = "consumer content changed";
  assert.equal(update.rawInput.nested.value, "source input changed");
  assert.equal(update.rawOutput.nested.value, "source output changed");
  assert.equal(update.locations[0].path, "changed.ts");
  assert.equal(update.content[0].content.text, "source content changed");

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "tool_call",
      rawInput: undefined,
      rawOutput: undefined,
      locations: undefined,
      content: undefined,
    }),
    { type: "tool_call", text: "tool call", tag: "tool_call", title: "tool call" },
  );
});

test("runtimeEventFromMessage handles compaction updates and summary chunks", () => {
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "in_progress",
      summary: [
        { type: "text", text: "partial " },
        { type: "text", text: "summary" },
      ],
    }),
    {
      type: "status",
      text: "compaction in_progress",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "in_progress", summary: "partial summary" },
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "failed",
      error: "provider timed out",
    }),
    {
      type: "status",
      text: "compaction failed",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "failed", error: "provider timed out" },
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      content: { type: "text", text: "more" },
    }),
    {
      type: "status",
      text: "compaction summary",
      tag: "compaction_summary_chunk",
      compaction: { compactionId: "c1", summary: "more" },
    },
  );

  // A summary chunk never reports a lifecycle status, even with an extra field.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      status: "completed",
      content: { type: "text", text: "more" },
    }),
    {
      type: "status",
      text: "compaction summary",
      tag: "compaction_summary_chunk",
      compaction: { compactionId: "c1", summary: "more" },
    },
  );

  // Unknown statuses are preserved for generic display; malformed updates are dropped.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: " paused_for_review ",
    }),
    {
      type: "status",
      text: "compaction paused_for_review",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: " paused_for_review " },
    },
  );

  // An explicit null error clears the previous one; an omitted error is left out.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "in_progress",
      error: null,
    }),
    {
      type: "status",
      text: "compaction in_progress",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "in_progress", error: "" },
    },
  );

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "completed",
      error: "",
    }),
    {
      type: "status",
      text: "compaction completed",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "completed", error: "" },
    },
  );

  // A malformed replacement summary is dropped, not treated as a clear.
  assert.equal(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "completed",
      summary: [{ type: "text", text: 42 }],
    }),
    null,
  );

  // A valid summary without text blocks replaces the text with an empty string.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "completed",
      summary: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    }),
    {
      type: "status",
      text: "compaction completed",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "completed", summary: "" },
    },
  );

  // Unknown block types, including inherited property names, are kept opaque.
  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "completed",
      summary: [{ type: "constructor" }, { type: "text", text: "kept" }],
    })?.type,
    "status",
  );

  // Malformed known block shapes are dropped, not treated as a replacement.
  for (const block of [
    { type: "image" },
    { type: "resource_link", uri: "file:///x" },
    { type: "resource", resource: {} },
    { type: "resource", resource: { uri: "file:///x" } },
  ]) {
    assert.equal(
      eventFromSessionUpdate({
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "completed",
        summary: [block],
      }),
      null,
    );
  }

  // Malformed chunks are dropped on the runtime path, as on the CLI path.
  for (const content of [undefined, { type: "text" }, "text", { type: "image" }]) {
    assert.equal(
      eventFromSessionUpdate({
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c1",
        content,
      }),
      null,
    );
  }

  // An explicit empty, null or empty-text summary clears the previous one.
  for (const summary of [[], null, [{ type: "text", text: "" }]]) {
    assert.deepEqual(
      eventFromSessionUpdate({
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "completed",
        summary,
      }),
      {
        type: "status",
        text: "compaction completed",
        tag: "compaction_update",
        compaction: { compactionId: "c1", status: "completed", summary: "" },
      },
    );
  }

  assert.deepEqual(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "paused_for_review",
    }),
    {
      type: "status",
      text: "compaction paused_for_review",
      tag: "compaction_update",
      compaction: { compactionId: "c1", status: "paused_for_review" },
    },
  );
  assert.equal(
    eventFromSessionUpdate({ sessionUpdate: "compaction_update", status: "completed" }),
    null,
  );
  assert.equal(
    eventFromSessionUpdate({ sessionUpdate: "compaction_update", compactionId: "c1" }),
    null,
  );
  // Padded IDs stay verbatim; blank IDs are dropped.
  const padded = eventFromSessionUpdate({
    sessionUpdate: "compaction_update",
    compactionId: " c1",
    status: "completed",
  });
  assert.ok(padded?.type === "status");
  assert.deepEqual(padded.compaction, { compactionId: " c1", status: "completed" });
  assert.equal(
    eventFromSessionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "   ",
      status: "completed",
    }),
    null,
  );
});

test("runtimeEventFromMessage omits title on tool_call_update when the agent omits it", () => {
  const withoutTitle = eventFromSessionUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    status: "completed",
  });
  assert.ok(withoutTitle?.type === "tool_call");
  assert.equal("title" in withoutTitle, false);
  assert.equal(withoutTitle.text, "tool call (completed)");

  const withTitle = eventFromSessionUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    title: "Run tests",
    status: "completed",
  });
  assert.ok(withTitle?.type === "tool_call");
  assert.equal(withTitle.title, "Run tests");
  assert.equal(withTitle.text, "Run tests (completed)");
});

test("tool_call ids keep their exact wire text", () => {
  for (const sessionUpdate of ["tool_call", "tool_call_update"]) {
    for (const id of ["notice", "notice ", "call", " call ", " ", "call\n"]) {
      const event = eventFromSessionUpdate({ sessionUpdate, toolCallId: id });
      assert.ok(event?.type === "tool_call");
      assert.equal(event.toolCallId, id);
    }
    for (const invalid of ["", 42, null]) {
      const event = eventFromSessionUpdate({ sessionUpdate, toolCallId: invalid });
      assert.ok(event?.type === "tool_call");
      assert.equal("toolCallId" in event, false);
    }
  }
});

function output(text: string, messageId?: string) {
  const event = eventFromSessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  });
  assert.ok(event);
  return event;
}

const startTool = { type: "tool_call", tag: "tool_call", text: "read", toolCallId: "1" } as const;
const finishTool = {
  ...startTool,
  tag: "tool_call_update",
  status: "completed",
  rawOutput: quotaWarning,
} as const;

test("Antigravity tracker locates only the final assistant segment after tools without altering events", () => {
  const before = "Checking 🛠️\n";
  const final = `\n${quotaWarning}\r\n`;
  for (const id of ["m2", undefined]) {
    const tracker = createAntigravityNoticeTracker();
    const events = [
      output(before, "m1"),
      startTool,
      finishTool,
      {
        type: "text_delta",
        stream: "thought",
        tag: "agent_thought_chunk",
        text: quotaWarning,
      } as const,
      ...Array.from(final, (char) => output(char, id)),
      { type: "status", tag: "usage_update", text: "usage" } as const,
    ];
    const original = structuredClone(events);
    events.forEach(tracker.observe);
    assert.deepEqual(tracker.finish(endTurn), {
      notice: { kind: "individual_quota", resetIn: "2h5m40s", resetInSeconds: 7540 },
      start: before.length,
      end: before.length + final.length,
    });
    assert.deepEqual(events, original);
  }
});

test("Antigravity tracker rejects a reply resumed after one or more tools", () => {
  const prefix = output("Here is an example warning:\n", "m1");
  const warning = "⚠ Individual quota reached. Resets in 53m20s.";
  const secondTool = { ...startTool, toolCallId: "2" };
  for (const events of [
    [prefix, startTool, finishTool, output(warning, "m1")],
    [output(" ", "m1"), output("Example:"), startTool, finishTool, output(warning, "m1")],
    [prefix, startTool, finishTool, output("\n", "m1"), output(warning)],
    [prefix, startTool, finishTool, output(warning.slice(0, 5)), output(warning.slice(5), "m1")],
    [
      prefix,
      startTool,
      finishTool,
      output("Checking", "m2"),
      secondTool,
      { ...finishTool, toolCallId: "2" },
      ...Array.from(warning, (char) => output(char, "m1")),
    ],
    [output("x".repeat(4097), "m1"), startTool, finishTool, output(warning, "m1")],
    [output("other", "m2"), prefix, startTool, finishTool, output(warning, "m1")],
  ]) {
    const tracker = createAntigravityNoticeTracker();
    events.forEach(tracker.observe);
    assert.equal(tracker.finish(endTurn), undefined);
  }
});

test("Antigravity tracker compares opaque IDs exactly and ignores blank pre-tool text", () => {
  for (const [before, firstId, lastId] of [
    ["Checking 🛠️", " m1 ", "m1"],
    ["Checking 🛠️", undefined, undefined],
    [" \n", "m1", "m1"],
  ] as const) {
    const tracker = createAntigravityNoticeTracker();
    [output(before, firstId), startTool, finishTool, output(quotaWarning, lastId)].forEach(
      tracker.observe,
    );
    assert.deepEqual(tracker.finish(endTurn), {
      notice: { kind: "individual_quota", resetIn: "2h5m40s", resetInSeconds: 7540 },
      start: before.length,
      end: before.length + quotaWarning.length,
    });
  }
});

test("Antigravity tracker bounds opaque ID history without evicting earlier replies", () => {
  for (const id of ["new", "m1", "x".repeat(4097)]) {
    const tracker = createAntigravityNoticeTracker();
    [
      output("Example:", "m1"),
      startTool,
      output("Checking", "a".repeat(4094)),
      { ...startTool, toolCallId: "2" },
      output(quotaWarning, id),
    ].forEach(tracker.observe);
    assert.equal(tracker.finish(endTurn), undefined);
  }
  const tracker = createAntigravityNoticeTracker();
  const id = "a".repeat(4096);
  tracker.observe(output(quotaWarning.slice(0, 4), id));
  tracker.observe(output(quotaWarning.slice(4), id));
  assert.equal(tracker.finish(endTurn)?.end, quotaWarning.length);
});

test("Antigravity tracker does not carve standalone notices out of replies or mix messages", () => {
  for (const events of [
    [
      output("Example:\n", "a"),
      { type: "status", tag: "usage_update", text: "usage" } as const,
      output(quotaWarning, "b"),
    ],
    [output("⚠ ", "a"), output(quotaWarning.slice(2), "b")],
    [output("```\n"), output(quotaWarning), output("\n```")],
    [output(quotaWarning), startTool, finishTool],
    [output(quotaWarning), finishTool],
    [startTool, finishTool, output("Here is the warning:\n"), output(quotaWarning)],
    [output("\n".repeat(4096)), output(quotaWarning)],
    [{ type: "text_delta", text: "Example:\n" } as const, output(quotaWarning)],
    [output("Not a notice")],
    [{ type: "text_delta", stream: "output", text: quotaWarning } as const],
    [{ type: "text_delta", stream: "thought", text: quotaWarning } as const],
  ]) {
    const tracker = createAntigravityNoticeTracker();
    events.forEach(tracker.observe);
    assert.equal(tracker.finish(endTurn), undefined);
  }
});

test("Antigravity tracker recognizes an unbroken message without tools and ignores usage boundaries", () => {
  const tracker = createAntigravityNoticeTracker();
  tracker.observe(output(generationWarning.slice(0, 20)));
  tracker.observe({ type: "status", tag: "usage_update", text: "usage" });
  tracker.observe(output(generationWarning.slice(20)));
  assert.deepEqual(tracker.finish(endTurn), {
    notice: { kind: "generation_exhausted", attempts: 4 },
    start: 0,
    end: generationWarning.length,
  });
});

test("Antigravity tracker keeps native errors and cancelled turns authoritative", () => {
  for (const result of [
    { status: "failed", error: { message: "native" } },
    { status: "cancelled" },
  ] as const) {
    const tracker = createAntigravityNoticeTracker();
    tracker.observe(output(quotaWarning));
    assert.equal(tracker.finish(result), undefined);
  }
});
