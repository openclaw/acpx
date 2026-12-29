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

  const fenced = parseFencedJsonIfAllowed(trimmed, normalized, mode);
  if (fenced.ok) {
    return fenced.value;
  }

  if (mode === "compat") {
    const balanced = parseBalancedJsonCandidate(trimmed);
    if (balanced.ok) {
      return balanced.value;
    }
  }

  throw new Error(`Could not parse JSON from assistant output:\n${trimmed}`);
}

function parseFencedJsonIfAllowed(
  text: string,
  untrimmed: string,
  mode: JsonObjectParseMode,
): { ok: true; value: unknown } | { ok: false } {
  if (mode !== "fenced" && mode !== "compat") {
    return { ok: false };
  }
  const fencedText = extractFencedJsonText(text);
  const first = fencedText === null ? ({ ok: false } as const) : tryParse(fencedText);
  return first.ok || mode === "compat" ? first : parseLaterJsonBlock(untrimmed);
}

// Finds a Markdown block that is JSON when the first triple backticks are not,
// such as a code example. Fences are lines of their own here: backticks in prose
// or in code do not count. Compatibility mode recovers embedded JSON instead.
function parseLaterJsonBlock(text: string): { ok: true; value: unknown } | { ok: false } {
  const lines = text.split("\n");
  let index = 0;
  while (index < lines.length) {
    const opening = parseOpeningFence(lines[index]);
    index += 1;
    if (!opening) {
      continue;
    }
    const start = index;
    while (index < lines.length && !endsBlock(lines[index], opening)) {
      index += 1;
    }
    if (index < lines.length && isClosingFence(lines[index], opening)) {
      const parsed = tryParseJsonBlock(opening.info, lines.slice(start, index));
      if (parsed.ok) {
        return parsed;
      }
      index += 1;
    }
  }
  return { ok: false };
}

function tryParseJsonBlock(
  info: string,
  lines: string[],
): { ok: true; value: unknown } | { ok: false } {
  // Metadata may follow the label, such as `json title="result.json"`.
  return /^(?:jsonc?(?:\s|$)|$)/i.test(info) ? tryParse(lines.join("\n")) : { ok: false };
}

// `indent` is the column of the content if the fence starts a list item, or zero.
type OpeningFence = { fence: string; info: string; indent: number };

function parseOpeningFence(line: string): OpeningFence | null {
  const { column, rest, isCode, inList } = skipListMarkers(line);
  const fence = /^(?:`{3,}|~{3,})/.exec(rest)?.[0];
  if (isCode || !fence) {
    return null;
  }
  const info = rest.slice(fence.length).trim();
  // Backticks after a fence of backticks make it inline code.
  const isInline = fence.startsWith("`") && info.includes("`");
  return isInline ? null : { fence, info, indent: inList ? column : 0 };
}

// Four columns of indentation make code, at the start and after a list marker.
function skipListMarkers(line: string): {
  column: number;
  rest: string;
  isCode: boolean;
  inList: boolean;
} {
  let { column, rest } = skipIndent(line, 0);
  let isCode = column > 3;
  let inList = false;
  for (;;) {
    const marker = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t])/.exec(rest)?.[0];
    if (!marker || isCode) {
      return { column, rest, isCode, inList };
    }
    const end = column + marker.length;
    ({ column, rest } = skipIndent(rest.slice(marker.length), end));
    isCode = column - end > 4;
    inList = true;
  }
}

function isClosingFence(line: string, { fence, indent }: OpeningFence): boolean {
  const { column, rest } = skipIndent(line, 0);
  const closing = /^(?:`+|~+)(?=[ \t\r]*$)/.exec(rest)?.[0] ?? "";
  return closing.startsWith(fence) && column <= indent + 3;
}

// A list item, and a block in it, also ends at a line that is indented less.
function endsBlock(line: string, opening: OpeningFence): boolean {
  const { column, rest } = skipIndent(line, 0);
  return isClosingFence(line, opening) || (rest.trim() !== "" && column < opening.indent);
}

// A tab moves to the next column that is a multiple of four.
function skipIndent(text: string, startColumn: number): { column: number; rest: string } {
  let column = startColumn;
  let index = 0;
  while (text[index] === " " || text[index] === "\t") {
    column += text[index] === "\t" ? 4 - (column % 4) : 1;
    index += 1;
  }
  return { column, rest: text.slice(index) };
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

function parseBalancedJsonCandidate(text: string): { ok: true; value: unknown } | { ok: false } {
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
      return parsed;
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
