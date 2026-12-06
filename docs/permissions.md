---
title: Permissions
description: How acpx answers ACP permission requests, what it still enforces, and which security boundary it does not provide.
---

`acpx` does not gate agent tool permissions. The agent and its adapter own their
tools, approvals, and sandboxing. When an agent sends an ACP
`session/request_permission` during a prompt, `acpx` approves it with the
agent's own allow option (`allow_once` first, then `allow_always`).

If you need tool approval or a sandbox, configure it in the agent itself or run
the agent inside an external sandbox. `acpx` is not a security boundary for the
agent process.

## Requests outside a prompt

Approval follows a user prompt. A permission request that does not belong to an
active prompt (for example, during model inspection or session replay) is
cancelled. A request whose prompt was cancelled, timed out, or replaced is also
cancelled; a late request cannot reuse a retired turn.

When the agent offers no allow option, `acpx` cancels the request.

## User questions

Some agents encode fixed-choice user questions as permission requests.
Approving one would invent an answer, so when `acpx` recognizes such a
question it cancels the request and fails the prompt with a clear error.
Continue in a client that supports those questions. See the
[supported question behavior](https://github.com/openclaw/acpx/blob/main/agents/Antigravity.md#user-questions).

For the identified Codex ACP adapter, a cancelled request adds a notice that
Codex may end the current turn. JSON consumers receive it in the permission
response's `_meta.acpx.permissionNotice`; quiet output uses stderr and embedded
runtimes emit a status event.

## Exit code 5

If every permission request in a prompt was cancelled and none were approved,
`acpx` exits with code `5` (`PERMISSION_DENIED`). Otherwise the exit code
follows the prompt result.

## Retired permission flags

Earlier releases offered permission modes and per-tool policies. They are gone:

| Input                                                              | Behavior now                                  |
| ------------------------------------------------------------------ | --------------------------------------------- |
| `--approve-all`                                                    | Accepted and ignored; it matches the default. |
| `--approve-reads`, `--deny-all`                                    | Usage error. Remove the flag.                 |
| `--permission-policy`, `--policy`, `--non-interactive-permissions` | Unknown option.                               |
| Config `defaultPermissions: "approve-all"`                         | Accepted and ignored.                         |
| Config `defaultPermissions` with any other value                   | Config error. Remove the key.                 |
| Config `nonInteractivePermissions`                                 | Ignored.                                      |
| Flow `permissions` requirements                                    | Ignored.                                      |

Restrictive inputs fail instead of being ignored so a run that expected
read-only behavior never silently gains write access.

## Working directory and filesystem guardrails

`--cwd <dir>` sets the working directory the agent operates in. ACP `fs/*`
methods resolve paths through an fs-safe root: ordinary files and contained
symlinks work, while paths outside cwd, symlinks outside cwd, and special files
such as FIFOs are rejected. Writes preserve existing file modes and truncate
through an admitted descriptor; writes to hardlinked files are rejected to avoid
modifying aliases.

Paths preserve filesystem component order: `alias/../file.txt` follows `alias`
before selecting its parent, rather than collapsing the spelling to a different
file. This also works when cwd itself is a symlink or OS-provided path alias.

On Windows, terminal batch wrappers and relative `PATH` directories are resolved
from the terminal request’s cwd, or the session cwd when no override is supplied.

File reads, writes, and terminal creation belong to the prompt that admitted
them. Cancellation, completion, a timeout, a newer prompt in the same session,
or session/client closure revokes that ownership. Operating-system work already
dispatched may finish; cancellation does not undo completed writes or command
effects.

These checks are best-effort guardrails within acpx's trusted-user model, not
an OS sandbox. They do not isolate a hostile same-user process or confine shell
commands launched through terminal capabilities.

## `--no-fs` and `--no-terminal`

`--no-terminal` advertises `clientCapabilities.terminal: false` during ACP
`initialize`; `--no-fs` does the same for filesystem reads and writes. Disabled
methods return a JSON-RPC method-not-found error and never reach the local
filesystem or terminal handlers.

```bash
acpx --no-terminal codex exec 'summarize using the available capabilities'
```

Capabilities stay fixed for the lifetime of the connection. Changing these flags
takes effect when a new agent client starts, after an existing warm owner
expires or is explicitly closed.

These flags disable operations provided by the acpx client. They do not prevent
the adapter from running its own native tools or child processes.

## Embedded runtime filesystem and terminal callbacks

Embedding hosts can set `AcpRuntimeOptions.fs` and `AcpRuntimeOptions.terminal`
to the same switches available on `AcpClientOptions`. Omitted options stay
enabled. ACPX applies them when creating or reconnecting a session client,
including control-only reconnections. A retained connection keeps its original
capability. Health probes always disable both callbacks. Shared CLI sessions do
not accept them; those belong to the in-process owner.

## Authentication

Permissions and auth are separate. ACP `authenticate` handshakes are configured through:

- `ACPX_AUTH_<METHOD_ID>` environment variables, e.g. `ACPX_AUTH_OPENAI_API_KEY=sk-…`
- Config `auth` map (see [Config](config.md#authentication))

Ambient provider env vars like `OPENAI_API_KEY` are still passed through to child agents, but they do **not** trigger ACP auth-method selection on their own. This avoids surprise login flows in adapters such as `codex-acp`.

## See also

- [CLI reference](CLI.md#permissions)
- [Sessions](sessions.md) — how `--cwd` becomes part of the scope key.
