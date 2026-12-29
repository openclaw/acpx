export type JsonObjectParseMode = "strict" | "fenced" | "compat";

function normalizeJsonText(text: unknown): string {
  if (typeof text === "string") {
    return text;
  }
  if (text == null) {
    return "";
  }
  if (
    typeof text === "number" ||
    typeof text === "boolean" ||
    typeof text === "bigint" ||
    typeof text === "symbol"
  ) {
    return String(text);
  }
  return "";
}

// The generic entrypoint when a workflow wants to choose its tolerance level
// explicitly. Most callers should still use one of the small helpers below.
export function parseJsonObject(
  text: string,
  options: {
    mode?: JsonObjectParseMode;
  } = {},
): unknown {
  const normalized = normalizeJsonText(text);
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new Error("Expected JSON output, got empty text");
  }
  const mode = options.mode ?? "compat";

  const direct = tryParse(trimmed);
  if (direct.ok) {
    return direct.value;
  }

  const fenced = parseFencedJsonIfAllowed(trimmed, mode);
  if (fenced.ok) {
    return fenced.value;
  }

  const recovered = recoverJsonIfAllowed(normalized, mode);
  if (recovered.ok) {
    return recovered.value;
  }

  throw new Error(`Could not parse JSON from assistant output:\n${trimmed}`);
}

function parseFencedJsonIfAllowed(
  text: string,
  mode: JsonObjectParseMode,
): { ok: true; value: unknown } | { ok: false } {
  if (mode !== "fenced" && mode !== "compat") {
    return { ok: false };
  }
  const fencedText = extractFencedJsonText(text);
  return fencedText === null ? { ok: false } : tryParse(fencedText);
}

// Runs when the first triple backticks are not JSON, such as a code example.
// In compatibility mode a value embedded in the reply keeps its priority over a
// later JSON block, unless it is part of a code example before that block.
function recoverJsonIfAllowed(
  text: string,
  mode: JsonObjectParseMode,
): { ok: true; value: unknown } | { ok: false } {
  if (mode !== "fenced" && mode !== "compat") {
    return { ok: false };
  }
  const block = findJsonBlock(text);
  if (mode === "fenced") {
    return block.parsed;
  }
  // The work budget of the recovery depends on the length without outer whitespace.
  const embedded = parseBalancedJsonCandidate(text.trim());
  if (!embedded.ok) {
    return block.parsed;
  }
  const position = text.length - text.trimStart().length + embedded.start;
  const inExample = block.examples.some(({ start, end }) => start <= position && position < end);
  return block.parsed.ok && inExample ? block.parsed : embedded;
}

type JsonBlockSearch = {
  parsed: { ok: true; value: unknown } | { ok: false };
  // The code blocks that come before the JSON block.
  examples: MarkdownBlock[];
};

const JSON_LABEL = /^(?:jsonc?)?$/i;
// Blocks that can hold the answer of an agent, although it is not marked as JSON.
const TEXT_LABEL = /^(?:json5|text|txt|plain|plaintext|output)$/i;

function findJsonBlock(text: string): JsonBlockSearch {
  const examples: MarkdownBlock[] = [];
  for (const block of markdownBlocks(text)) {
    // Metadata may follow the label, such as `json title="result.json"`.
    const [label] = block.info.split(/\s/, 1);
    if (!JSON_LABEL.test(label)) {
      if (!TEXT_LABEL.test(label)) {
        examples.push(block);
      }
      continue;
    }
    const parsed = tryParse(block.content);
    if (parsed.ok) {
      return { parsed, examples };
    }
  }
  return { parsed: { ok: false }, examples };
}

type MarkdownBlock = { info: string; content: string; start: number; end: number };

// Fences are lines of their own: backticks in prose or in code do not count.
function* markdownBlocks(text: string): Generator<MarkdownBlock> {
  const lines = text.split("\n");
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const { fence, info } = splitFenceLine(lines[index]);
    if (!fence) {
      start += lines[index].length + 1;
      continue;
    }
    const closing = findClosingFenceLine(lines, index + 1, fence);
    if (closing === lines.length) {
      return;
    }
    const end = start + lines.slice(index, closing + 1).join("\n").length;
    yield { info, content: lines.slice(index + 1, closing).join("\n"), start, end };
    start = end + 1;
    index = closing;
  }
}

