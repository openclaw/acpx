---
title: Session control
description: cancel, steer, set-mode, set, set model, and status — the verbs that adjust an in-flight or saved acpx session without restarting it.
---

These commands change live session state without restarting an adapter or losing history. They route through the queue owner when one is active, and reconnect directly otherwise.

A warm owner applies settings on its retained adapter even when no prompt is
running. During a prompt, controls can finish before the prompt ends. The owner
saves accepted mode, model, and configuration changes before acknowledging them;
prompt completion and close wait for admitted controls to finish their state
updates.

If a control times out after it may have reached the adapter, treat its result as
uncertain. acpx does not repeat the setting automatically. Accepted replies still
finish saving their state, and unfinished connections are retired before another
prompt uses that context. Race-free persistence requires updated callers and an
updated owner. Already running v0.17.1 owners and older callers retain caller-side
whole-record writes, which can race other controls or owner checkpoints. Use
updated clients and let an older owner expire while idle before resuming work.

## `cancel`

```bash
acpx codex cancel
acpx codex cancel -s backend
acpx cancel              # defaults to codex
```

Sends ACP `session/cancel` cooperatively:

- If a queue owner is running, the cancel is delivered through IPC.
- If a native prompt is active, acpx asks the adapter to cancel it; the adapter's reply determines the final stop reason.
- If nothing is running, `acpx` prints `nothing to cancel` and exits success.

Foreground `Ctrl+C` cancels only the interrupted invocation's own prompt: a queued prompt is removed, an active one gets the cooperative cancellation above. Another client's turn is never cancelled and the shared owner is not killed. The command exits `130` once the cancel request settles; if the owner does not respond within a few seconds it reports that the outcome is unknown. `--no-wait` submissions and `sessions watch` only detach.

Accepted cancellation stops remaining queued-turn attempts during retry backoff
or before the next transport write. Cancellation during backoff records a
cancelled result without sending another prompt. Completed prompt responses and
non-retryable failures keep their actual outcomes, including responses received
before update draining finishes. Separately queued turns remain eligible to run.

## `steer`

```bash
acpx codex steer "stop after the tests and summarize"
acpx codex steer -s backend "use the staging database"
acpx steer "keep it short"   # defaults to codex
```

Adds text to the running turn without cancelling it, for agents whose
`initialize` response advertises `_meta.steering.supported`. acpx sends
`_session/steering` through the queue owner, and the agent's reply continues in
the original prompt's output. The steering text is saved in the session
history as a user message. The text comes from arguments or piped stdin.

- Prints `steered` (JSON: `{"action":"steer_result","acpxRecordId":"…","steered":true}`) once the agent accepted the text.
- Exits `1` with `ACP_STEERING_UNSUPPORTED` when the agent does not advertise steering. Nothing is sent; use `prompt` to queue the text as the next turn.
- Exits `1` with `ACP_TURN_NOT_ACTIVE` when no turn is running or the running turn is being cancelled. Nothing is delivered, including when the turn ends before the agent accepts the text; acpx asks the agent to refuse rather than start a separate turn.
- An owner started by an older acpx fails the request with `QUEUE_REQUEST_INVALID` and sends nothing to the agent; let the owner expire while idle or close the session, then retry.

