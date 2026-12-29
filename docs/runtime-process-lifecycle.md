# Runtime process lifecycle

Embedding hosts can set `AcpRuntimeOptions.processLifecycle` to observe and admit
ACP agent launches. The option is absent by default. The callbacks receive a
unique `launchId`, immutable command/argument data, and a scope identifying a
runtime session or a runtime probe. Spawned and exit events also identify the
child PID and timestamps. Environment values are not included.

Compatibility and startup-diagnostic invocations of the selected adapter also
use these hooks. One session or runtime probe can create several processes:
correlate events by `launchId`, not only by scope. Each invocation reports its
actual command and arguments, including version/help checks before the ACP
startup arguments have been selected. Denied compatibility admission prevents
startup; a denied optional diagnostic omits version enrichment and preserves
the original startup failure. Short POSIX checks own separate process groups;
the ACP bridge keeps its inherited process group.

Compatibility commands retain their execution deadline after spawning. Their
owned cleanup can extend settlement beyond that deadline; host admission waits
remain under host control. Probe completion does not settle a pending host
admission callback or permit a later launch after the client has closed.

If a process helper such as `ps` or `taskkill` times out, acpx still attempts
each cleanup step. The helper rejects with `ETIMEDOUT` even if the runtime
already released the child handle. Unexpected cleanup errors are available
through the timeout error's `cause`.

`onBeforeSpawn` and `onSpawned` are awaited admission boundaries. Rejecting before
spawn prevents launch. Rejecting after spawn terminates the child before startup
returns that error. An exit during admission is delivered after the admission
callback settles, so a late successful write cannot overwrite an earlier exit
observation.

The embedding host chooses and verifies its runtime modules. If a host loads
the in-process runtime from a non-file URL, acpx skips the local package
search and reports `0.0.0-unknown` unless the acpx package environment supplies
a version. Use a pinned dependency or verified vendored files. acpx does not
fetch modules or verify their origin. The CLI and detached queue owner still
require a local installation.

For embedded runtime session creation, a positive `timeoutMs` separately bounds ACP
initialization and the following `session/new`, `session/load` or `session/resume`
request. Each phase receives the full timeout; time spent initializing does not
consume the session request's budget. If either phase stalls, `ensureSession()`
rejects with `ACP_SESSION_INIT_FAILED` after closing the client and cleaning up
its observed processes. The error identifies the stalled phase. Cleanup can
extend beyond the deadline. Omitting the timeout or setting it to zero preserves
unlimited setup. A failed explicit resume does not create a replacement session.

Runtime construction rejects finite default `timeoutMs` values above 2,147,483,647
with `ACP_INVALID_RUNTIME_OPTION`, before session or agent work. The same bound
applies to per-turn overrides: `startTurn()` throws synchronously, and `runTurn()`
rejects when iteration starts, before prompt dispatch. Each turn uses the timeout
value read at admission. The bound applies to raw milliseconds, including
fractional overflow; supported values and existing omitted or zero behavior
remain unchanged. An omitted override continues to inherit the runtime default.

The host owns admission timeouts, cancellation and recovery. A callback that never
settles can hold startup indefinitely; `close()` is not an admission-cancellation
mechanism. Hosts should bound their own storage or policy operations and settle
or reject admission when abandoning a launch.

If a launch finishes admission after the client was closed, acpx stops that child
without adopting it or disturbing a replacement connection. The admitted child
still produces spawn and exit observations.

`onSpawnFailed` and `onExit` are best-effort observations. They are not awaited,
and their failures do not replace the process outcome. They do not guarantee that
an asynchronous host write is durable when an ACPX operation returns.

These hooks report ACPX-owned processes; they do not persist process leases,
reconcile a host restart, terminate arbitrary descendants, or guarantee cleanup
after abrupt owner death. Hosts retain responsibility for those policies.

acpx also performs cooperative descendant cleanup when a
bridge closes, fails initialization or admission, or exits after setup. It
captures descendants after initialization and session setup, and before ending
the bridge's stdin. Surviving processes receive `SIGTERM`, followed by `SIGKILL`
if needed. Cleanup rechecks each process's OS birth identity before signaling;
it never treats a saved PID alone as authority. Concurrent teardown paths share
the same cleanup operation, and late exits cannot overwrite a replacement
launch's status. On POSIX, the bridge retains its inherited process group and
terminal signal behavior.

On Linux, snapshots compare kernel start ticks within the same boot, PID namespace,
and time namespace. Wall-clock adjustments do not change these identities. Terminal
group admission after exit uses the recorded boot-clock interval; unavailable clock
information prevents new group adoption while preserving already witnessed children.

On Windows, snapshots use Windows PowerShell and `Win32_Process` creation times.
Processes whose parent PID was reused after their creation are not adopted.
Closing stdin remains the graceful step; Node terminates Windows processes
forcefully for both `SIGTERM` and `SIGKILL`.

Bridge and descendant teardown has an eight-second budget. POSIX queue-owner
recovery allows twelve seconds before forcibly stopping the owner, leaving room
for that cleanup and cancellation. These budgets exclude host admission callbacks
and separately managed terminals.

This is best-effort cleanup with OS identity precision and process-query races.
Linux exit cutoffs have centisecond precision plus the kernel start-tick resolution;
macOS birth timestamps have one-second precision.
A descendant can escape observation if it starts after the last snapshot and
every witnessed ancestor exits before the next one. Unavailable OS process
information leaves unverified descendants untouched. Abrupt acpx death still
requires separate host supervision.

## Completing a turn