function splitFenceLine(line: string): { fence: string; info: string } {
  // Markdown reads a line that is indented by four spaces as code, not as a fence.
  const [prefix, fence] = /^ {0,3}(`{3,}|~{3,})/.exec(line) ?? ["", ""];
  const info = line.slice(prefix.length).trim();
  // Backticks after a fence of backticks make it inline code.
  return fence.startsWith("`") && info.includes("`") ? { fence: "", info } : { fence, info };
}

function findClosingFenceLine(lines: string[], start: number, opening: string): number {
  let index = start;
  while (index < lines.length) {
    const { fence, info } = splitFenceLine(lines[index]);
    if (fence.startsWith(opening) && !info) {
      break;
    }
    index += 1;
  }
  return index;
}

const COMPAT_JSON_WORK_MULTIPLIER = 8;

type JsonRecoveryBudget = { remaining: number };

function consumeRecoveryWork(budget: JsonRecoveryBudget, units: number): boolean {
  if (units > budget.remaining) {
    budget.remaining = 0;
    return false;
  }
  budget.remaining -= units;
  return true;
}

function parseBalancedJsonCandidate(
  text: string,
): { ok: true; value: unknown; start: number } | { ok: false } {
  const budget = { remaining: text.length * COMPAT_JSON_WORK_MULTIPLIER };
  for (let index = 0; index < text.length && budget.remaining > 0; index += 1) {
    if (text[index] !== "{" && text[index] !== "[") {
      continue;
    }
    const end = scanBalanced(text, index, budget);
    if (end === null) {
      continue;
    }
    // Reserve parsing work before allocating a slice, including failed parses.
    if (!consumeRecoveryWork(budget, end - index)) {
      return { ok: false };
    }
    const parsed = tryParse(text.slice(index, end));
    if (parsed.ok) {
      return { ...parsed, start: index };
    }
  }
  return { ok: false };
}

// Use this when the model contract must be exact JSON and any extra text
// should fail the step immediately.
export function parseStrictJsonObject(text: string): unknown {
  return parseJsonObject(text, { mode: "strict" });
}

// Default workflow parser: direct JSON first, fenced JSON second, and finally
// a balanced embedded object for compatibility with chatty model output.
export function extractJsonObject(text: string): unknown {
  return parseJsonObject(text, { mode: "compat" });
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return {
      ok: true,
      value: JSON.parse(text),
    };
  } catch {
    return {
      ok: false,
    };
  }
}

function extractFencedJsonText(text: string): string | null {
  const openingFenceIndex = text.indexOf("```");
  if (openingFenceIndex === -1) {
    return null;
  }

  let contentStart = openingFenceIndex + 3;
  if (
    text.slice(contentStart, contentStart + 4).toLowerCase() === "json" &&
    isFenceWhitespace(text[contentStart + 4])
  ) {
    contentStart += 4;
  }

  while (isFenceWhitespace(text[contentStart])) {
    contentStart += 1;
  }

  const closingFenceIndex = findClosingJsonFence(text, contentStart);
  if (closingFenceIndex === -1) {
    return null;
  }

  return text.slice(contentStart, closingFenceIndex).trim();
}

function findClosingJsonFence(text: string, contentStart: number): number {
  let inString = false;
  let escaped = false;
  for (let index = contentStart; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      const next = scanStringChar(char, escaped);
      escaped = next.escaped;
      inString = next.inString;
    } else if (char === '"') {
      inString = true;
    } else if (text.startsWith("```", index)) {
      return index;
    }
  }
  return -1;
}

function isFenceWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\n" || char === "\r" || char === "\t";
}

function scanBalanced(text: string, startIndex: number, budget: JsonRecoveryBudget): number | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < text.length; index += 1) {
    if (!consumeRecoveryWork(budget, 1)) {
      return null;
    }
    const char = text[index];

    if (inString) {
      const next = scanStringChar(char, escaped);
      escaped = next.escaped;
      inString = next.inString;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    const result = scanBalancedToken(index, char, stack);
    if (result !== SCAN_CONTINUE) {
      return result;
    }
  }

  return null;
}

const SCAN_CONTINUE = Symbol("scan-continue");

function scanBalancedToken(
  index: number,
  char: string,
  stack: string[],
): number | null | typeof SCAN_CONTINUE {
  if (char === "{" || char === "[") {
    stack.push(char);
    return SCAN_CONTINUE;
  }

  if (char !== "}" && char !== "]") {
    return SCAN_CONTINUE;
  }

  if (!balancedClosingTokenMatches(stack.at(-1), char)) {
    return null;
  }

  stack.pop();
  return stack.length === 0 ? index + 1 : SCAN_CONTINUE;
}

function balancedClosingTokenMatches(open: string | undefined, close: string): boolean {
  if (open === "{") {
    return close === "}";
  }
  if (open === "[") {
    return close === "]";
  }
  return false;
}

function scanStringChar(char: string, escaped: boolean): { escaped: boolean; inString: boolean } {
  if (escaped) {
    return { escaped: false, inString: true };
  }
  if (char === "\\") {
    return { escaped: true, inString: true };
  }
  return { escaped: false, inString: char !== '"' };
}