`steer` never falls back to queueing, and `prompt` keeps queueing behind the
active turn for every agent. Agents that steer through a concurrent
`session/prompt` (Antigravity) are supported only by the embedded runtime's
`steerTurn()`; see [Steering an active turn](prompting.md#steering-an-active-turn).

## `set-mode`

```bash
acpx codex set-mode auto
acpx codex set-mode plan -s backend
acpx set-mode auto       # defaults to codex
```

Calls ACP `session/set_mode`. The set of valid `<mode>` values is **adapter-defined** and not standardized across ACP. Common values seen in the wild:

| Adapter  | Modes                                          |
| -------- | ---------------------------------------------- |
| `codex`  | adapter-defined (see codex-acp release notes)  |
| `claude` | adapter-defined; `plan` and `auto` are typical |
| Others   | check upstream agent docs                      |

Unsupported mode ids are rejected by the adapter, often as `Invalid params`. `acpx` surfaces that error code unchanged.

`set-mode` routes through the queue owner when active and falls back to a fresh client connection otherwise.

If a prompt fails because the adapter no longer accepts the saved mode, text output names that mode and the replacement command. Run `acpx <agent> [-s <name>] set-mode <mode>` immediately. The idle queue owner skips the retired mode while applying its replacement. If the adapter rejects the new mode, the saved preference stays in effect and the next prompt retries it.

When reconnect permits a fresh session, an explicit mode change replaces the saved mode without replaying that previous mode first. This lets you replace a mode the adapter no longer supports. Other saved model and config selections still restore before the requested change. The new mode is saved only after the adapter accepts it; rejection keeps the prior mode preference. Imported records always require their original native session. Persistent runtime sessions also require it, with one exception: when the load fails with either an ACP internal error (-32603) or a typed resource-not-found error (-32002) and the session holds no earlier prompt, agent output, or saved resume marker, it is replaced by a fresh one. A prompt turn may hold only the prompt it just recorded; a control must hold none. The error alone does not prove the agent kept nothing.

This persistent-runtime exception also requires a saved record confirming that acpx created the backend with `session/new`. Under same-session-only policy, explicit native resumes and older records without creation provenance retain strict behavior, even when their local history is empty: the remote session may already contain context.

During prompt reconnect, model metadata received while restoring a saved mode takes effect before the saved model is restored. This includes changed model lists, renamed model controls, and removed model support. The final session metadata retains those changes even when no model selection needs replaying.

## `set <key> <value>`

```bash
acpx set model gpt-5.4         # defaults to codex
acpx claude set verbosity terse
```

Calls ACP `session/set_config_option` with the adapter's config key. Values for its advertised model control follow the model-selection rules below; other values are sent unchanged. Config selections are saved using the adapter's accepted values and restored after reconnect, before the next prompt. Saved config keys and accepted string values retain their exact spelling through reconnect. If a control changes another saved selection, such as reasoning effort after a model switch, ACPX saves the adjusted value or removes the selection when its control disappears. Unselected defaults are not pinned.

A config key named `mode` keeps config-option transport; `set-mode` uses the separate legacy mode control. Their saved preferences remain independent. Existing legacy-mode preferences are not reinterpreted as config selections.

On reconnect, ACPX restores a saved provider before checking the saved model against the provider's catalog. It then restores the model when the adapter advertises a model control and replays the remaining configuration. When you switch providers, the model reported by the new provider takes effect. If the agent keeps the same model, ACPX retains the saved selection. An explicit model replacement uses the live provider when it offers that model and restores the saved provider when it needs that provider's catalog. An already loaded, reusable session needs no replay.

A mode chosen with `set-mode` is restored on a loaded or resumed session before the model and configuration when the agent reports a different current mode, as long as the agent has not reported switching away from the chosen mode itself. A mode the agent switches to on its own, such as leaving plan mode, is kept. Sessions that report no current mode and sessions without a chosen mode are left as they load. Fresh sessions always receive the chosen mode. A failed replay stops the operation with an error instead of silently continuing with defaults.

When a saved config selection fails to replay, for example because the agent no longer advertises that value, the error names the saved key and value. Every later command that reconnects the session fails the same way until you replace it. `acpx <agent> [-s <name>] set <key> <value>` with an advertised value replaces the saved selection without replaying the old one first. Embedded runtimes can do the same with `setConfigOption`. No command clears a single saved selection; to drop it, start a fresh session with `acpx <agent> sessions new [--name <name>]`.

If the adapter stops accepting a saved model, text output names it. Run `acpx <agent> [-s <name>] set model <model>` with a model the agent offers, then retry the prompt.

For applications using `acpx/runtime`, `AcpxRuntime.setConfigOption(...)` returns the native ACP response, including its complete `configOptions`, after saving the accepted state. Use that response to update displayed model and reasoning controls from the same operation, including changed or removed sibling options.

For model selection in an application, use `runtime.setModel({ handle, model })`. It uses the adapter's advertised model control and saves the selection for reconnect. When you need the accepted configuration response, use `setConfigOption` with the advertised model option's ID as `key`. Both methods validate the requested model against the connected session's catalog, including after reconnect. Read `runtime.getStatus({ handle })` for the current model and available IDs. Treat each model ID as opaque; pass exact advertised IDs, including IDs containing slashes, unchanged.

Unknown or ambiguous model selectors are rejected before sending the model change. In-process runtime callers can identify these failures with `isRequestedModelUnsupportedError(error)` and `error.reason === "unadvertised-model"`. When a Cursor alias matches multiple advertised variants, the error also has `ambiguous: true`; a selector with no advertised match omits that flag. Shared runtime callers receive the owner's queue error instead of the in-process error class. Claude ACP retains its forwarding exception: Claude Code accepts or rejects selectors absent from its advertised list. Cursor alone also accepts a bare model name when exactly one advertised bracketed variant matches; an exact advertised ID always wins. See [Cursor](https://github.com/openclaw/acpx/blob/main/agents/Cursor.md) for examples.

Embedded `setModel`, `setMode`, and `setConfigOption` calls also accept optional `signal` and `assertActive` fields. Supply a synchronous `assertActive` callback that throws when the host no longer permits the operation. Authority is checked after queue and storage waits and before the request is handed to the ACP SDK. Rejection preserves the original abort reason or callback error.

```typescript
await runtime.setModel({
  handle,
  model: selectedModel,
  signal: abortController.signal,
  assertActive,
});
```

These fields guard request admission. After SDK admission, the response and accepted state still settle even if the signal aborts or host authority changes. This keeps the saved selection consistent with the agent. Callers that omit the fields retain their existing behavior.

Within an embedded runtime, accepted controls save the current conversation and configuration together. Turn completion and one-shot cleanup wait for those controls to settle before saving final state or releasing the connection. A late control response therefore preserves final output and usage, and its accepted selection remains in the saved session for later turns and reconnect replay. Ordinary `close` still need not wait for the active prompt to finish cancellation; its closed/reset markers survive the prompt's later final save.

The same guard applies to each saved mode, model, and configuration control replayed during reconnect. Revocation stops later replay requests and preserves the original rejection. Replies already accepted by the agent remain saved, including any adjusted sibling selections.

### `set model <id>`

`set model <id>` is a special-case interception. `acpx` prefers an advertised model session config option and updates it through `session/set_config_option`. If an adapter explicitly advertises legacy `models` metadata instead, `acpx` preserves compatibility through `session/set_model`.

Current codex-acp releases advertise the base model and reasoning effort as separate config options.

```bash
acpx codex set model gpt-5.6-sol
acpx codex set reasoning_effort max
acpx claude set model claude-sonnet-4-6
```

For setting the model at session creation instead, use the `--model` global flag. See [Prompting](prompting.md#models).

## `status`

```bash
acpx codex status
acpx codex status -s backend
acpx status              # defaults to codex
```

Reports local queue-owner health for the cwd-scoped session. A healthy warm owner may be processing a prompt or waiting for more work during its idle TTL.

| Text/quiet state | JSON `status` | Meaning                                                                                              |
| ---------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `running`        | `alive`       | Queue owner is healthy and its socket is reachable; this does not establish that a prompt is active. |
| `idle`           | `idle`        | Saved session is resumable and no queue owner is present.                                            |
| `dead`           | `dead`        | A queue-owner lease remains but is unhealthy, or the recorded agent exit was abnormal.               |
| `no-session`     | `no-session`  | No saved record matches this scope.                                                                  |

When available, output also includes the queue-owner PID, model, mode, uptime, and last prompt time. Dead status can include the recorded exit code or signal. The JSON result is a status summary, not a full session record; `no-session` has no local session identity.

Uptime measures wall-clock time since the most recently launched agent process, rounded down to whole seconds. It can keep advancing after that process exits and resets when a replacement starts. The queue-owner PID can stay the same across this reset.

Status checks use local lease, process, and socket information and do not send an ACP request to the agent. Use session watch events to observe prompt progress or settlement; owner liveness alone is not a prompt-completion signal.

### Output

- `text`: key/value lines (default).
- `json`: a `status_snapshot` object using the JSON status values above.
- `quiet`: the text/quiet state token.

`idle` is meaningful: it means the persistent session is saved and resumable, but no queue owner is currently running. The next prompt will start an owner and reconnect.

## Routing rules

All four commands (`cancel`, `set-mode`, `set`, `status`) try the queue owner first when one exists for the target session. If no owner is running:

- `cancel` short-circuits with `nothing to cancel`.
- `set-mode` and `set` reconnect to the saved adapter session and apply the change directly.
- `status` simply reports `idle` or `dead`.

This means it is always safe to call these from scripts without worrying about whether a queue owner happens to be running.

## See also

- [Prompting](prompting.md) — `--no-wait` and timeouts.
- [Sessions](sessions.md) — scope rules and queue ownership.
- [CLI reference](CLI.md#cancel-command) — formal command grammar.

## Embedded agent discovery

Import `createAgentRegistry` from `acpx/agent-registry` to inspect agents without loading the runtime engine. The existing `acpx/runtime` export remains available.

`createAgentRegistry({ overrides })` supplies `inspect(agentId)` for checking installed launch entrypoints. A result contains the canonical `id`, display `name`, and either `launch: { kind: "installed", argv }` or `launch: { kind: "missing", requirements }`. Each missing requirement names a command or package. Inspection checks known entrypoints and prerequisites; it does not audit the behavior of arbitrary custom programs. Inspection performs filesystem lookup only; it does not start an agent, install packages, authenticate, or acquire a model catalog.

The optional `resolveExecutable(command)` and `resolvePackageRoot(packageName)` callbacks let an embedding host use its own executable and plugin-package lookup. Return an absolute path, or `undefined` when absent. Explicit overrides retain their precedence. Unknown agents and installer-style overrides that cannot be checked without package execution return `undefined`. Check again when acquiring the runtime; installation facts can change. Resolved argv can contain private configured arguments and belongs in trusted launch code.

The existing `list()` and `resolve()` methods retain their behavior, including configured and raw adapter commands. Custom registries implementing only those methods remain supported. `createAgentRegistry` returns the richer `AcpInspectableAgentRegistry` type.

Registry lookups use explicit entries only. Names such as `constructor` and `__proto__` remain raw commands unless configured; configured values also appear in `list()` and can be inspected normally.

After session acquisition, `getStatus({ handle }).models.availableModels` optionally supplies `{ modelId, name }` entries with native display names. `availableModelIds` remains available. IDs are opaque; pass the selected ID unchanged to `setModel`. Older session records without name metadata may omit `availableModels` until refreshed. A missing authenticated catalog remains a setup error even when its executable is installed. Ordinary `close` releases local inspection resources; optional remote discard and deletion of native history are separate operations.

If an idle client's cleanup fails during ordinary `close`, the promise rejects with the cleanup error. Call `close` again on the same handle to retry. The backend session remains resumable.

Within one runtime, turns for the same session record run in submission order; different session records remain concurrent. Queued turns can be cancelled without interrupting their predecessor, and controls continue to reach the active turn.

`prepareFreshSession({ handle })` releases local session resources and records that the next `ensureSession` must create a fresh session, including after a runtime restart. Preparation cancels previously submitted turns for that record and waits for their finalization before recording the reset; local finalization or persistence failures reject preparation. Failed cleanup is retried before that owner can be replaced. Omit `resumeSessionId` on that ensure call. This operation does not require the optional remote `session/close` capability and does not delete native history. Ordinary `close` cancels active and queued turns while keeping the session resumable; the active turn may finish cancellation after close returns. Explicit `close({ handle, reason, discardPersistentState: true })` retains its remote-close requirement.

Hosts coordinating a session replacement can check for the optional `prepareFreshSessionIfIdle({ handle, expectedBackendSessionId })` method. Pass the backend session ID from the current handle. The method rejects if the native session has changed or has unfinished work, preserving submitted turns. The host should stop admitting new work to that handle before preparing it.

For the in-process runtime, a failed launch that already saved a session record marks that record closed and requests a fresh session once its local adapter connection has been finalized. If cleanup fails, the runtime retains cleanup ownership and retries before reusing that session key; it preserves the original launch error. A failed explicit discard also marks the local record closed and requests a fresh session after local connection cleanup succeeds, while still rejecting with the backend error. This does not mean that the backend conversation or native history was deleted; retrying the discard still attempts the remote close.