By default the in-process runtime waits for late session updates. It can also
look up a missing title after the first turn. An embedding host can opt out of
each behavior independently in `AcpRuntimeOptions.turnCompletion`.

- The optional `sessionUpdates` callback receives the local `sessionKey` and
  `acpxRecordId` alongside the peer's `sessionId` and `agentName`. Check the
  host binding on every turn, including after reconnects. Two different
  processes can report the same name and session ID.
  Return `"ordered"` only for a session whose agent
  sends all turn updates before the successful prompt response. On `end_turn`,
  the runtime waits for updates already received to finish processing. The same
  choice applies to concurrent steering prompts. A later notification could miss
  the turn. Return `"allow-late"` for other sessions or omit the callback to keep
  the default. The last prompt response determines the result even if an
  earlier cancelled prompt finishes draining later. After draining, the
  runtime applies final response usage to each request in arrival order.
  For each request, final response counts take precedence over counts from
  notifications. The latest applicable report supplies the aggregate, even
  when a steer reports usage and times out without replying. Costs reported
  through notifications are retained.
- Set `lookupFirstTurnTitle` to `false` if your application manages its own
  titles. This skips the first-turn `session/list` lookup. Titles provided by
  the agent still apply.

Turn results still wait for the final checkpoint. Cancellation and timeout
recovery retain their usual handling. Shared clients cannot set these options.

## Observe session protocol messages

In-process runtimes can set `AcpRuntimeOptions.onAcpMessage` to observe inbound and
outbound ACP messages on their owned session clients. The observer is installed
before initialization and remains available during session setup, prompts, idle
updates, reconnects, cold controls, and session discard. Health probes use separate
clients and do not invoke it.
Shared runtimes reject this option because their connection belongs to another
process.

Observations are best-effort: callback failures are ignored and asynchronous work
is not awaited. Synchronous callback work runs on the protocol processing path
and can delay it; move slow processing off that path. Treat messages as read-only.
Outbound callbacks run before the transport write, so they do not prove delivery
or agent acceptance. The callback is runtime-wide and has no separate session
context; hosts must use the session identity present in protocol messages when
available, and cannot assume every message has one.

The existing client filters still apply: elicitation requests and their responses
are omitted, as are session updates suppressed during history replay. Other
messages can contain prompts, tool input and private data. The callback does not
persist anything; the embedding host owns redaction, access and retention.

## Inspect models without a runtime store

`inspectAgentModels()` from `acpx/runtime` launches an explicit `agentCommand`
argv in `cwd`, initializes ACP, creates a session, and returns normalized
`AcpRuntimeSessionModels`, or `undefined` when no model metadata is advertised.
It does not send a prompt, require a session store, or save an ACPX session record.
The agent may still create its own native session history. Each inspection can
leave another empty or untitled session in the agent's own session list, even
though acpx sends no prompt. Closing the inspection transport does not delete
that native history, and acpx does not run agent-specific deletion commands.

Cache catalog results and refresh them deliberately instead of probing on every
UI render or poll. When a session is already open, prefer its advertised models
from `getStatus({ handle }).models`. Hosts that need native-history cleanup must
manage it through the agent's supported tools; do not delete sessions solely
because their title is empty or they have no messages, since another client may
own them. The inspection result contains model metadata, not the created native
session ID.

Inspection denies permission requests and disables ACP filesystem and terminal
capabilities. Runtime health probes disable their ACP filesystem and terminal
callbacks while retaining the host permission policy; they ignore host
`fs`/`terminal` options. Disabling those ACP callbacks is a protocol callback
policy, not an OS sandbox for the agent's own filesystem or process access. Inspection inherits
the process environment, with an optional trusted `agentProcessEnv` overlay and
the optional `agentProcessEnvAllow` and `agentProcessEnvBlock` inheritance lists
described in [runtime-environment.md](runtime-environment.md); it does not
isolate the agent process itself.

Pass an optional `signal` to cancel. `timeoutMs` is a positive discovery deadline
of at most 2,147,483,647 milliseconds and defaults to 120 seconds. Success,
failure, cancellation, and timeout all wait for owned client cleanup. Cleanup
can extend beyond the discovery deadline. A pre-aborted call does not launch
the agent.

## List and fork native sessions without a runtime store

`listAgentSessions()` and `forkAgentSession()` from `acpx/runtime` use the same
one-shot launch, options, permission policy and cleanup as `inspectAgentModels()`.
`listAgentSessions({ agentCommand, cwd, cursor })` sends `session/list` filtered
to `cwd` and returns one page of `{ sessionId, cwd, title, updatedAt,
additionalDirectories }` entries with an opaque `nextCursor`.
`forkAgentSession({ agentCommand, cwd, sessionId })` sends `session/fork` and
returns the new native session id. Neither saves an ACPX session record. Attach
a listed session or a fork with `ensureSession({ resumeSessionId })`. When the
agent does not advertise `sessionCapabilities.list` or
`sessionCapabilities.fork`, the call rejects with
`ACP_BACKEND_UNSUPPORTED_CONTROL` before sending the request.

## Handshake diagnostics

`runtime.doctor()` returns optional `agentInfo` and `agentCapabilities` snapshots from
the diagnostic ACP initialize response. These describe what the agent advertised,
not verified feature conformance. The probe does not create a session or deliver
messages to `onAcpMessage`; failed probes omit the snapshots.
The probe applies the runtime `timeoutMs` to ACP initialization. A peer that does
not answer `initialize` in time yields a failed report, and acpx stops its process.
Cleanup can extend beyond the deadline. Omitting the timeout or setting it to zero
leaves the probe unlimited.
