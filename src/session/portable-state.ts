import type { SessionAcpxState } from "../types.js";

export function portableAcpxState(state?: SessionAcpxState): SessionAcpxState | undefined {
  if (!state?.session_options?.env) {
    return state;
  }
  const { env: _env, ...sessionOptions } = state.session_options;
  return { ...state, session_options: sessionOptions };
}
