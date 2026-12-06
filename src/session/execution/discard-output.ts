import type { OutputFormatter } from "../../types.js";

export const DISCARD_OUTPUT_FORMATTER: OutputFormatter = {
  setContext() {},
  onAcpMessage() {},
  onError() {},
  flush() {},
};
