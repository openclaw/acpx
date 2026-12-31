---
title: acpx CLI Reference
description: Definitive command and behavior reference for the acpx CLI, including grammar, options, session rules, output modes, permissions, and exit codes.
author: Bob <bob@dutifulbob.com>
date: 2026-02-18
---

## Overview

`acpx` is a headless ACP client for scriptable agent workflows.

Default behavior is conversational:

- prompt commands use a persisted session
- session lookup is scoped by agent command and working directory (plus optional session name)
- `exec` runs one prompt in a temporary session

## Full command grammar

Global options apply to all commands.

```bash
acpx [global_options] [prompt_text...]
acpx [global_options] prompt [prompt_options] [prompt_text...]
acpx [global_options] exec [prompt_options] [prompt_text...]
acpx [global_options] compare <agent>... '<prompt_text>'
acpx [global_options] compare <agent>... --file <path>
acpx [global_options] flow run <file> [--input-json <json> | --input-file <path>] [--default-agent <name>] [--config-option <key=value>]
acpx [global_options] cancel [-s <name>]
acpx [global_options] steer [-s <name>] [text...]
acpx [global_options] set-mode <mode> [-s <name>]
acpx [global_options] set <key> <value> [-s <name>]
acpx [global_options] status [-s <name> | --all]
acpx [global_options] sessions [list | new [--name <name>] | ensure [--name <name>] | close [name] | show [name] | history [name] [--limit <count>] | watch [-s <name>] [--cursor <cursor>] | export [name] --output <path> | import <archive> [--name <name>] [--cwd <dir>]]
acpx [global_options] config [show | init]

acpx [global_options] <agent> [prompt_options] [prompt_text...]
acpx [global_options] <agent> prompt [prompt_options] [prompt_text...]
acpx [global_options] <agent> exec [prompt_options] [prompt_text...]
acpx [global_options] <agent> cancel [-s <name>]
acpx [global_options] <agent> steer [-s <name>] [text...]
acpx [global_options] <agent> set-mode <mode> [-s <name>]
acpx [global_options] <agent> set <key> <value> [-s <name>]
acpx [global_options] <agent> status [-s <name> | --all]
acpx [global_options] <agent> sessions [list | new [--name <name>] | ensure [--name <name>] | close [name] | show [name] | history [name] [--limit <count>] | watch [-s <name>] [--cursor <cursor>] | export [name] --output <path> | import <archive> [--name <name>] [--cwd <dir>]]
```

The global `--mcp-config <path>` option loads an external JSON file's `mcpServers` array for the
invocation, replacing project/global MCP configuration. Relative paths resolve from `--cwd`.
acpx always forwards stdio servers. It forwards HTTP and SSE servers only when the agent advertises
the corresponding transport on the current connection. It warns once per connection on stderr,
naming each skipped server and its transport.
For a persistent session, close the existing session before switching its MCP config.

`<agent>` can be:

- built-in friendly name from [the README](https://github.com/openclaw/acpx/blob/main/README.md)
- unknown token (treated as raw command)
- overridden by `--agent <command>` escape hatch

Additional built-in agent docs live in [the Agents page](agents.md).

Prompt options:

```bash
-s, --session <name>   Use named session instead of cwd default
--no-wait              Queue prompt and return immediately if session is busy
--expect-record <id>   Require the exact local acpxRecordId (explicit prompt only)
-f, --file <path>      Read prompt text from file (`-` means stdin)
```

Notes:

- Top-level `prompt`, `exec`, `cancel`, `steer`, `set-mode`, `set`, `sessions`, and bare `acpx <prompt>` default to `codex`.
- Top-level `flow run <file>` executes a user-authored workflow module and persists run state under `~/.acpx/flows/runs/`.
- If a prompt argument is omitted, `acpx` reads prompt text from stdin when piped.
- `--file` works for implicit prompt, `prompt`, and `exec` commands.
- Use `acpx <agent> prompt -s <name> --expect-record <id> "…"` when another client can replace the named session. Copy the full `acpxRecordId` from `sessions new` or `sessions ensure` JSON output. If routing selects a different record, the CLI exits 4 before queueing the prompt, including with `--no-wait`. The check applies to the local record. The agent's reconnect policy still governs its ACP session. An empty `--expect-record` value (for example an unset shell variable) fails with `Expected record id must not be empty` (exit 2) before any session lookup.
- A `--file` path that does not exist or is a directory fails with `Prompt file not found: <path>` or `Prompt file is not a file: <path>` (exit 1) before any agent starts. An empty `--file` value (for example an unset shell variable) fails with `Prompt file must not be empty` (exit 2) instead of falling back to stdin.
- After an agent name, `--file` may appear before or after `prompt`/`exec`; an explicit value on the subcommand wins. `--no-wait` works before or after `prompt`, and omission still waits normally.
- `acpx` with no args in an interactive terminal shows help.

### Optional restored images

Structured JSON content blocks from `--file` or stdin can mark a historical image
as optional with `"_meta": { "ai.openclaw/optional": true }` on that image block. Use this
only for images whose omission is acceptable, such as screenshots restored from
earlier conversation history. Leave newly attached, required images unmarked.

Immediately before sending a prompt, acpx uses the connected peer's live
`agentCapabilities.promptCapabilities.image` value. If it is not `true`, acpx
omits only images with that exact boolean marker and sends the remaining blocks
in order. Image-capable peers still receive those images intact. Required images,
audio, and embedded resources retain their capability checks; malformed media
still fails validation. The same rule applies to `exec`, resumed sessions, and
queued prompts. No CLI flag or configuration change is needed.

Embedding hosts using `acpx/runtime` can pass
`attachments: [{ mediaType: "image/png", data: "...", optional: true }]` to
`runTurn()` or `startTurn()`. The runtime maps optional images to the same block
metadata and leaves filtering to the live client. Omit `optional` for required
attachments. Audio remains required even if marked.

## `flow run` subcommand

```bash
acpx [global_options] flow run <file> [--input-json <json> | --input-file <path>] [--default-agent <name>] [--config-option <key=value>]
```

- Runs a user-authored workflow module step by step through the `acpx/flows` runtime.
- Persists run artifacts under `~/.acpx/flows/runs/<runId>/`.
- Reuses one implicit main ACP session by default for non-isolated `acp` nodes.
- `acp` nodes may override their working directory per step, which lets flows prepare an isolated workspace with an action node and then keep the agent session inside that cwd.
- `acp` and `action` nodes use the global `--timeout` value as their default step timeout. If `--timeout` is omitted, flows default to 15 minutes per active step.
- Flows may declare permission requirements. If a flow requires an explicit grant such as `approve-all`, `acpx` fails fast before starting the flow and tells you which permission flag to pass.
- `--input-json` passes flow input inline as JSON.
- `--input-file` reads flow input JSON from disk; a path that does not exist or is a directory fails with `Flow input file not found: <path>` or `Flow input file is not a file: <path>`.
- `--default-agent` supplies the default agent profile for `acp` nodes that do not pin one.
- Repeatable `--config-option <key=value>` provides ordered ACP configuration defaults before prompting. Node options run after these defaults, and node `modelId` overrides global `--model`. Persistent handles pin their first settings; later omissions inherit and conflicting explicit selections fail. See [flow configuration](flows.md#model-and-session-configuration) for evidence and model-catalog limits.
- The file is always provided by the caller at runtime. `acpx` does not require any built-in flow registry.
- The source repo includes example flow files under `examples/flows/`, including a larger PR-triage example under `examples/flows/pr-triage/`.

Example invocations:

```bash
acpx flow run ./my-flow.ts --input-file ./flow-input.json

acpx flow run examples/flows/branch.flow.ts \
  --input-json '{"task":"FIX: add a regression test for the reconnect bug"}'

acpx --approve-all flow run examples/flows/pr-triage/pr-triage.flow.ts \
  --input-json '{"repo":"openclaw/acpx","prNumber":150}'
```

The PR-triage example is only an example workflow. It can post GitHub comments
or close a PR if you run it against a live repository.

`acpx help` and `acpx help <command>` display command help without sending an agent prompt.

## Global options

All global options:

| Option                                   | Description                                         | Details                                                                                                                                               |
| ---------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent <command>`                      | Raw ACP agent command (escape hatch)                | Do not combine with positional agent token.                                                                                                           |
| `--cwd <dir>`                            | Working directory                                   | Defaults to current directory. Stored as absolute path for scoping.                                                                                   |
| `--approve-all`                          | Approve remaining tool requests                     | Per-tool policy takes precedence over permission mode `approve-all`.                                                                                  |
| `--approve-reads`                        | Approve remaining reads/searches; prompt for others | Default mode; per-tool policy takes precedence.                                                                                                       |
| `--deny-all`                             | Deny remaining tool requests                        | Per-tool policy takes precedence over permission mode `deny-all`.                                                                                     |
| `--format <fmt>`                         | Output format                                       | `text` (default), `json`, `quiet`.                                                                                                                    |
| `--suppress-reads`                       | Suppress read file contents                         | Replaces raw read payloads with `[read output suppressed]`.                                                                                           |
| `--json-strict`                          | Strict JSON mode                                    | Requires `--format json`; suppresses non-JSON stderr output.                                                                                          |
| `--no-fs`                                | Disable ACP filesystem capabilities                 | Advertises `clientCapabilities.fs.readTextFile` and `writeTextFile` as `false` during ACP initialize for new agent clients.                           |
| `--no-terminal`                          | Disable ACP terminal capability                     | Advertises `clientCapabilities.terminal: false` during ACP initialize for new agent clients.                                                          |
| `--non-interactive-permissions <policy>` | Non-TTY prompt policy                               | `deny` (default) or `fail` when approval prompt cannot be shown.                                                                                      |
| `--permission-policy <json-or-file>`     | Per-tool permission policy                          | JSON object or file path with `autoApprove`, `autoDeny`, `escalate`, and optional `defaultAction` (`approve`, `deny`, `escalate`). Alias: `--policy`. |
| `--timeout <seconds>`                    | Max wait time for agent response                    | Must be positive. Decimal seconds allowed.                                                                                                            |
| `--ttl <seconds>`                        | Queue owner idle TTL before shutdown                | Default `300`. `0` disables TTL.                                                                                                                      |
| `--model <id>`                           | Set agent model                                     | Claude-compatible adapters may consume session creation metadata; other agents must advertise a model config option or legacy `models` metadata.      |
| `--verbose`                              | Enable verbose logs                                 | Prints ACP/debug details to stderr.                                                                                                                   |
| `--auth-policy <policy>`                 | Missing-auth policy                                 | `skip` or `fail` when authentication is required.                                                                                                     |
| `--allowed-tools <list>`                 | Allowed tool names                                  | Comma-separated names; `""` allows no tools. Adapter support is required.                                                                             |
| `--max-turns <count>`                    | Session turn limit                                  | Positive integer. Adapter support is required.                                                                                                        |
| `--system-prompt <text>`                 | Replace the system prompt                           | Claude Code through ACP `_meta.systemPrompt`.                                                                                                         |
| `--append-system-prompt <text>`          | Append to the system prompt                         | Claude Code through ACP `_meta.systemPrompt.append`.                                                                                                  |
| `--prompt-retries <count>`               | Retry transient prompt failures                     | Non-negative integer; default `0`.                                                                                                                    |
| `--mcp-config <path>`                    | MCP server configuration file                       | Overrides project and global `mcpServers`.                                                                                                            |

Permission flags are mutually exclusive. Using more than one of `--approve-all`, `--approve-reads`, `--deny-all` is a usage error.

For model configuration, acpx prefers a valid select control with both
`category: "model"` and `id: "model"`. Otherwise it uses the first valid
model-category control, including custom IDs, then the legacy `id: "model"`
fallback. This keeps provider selectors in the same category from taking over
the actual model control.

### Global option examples

```bash
acpx --approve-all codex 'apply this patch and run tests'
acpx --approve-reads codex 'inspect the repo and propose a plan'
acpx --deny-all codex 'summarize this code without running tools'
acpx --non-interactive-permissions fail codex 'fail fast when prompt cannot be shown'
acpx --policy '{"escalate":["execute"],"defaultAction":"deny"}' --format json codex exec 'run tests'

acpx --cwd ~/repos/api codex 'review auth middleware'
acpx --format json codex exec 'summarize open TODO items'
acpx --format json --json-strict codex exec 'machine-safe JSON output'
acpx --no-fs codex exec 'use agent-native file operations'
acpx --no-terminal codex exec 'summarize without terminal capability'
acpx --timeout 120 codex 'investigate flaky test failures'
acpx --ttl 30 codex 'keep queue owner warm for quick follow-up'
acpx --verbose codex 'debug adapter startup issues'
```

## Agent commands

Each agent command supports the same shape.

### `pi`

```bash
acpx [global_options] pi [prompt_options] [prompt_text...]
acpx [global_options] pi prompt [prompt_options] [prompt_text...]
acpx [global_options] pi exec [prompt_text...]
acpx [global_options] pi sessions [list | new [--name <name>] | ensure [--name <name>] | close [name]]
```

Built-in command mapping: `pi -> npx --package=pi-acp -- pi-acp`

### `openclaw`

```bash
acpx [global_options] openclaw [prompt_options] [prompt_text...]
acpx [global_options] openclaw prompt [prompt_options] [prompt_text...]
acpx [global_options] openclaw exec [prompt_text...]
acpx [global_options] openclaw sessions [list | new [--name <name>] | ensure [--name <name>] | close [name]]
```

Built-in command mapping: `openclaw -> openclaw acp`

For source builds, see the [OpenClaw checkout override](custom-agents.md#openclaw-checkout).

### `codex`

```bash
acpx [global_options] codex [prompt_options] [prompt_text...]
acpx [global_options] codex prompt [prompt_options] [prompt_text...]
acpx [global_options] codex exec [prompt_text...]
acpx [global_options] codex sessions [list | new [--name <name>] | ensure [--name <name>] | close [name]]
```

Built-in command mapping: `codex -> npx -y --package=@agentclientprotocol/codex-acp -- codex-acp`

### `claude`

```bash
acpx [global_options] claude [prompt_options] [prompt_text...]
acpx [global_options] claude prompt [prompt_options] [prompt_text...]
acpx [global_options] claude exec [prompt_text...]
acpx [global_options] claude sessions [list | new [--name <name>] | ensure [--name <name>] | close [name]]
```

Built-in command mapping: `claude -> npx -y --package=@agentclientprotocol/claude-agent-acp -- claude-agent-acp`

Additional built-in agent docs live in [the Agents page](agents.md).

### Custom positional agents

Unknown agent names are treated as raw commands:

```bash
acpx [global_options] my-agent [prompt_options] [prompt_text...]
acpx [global_options] my-agent exec [prompt_text...]
acpx [global_options] my-agent sessions
```

## `prompt` subcommand (explicit)

Persistent-session prompt command:

```bash
acpx [global_options] <agent> prompt [prompt_options] [prompt_text...]
acpx [global_options] prompt [prompt_options] [prompt_text...]
```

Behavior:

- Finds existing session for scope key `(agentCommand, cwd, name?)`
- Does not auto-create sessions; missing scope exits with code `4` and guidance to run `sessions new`
- Sends prompt on resumed/new session
- If another prompt is already running for that session, submits to the running queue owner instead of starting a second ACP subprocess
- By default waits for queued prompt completion; `--no-wait` returns after queue acknowledgement
- Updates session metadata after completion

The agent command itself also has an implicit prompt form:

```bash
acpx [global_options] <agent> [prompt_options] [prompt_text...]
acpx [global_options] [prompt_text...]   # defaults to codex
```

## `exec` subcommand

One-shot prompt (no saved session):

```bash
acpx [global_options] <agent> exec [prompt_options] [prompt_text...]
acpx [global_options] exec [prompt_options] [prompt_text...]   # defaults to codex
```

Behavior:

- Creates temporary ACP session
- Applies `--model`, then each repeatable `--config-option <key=value>`, before prompting
- Uses the temporary session's latest catalog update received during creation for startup selections, including removal of model support
- Sends prompt once
- Does not write/use a saved session record
- Supports prompt text from args, stdin, `--file <path>`, and `--file -`
- Stops without prompting if the adapter rejects a requested config option

```bash
acpx --model gpt-5.4 codex exec \
  --config-option reasoning_effort=high \
  'review this checkout'
```

## `compare` subcommand

One-shot prompt against multiple agents:

```bash
acpx [global_options] compare <agent>... '<prompt_text>'
acpx [global_options] compare <agent>... --file <path>
acpx [global_options] compare <agent>... -- prompt words after the delimiter
```

Behavior:

- Runs each agent with the same temporary `exec`-style ACP session.
- Uses the same global execution controls as `exec`, including `--cwd`, `--timeout`, permission flags, `--policy`, auth, terminal advertising, retries, model/system options, and `--format`.
- `--format text` prints one summary table row per agent.
- `--format json` or command-local `--json` prints a `CompareRow[]` summary payload.
- `--format quiet` prints `<agent>\t<status>` per row.
- Agents run serially in the requested workspace. The command does not create saved sessions or separate compare transcript directories. Use `--format json` when you need a machine-readable artifact.

`CompareRow.status` is `ok`, `cancelled`, `permission_denied`, or `error`.

## `cancel` command

```bash
acpx [global_options] <agent> cancel [-s <name>]
acpx [global_options] cancel [-s <name>]   # defaults to codex
```

Behavior:

- Sends cooperative `session/cancel` through queue-owner IPC when a prompt is running.
- If no prompt is running, prints `nothing to cancel` and exits success.

## `steer` command

```bash
acpx [global_options] <agent> steer [-s <name>] [text...]
acpx [global_options] steer [-s <name>] [text...]   # defaults to codex
```

Behavior:

- Sends `_session/steering` through queue-owner IPC to add text to the running turn, for agents advertising `_meta.steering.supported`.
- Exits `1` without sending anything when the agent does not advertise steering (`ACP_STEERING_UNSUPPORTED`) or no turn is running (`ACP_TURN_NOT_ACTIVE`). It never queues a prompt; see [Session control](session-control.md#steer).

## `set-mode` command

```bash
acpx [global_options] <agent> set-mode <mode> [-s <name>]
acpx [global_options] set-mode <mode> [-s <name>]   # defaults to codex
```

Behavior:

- Calls ACP `session/set_mode`.
- `<mode>` values are adapter-defined (not globally standardized across all ACP adapters).
- Unsupported mode ids are rejected by the adapter (often as `Invalid params`).
- Routes through queue-owner IPC when an owner is active.
- Falls back to a direct client reconnect when no owner is running.
- When fresh fallback is allowed, replaces the previous saved mode without replaying it; other saved settings restore first. A rejected replacement keeps the previous mode preference.
- Prompt reconnect uses model metadata received while restoring a saved mode, including changed model controls and removed model support.
- A loaded or resumed session that reports a different current mode gets the chosen mode back before the next prompt, unless the agent reported switching away from it itself.

## `set` command

```bash
acpx [global_options] <agent> set <key> <value> [-s <name>]
acpx [global_options] set <key> <value> [-s <name>]   # defaults to codex
```

Behavior:

- Calls ACP `session/set_config_option`.
- Routes through queue-owner IPC when an owner is active.
- Falls back to a direct client reconnect when no owner is running.
- **`set model <id>`**: Uses the advertised model config option through `session/set_config_option`; adapters that explicitly advertise legacy `models` metadata use `session/set_model`.
- A config key named `mode` keeps config-option transport; use `set-mode` for the separate legacy mode control.
- Saves accepted values for existing config selections, including reasoning effort adjusted or removed by a model switch; does not pin unselected defaults. An acknowledgement that omits the option catalog retains the advertised options and the accepted value; an explicit empty catalog removes those options.
- Restores saved model and config selections after reconnect, before the next prompt; already loaded sessions are reused without replay. Prompts without `--model` retain the current selection, including changes made through `set model`.

## `sessions` subcommand

```bash
acpx [global_options] <agent> sessions
acpx [global_options] <agent> sessions list
acpx [global_options] <agent> sessions list [--cursor <cursor>] [--filter-cwd <dir>] [--local]
acpx [global_options] <agent> sessions new
acpx [global_options] <agent> sessions new --name <name>
acpx [global_options] <agent> sessions ensure
acpx [global_options] <agent> sessions ensure --name <name>
acpx [global_options] <agent> sessions close
acpx [global_options] <agent> sessions close <name>
acpx [global_options] <agent> sessions show
acpx [global_options] <agent> sessions show <name>
acpx [global_options] <agent> sessions history
acpx [global_options] <agent> sessions history <name> [--limit <count>]
acpx [global_options] <agent> sessions watch [-s <name>] [--cursor <cursor>]
acpx [global_options] <agent> sessions export [name] --output <path> [--cwd <dir>]
acpx [global_options] <agent> sessions import <archive> [--name <name>] [--cwd <dir>]
acpx [global_options] <agent> sessions prune [--dry-run] [--before <date> | --older-than <days>] [--include-history]

acpx [global_options] sessions ...   # defaults to codex
```

Behavior:

- `sessions` and `sessions list` are equivalent
- `--local`, `--filter-cwd`, and the list `--cursor` may appear on `sessions` or `list`; explicit `list` values win. Combining `--local` with a cursor is rejected across either placement.
- list uses ACP `session/list` when the agent advertises
  `sessionCapabilities.list`, returning agent-native `SessionInfo` metadata and
  `nextCursor` in JSON output
- `sessions list --cursor <cursor>` fetches an agent-side page from an ACP
  cursor returned by a prior list response
- `sessions list --filter-cwd <dir>` filters agent sessions and saved records by directory. Relative values resolve against global `--cwd`. Other session commands reject `--filter-cwd`.
- If the CLI cannot spawn the agent process, list uses saved records and keeps the directory filter. With `--cursor` it exits with code 1 because only the agent can fetch a page. If the process starts and then exits during initialization, the CLI reports the startup error.
- `sessions list --local` reads saved acpx records for selected `agentCommand`
  instead of contacting the agent
- when the agent does not support `session/list`, list falls back to local saved
  records unless agent-side list filters were requested
- `sessions new` creates a fresh cwd-scoped default session; a failed creation leaves the previous session open
- `sessions new --name <name>` creates a fresh named session for cwd
- creating a fresh session soft-closes the previous open session in that scope (if present). With `--verbose`, `new` reports this replacement only when it closes a different record.
- When `--resume-session <id>` selects an existing local record for the same resolved command, `sessions new` and a creating `sessions ensure` retire that record's owner before loading its associated ACP session, including changes to cwd or name. A successful resume reopens the same record; a failed resume leaves it closed. Resuming a provider session without a matching local record creates a new independent local ID.
- text and quiet output print the local `acpxRecordId`; JSON output also includes
  `acpxSessionId` and, when the adapter exposes one, `agentSessionId`
- `sessions ensure` returns the nearest matching active session or creates one for cwd
- `sessions ensure --name <name>` does the same for named sessions
- `sessions close` soft-closes the current cwd default session
- `sessions close <name>` soft-closes current cwd named session
- `sessions show [name]` displays stored session metadata
- `sessions history [name]` displays stored turn history previews (default 20, configurable with `--limit`); images use compact labels with their MIME type when available, without printing encoded image data
- `sessions watch [-s <name>] [--cursor <cursor>]` replays retained events and follows new ones without affecting the active turn; see [Watching sessions](session-watch.md)
- `new`, `ensure`, `close`, `show`, `history`, `read`, `watch` and `export` inherit the agent's `-s`/`--session` selection unless they are given their own name.
- The watch journal cursor comes only from `watch --cursor`, independently of the list pagination cursor on `sessions`. Commands other than list and watch reject a parent `--cursor`.
- `sessions export [name] --output <path>` writes a portable JSON archive with session state and event history; `--cwd <dir>` selects a different source cwd relative to global `--cwd`
- Export refuses active sessions or a session checkpoint that changes during history capture, leaving any existing output file untouched; close the source session and retry
- `sessions import <archive>` writes a fresh local record from a portable archive, reopens it as idle, keeps the provider session id, and clears source-machine process metadata
- Imported sessions must resume that provider session; if the destination agent cannot load it, prompts fail clearly instead of starting an empty conversation
- `sessions import --name <name>` and `--cwd <dir>` override the imported destination scope; import fails instead of creating a duplicate when an active session already exists for that `(agent, cwd, name)` scope or when another local record already uses the same provider session id
- Concurrent imports into the same local store wait for one another and recheck these collisions before publishing
- Imports and CLI/shared session ensures coordinate for the same exact scope: ensure reuses an import that publishes first, while import rejects a scope created by ensure first
- `sessions prune --dry-run` previews closed sessions that can be deleted
- `sessions prune` verifies the saved closed status and selected agent before deleting a record; add `--include-history` to delete only that session's active and rotated event files
- `sessions prune` covers all directories and names for the selected agent. Choose at most one of `--before <date>` and `--older-than <days>` to filter by close time, falling back to last-used time for older records. Combining the two or passing a parent `-s` / `--session` exits with code 2 before deletion.
- close errors if the target session does not exist

## `status` command

```bash
acpx [global_options] <agent> status
acpx [global_options] <agent> status -s <name>
acpx [global_options] <agent> status --all
acpx [global_options] status
acpx [global_options] status -s <name>
acpx [global_options] status --all
```

Shows local process status for the cwd-scoped session:

- `running`, `idle`, `dead`, or `no-session`
- session id, agent command, live queue-owner pid when available
- time since the most recent agent process launch, when the queue owner is running
- last prompt timestamp
- last known exit code/signal when dead

The displayed `pid` identifies the queue owner, while `uptime` uses the most
recent agent process start time. Uptime can keep advancing after that agent
exits and resets when a replacement starts, even if the queue-owner PID stays
the same. It uses wall-clock time, rounded down to whole seconds.

`idle` means the persistent session is saved and resumable, but no queue owner is
currently running. The next prompt starts a queue owner and reconnects the
session.

Status checks are local and PID-based (`kill(pid, 0)` semantics). Cached session
PIDs are not reported unless a live queue-owner lease ties them to the session.

`status --all` prints that same status for every open saved session of the
selected agent, including other directories and names. Closed records are
omitted. With no open records it prints the same `no-session` result as a
single status check. When sessions are open, `--format json` uses
`action: "status_list"` and a `sessions` array of the single-session
snapshots. `--format quiet` prints `<acpxRecordId>\t<status>` on each line,
newest `lastUsedAt` first. `--all` cannot be combined with `-s` or
`--session`.

## `config` command

```bash
acpx [global_options] config show
acpx [global_options] config init
```

- `config show` prints the resolved config from global + project files.
- `config init` writes a default global config template if missing.

Config files:

- global: `~/.acpx/config.json`
- project: `<cwd>/.acpxrc.json` (merged on top of global)

Missing global and project files are skipped. If a path points to a directory, the error identifies the input and its path, for example `Config file is not a file: <path>`. The same applies to `--mcp-config`, `--permission-policy` and `sessions import`.

Supported keys:

```json
{
  "defaultAgent": "codex",
  "defaultPermissions": "approve-all",
  "nonInteractivePermissions": "deny",
  "authPolicy": "skip",
  "ttl": 300,
  "timeout": null,
  "format": "text",
  "agents": {
    "my-custom": { "argv": ["./bin/my-acp-server", "acp"] }
  },
  "auth": {
    "my_auth_method_id": "credential-value"
  }
}
```

CLI flags always override config values.

Custom agents should use structured `agents.<name>.argv`, which is required on Windows. Legacy
`command` plus `args` entries migrate when `command` is an unquoted executable with no whitespace.
Raw command strings, including `--agent`, are supported only on Unix.

For ACP `authenticate` handshakes, use either config `auth` entries or explicit
`ACPX_AUTH_<METHOD_ID>` environment variables such as `ACPX_AUTH_OPENAI_API_KEY`.
Ambient provider env vars such as `OPENAI_API_KEY` are still passed through to
child agents, but they do not trigger ACP auth-method selection on their own.

## `--agent` escape hatch

`--agent <command>` sets a raw adapter command explicitly on Unix. On Windows, define a named
agent with `agents.<name>.argv` so executable and argument boundaries remain unambiguous.

Examples:

```bash
acpx --agent ./my-custom-acp-server 'do something'
acpx --agent 'node ./scripts/acp-dev-server.mjs --mode ci' exec 'summarize changes'
```

Rules:

- Do not combine positional agent and `--agent` in one command.
- The resolved command string becomes the session scope key (`agentCommand`).
- Invalid empty command or unterminated quoting in `--agent` is a usage error.
- An explicitly empty or whitespace-only `--agent` is rejected before prompt input or adapter startup; omit the flag to use the configured default.

## Session behavior and scoping

Session records are stored in:

```text
~/.acpx/sessions/*.json
```

On POSIX systems, session records are written with mode
`0600`, and their session directory uses `0700`. Each write reapplies these
private permissions, including when replacing an older, more permissive file.
The embedded runtime's `createFileSessionStore()` uses the same policy. This is
storage hardening; it does not isolate agents running under the same OS user.
Operator-managed session-directory symlinks remain supported; permissions apply
to their target directory. Windows access remains governed by the directory's ACLs.

### Auto-resume

For prompt commands:

1. Detect the nearest git root by checking for a `.git` directory or file while walking up from `absoluteCwd`, including worktrees and submodules.
2. If a git root is found, walk from `absoluteCwd` up to that git root (inclusive).
3. If no git root exists, only check exact `absoluteCwd` (no parent-directory walk).
4. At each checked directory, find the first active (non-closed) session matching `(agentCommand, dir, optionalName)`.
5. If found, use that session record for prompt queueing and resume attempts.
6. If not found, exit with code `4` and print guidance to create one via `sessions new`.

Use `sessions new [--name <name>]` when you explicitly want a fresh scoped session.
Use `sessions ensure [--name <name>]` when you want idempotent "get-or-create" behavior.

If a saved session PID is dead, `acpx` respawns the agent, tries `session/resume` when advertised or `session/load` otherwise, and applies the [reconnect policy](session-control.md). Explicit resumes stay strict. A failed reconnect does not always start a new conversation.

### Prompt queueing

When a prompt is already in flight for a session, `acpx` uses a per-session queue owner process:

1. owner process keeps the active turn running
2. other `acpx` invocations enqueue prompts through local IPC
3. owner drains queued prompts one-by-one after each completed turn
4. after the queue drains, owner waits for new work up to TTL (`--ttl`, default 300s)
5. submitter either blocks until completion (default) or exits immediately with `--no-wait`
6. foreground `Ctrl+C` cancels only that invocation's request: it removes a pending request or sends `session/cancel` for its active turn, without killing the shared owner (see [Session control](session-control.md))

Slow submitters retain ordered live output in a temporary disk spool instead of
an unbounded socket buffer. Each observer can retain up to 64 MiB of unread spool
data; one queue owner allows at most 256 MiB of spool file extent, 64 open
spools, and 64 observers with pending output, including completed responses whose last
chunk is still buffered by the socket. Consumed disk space is reused.
These are backlog limits, not limits on the total output of a progressing turn.
The current serialized message still requires memory proportional to its size.

Waiting clients assemble each owner response as a complete JSON line without an
additional response-size ceiling. Client memory grows with the current response
and its parsed data, including an unfinished line from a broken owner. Older
clients retain their previous receive-buffer limit. Owner backlog limits still
apply: even one large response can disconnect its observer if its remaining
bytes cannot fit the available spool capacity.

Spill and replay use bounded synchronous file operations. A full spool, exhausted
owner budget, or storage failure disconnects that observer with a nonretryable
unknown-outcome error. The admitted prompt continues and is not automatically
replayed or cancelled. Use `sessions watch` or `sessions history` to inspect the
recorded outcome before submitting again. When all output slots are occupied,
new prompt and control responses are disconnected before queuing their bytes;
their commands may still execute. Spools are unlinked before receiving
payload and are discarded on disconnect or owner exit; they do not provide
transport replay after a crash. macOS and Linux still disconnect readers that
make no socket progress for one second. Windows preserves paused named-pipe
readers within the storage limits because partial write progress is opaque.

Queue-owner records remain private across heartbeat updates. Shutdown finishes
pending record updates and closes the IPC server before releasing ownership.
On macOS and Linux, repeated stop signals keep the same graceful shutdown in
progress until cleanup and lease release finish.
Current clients serialize lease publication, heartbeat updates, and cleanup across
processes, so stale recovery cannot remove a replacement owner's files. Recovery
rechecks the owner's generation and recorded OS birth identity before each
termination signal. A confirmed exit or a different birth identity permits
cleanup of that generation's abandoned files without signaling a replacement
process. Linux uses raw process start ticks, boot identity, and the observer's PID
and time namespaces, so wall-clock changes do not change process identity. Other
POSIX birth timestamps have one-second precision. Process queries and signals
are separate OS operations.

Healthy owners from older versions remain usable through IPC. Explicit close
requests their normal shutdown and waits for exit. A live owner without a
verifiable birth identity is never forcibly terminated: recovery preserves its
lease and reports `QUEUE_OWNER_IDENTITY_UNVERIFIED`. Restore local process-query
access and retry, or let the owner finish its normal shutdown or idle expiry.
Missing identity data also preserves a live owner's lease; confirmed local
process exit still permits cleanup of older records. Incompatible identity kinds,
unknown process scope, and another namespace in the same boot preserve custody,
even when the numeric PID does not exist locally.

An invalid descendant-retirement receipt also preserves its owner's
lease and reports `QUEUE_OWNER_RETIREMENT_INCOMPLETE`. This includes receipt data
that cannot be sized safely; recovery does not treat it as an absent owner.

Abandoned incomplete reservations remain recoverable after the stale-owner window;
ambiguous mutation guards are preserved instead of being removed by age. Guard
cleanup errors remain retryable on the next status or ownership operation. A live
owner stops accepting work and shuts down normally if its guard cleanup fails.
The exclusion guarantee requires current clients in the same machine's local
PID and time namespaces; do not share the queue home across hosts or namespaces. Older
clients that bypass the guard do not participate.

If an ambiguous `.acpx/queues/<queue-key>.lock.guard` file or its `.reclaim`
directory prevents recovery, first stop all acpx commands, queue owners, and
embedding hosts using that home directory, and prevent them from restarting.
Only after establishing exclusive access may an operator remove the affected
guard and reclamation directory. Leave the lease and socket for normal recovery,
then retry status or the intended command. File age alone does not establish that
cleanup is safe; if exclusive access cannot be established, preserve the files.

### Soft-close behavior

- soft-closed sessions remain on disk with `closed: true` and `closedAt`
- auto-resume ignores closed sessions during scope lookup
- closed sessions still keep full record data and can be resumed explicitly via record id/session load flows
- session records also keep lightweight turn history previews used by `sessions history`

### Named sessions

`-s, --session <name>` adds `name` into the scope key so multiple parallel conversations can coexist in the same repo and agent command.

### CWD scoping

`--cwd` sets the starting point for directory-walk routing (bounded by git root) and the exact scope directory when creating sessions via `sessions new`.

## Output formats

`--format` controls output mode:

- `text` (default): human-readable stream
- `json`: raw ACP NDJSON stream for automation
- `quiet`: assistant text on stdout; failed prompts emit one structured `[acpx] error:` line on stderr
- `--format json --json-strict`: same ACP NDJSON stream, with non-JSON stderr output suppressed

### Prompt/exec output behavior

- `text`: assistant text, tool status blocks, client-operation logs, plan updates, and `[done] <reason>`
- `json`: one raw ACP JSON-RPC message per line, plus JSON-RPC responses for local CLI errors
- `quiet`: concatenated assistant text on stdout; failed prompts emit one structured `[acpx] error:` line on stderr

For failed prompts, text and quiet output prefer the adapter's nonempty error
`data.details` or `data.message` over the generic protocol error message. Text
output also suggests checking provider quota when the error reports a usage limit.
JSON output preserves the original ACP error payload.

When `--suppress-reads` is enabled:

- `text`: read-like tool outputs render as `[read output suppressed]`
- `json`: ACP `fs/read_text_file` responses and read-like tool-call outputs replace raw file contents with `[read output suppressed]`
- `quiet`: unchanged, because quiet mode only prints assistant text

ACP message examples:

```json
{"jsonrpc":"2.0","id":"req-1","method":"session/prompt","params":{"sessionId":"019c...","prompt":[{"type":"text","text":"hi"}]}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"019c...","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello"}}}}
{"jsonrpc":"2.0","id":"req-1","result":{"stopReason":"end_turn"}}
```

Hard rule for the ACP stream:

- no acpx-specific event envelope,
- no synthetic `type`/`stream` wrapper fields,
- no ACP payload key renaming.

### Command-specific JSON shapes

With `--format json`, `prompt` and `exec` emit raw ACP JSON-RPC messages. Controls such as `cancel`, `steer`, `set-mode`, and `set`, and queries such as `sessions list`, `show`, and `history`, emit command-specific JSON result documents. A command contacting an adapter does not by itself determine its output shape.

### Sessions/query command output behavior

- Agent-side `sessions list` with `text`: tab-separated `sessionId`, `title`, `cwd`, `updatedAt`, and metadata; a next cursor is printed when supplied.
- Agent-side `sessions list` with `json`: one object with `source: "agent"` and `sessions`, plus optional `_meta`, `cursor`, `cwd`, and `nextCursor`. Entries use the adapter's `sessionId`.
- Agent-side `sessions list` with `quiet`: one adapter session id per line.
- Local `sessions list --local`, or a local fallback, with `text`: tab-separated local id, name, cwd, and last-used time.
- Local listing with `json`: one array of full local session records.
- Local listing with `quiet`: one local record id per line. Closed local records have a `[closed]` marker in text and quiet output.
- `sessions show` with `text`: key/value metadata dump
- `sessions show` with `json`: full session record object
- `sessions history` with `text`: tab-separated `timestamp role textPreview` entries
- `sessions history` with `json`: object containing `id`, `sessionId`, `limit`, `count`, and `entries`
- `sessions export` with `text`: output path summary
- `sessions export` with `json`: object containing `action` and `output`
- `sessions export` with `quiet`: output path
- `sessions import` with `text`: imported record id and cwd summary
- `sessions import` with `json`: object containing `action`, `record_id`, and `cwd`
- `sessions import` with `quiet`: imported record id
- `sessions prune` with `text`: summary plus pruned ids and close/last-used time
- `sessions prune` with `json`: object containing `action`, `dryRun`, `count`, `bytesFreed`, and `pruned`
- `sessions prune` with `quiet`: one pruned session id per line
- `status` with `text`: key/value process status lines

## Permission modes

Choose exactly one mode:

- `--approve-all`: approve tool permission requests not resolved by a per-tool policy
- `--approve-reads`: approve remaining read/search requests and prompt for other tools (default)
- `--deny-all`: deny tool permission requests not resolved by a per-tool policy

Prompting behavior in `--approve-reads`:

- interactive TTY: asks `Allow <tool>? (y/N)` for non-read/search requests
- non-interactive (no TTY): non-read/search requests are not approved

Non-interactive prompt policy:

- `--non-interactive-permissions deny`: deny non-read/search prompts when no TTY (default)
- `--non-interactive-permissions fail`: fail with `PERMISSION_PROMPT_UNAVAILABLE`

Per-tool policy:

- `--permission-policy <json-or-file>` or `--policy <json-or-file>` matches ACP permission requests by tool kind, title head, title, or raw input tool/name.
- `autoDeny` wins over `autoApprove`, which wins over `escalate`; unmatched requests use `defaultAction` when set, otherwise the selected permission mode.
- Non-interactive escalations deny the current request. Text mode prints a `[permission]` notice; JSON mode keeps raw ACP NDJSON and includes escalation details, including tool input when supplied by the agent, on the `session/request_permission` response at `_meta.acpx.permissionEscalation`.

## Exit codes

| Code  | Meaning                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------- |
| `0`   | Success                                                                                                 |
| `1`   | Agent/protocol/runtime error                                                                            |
| `2`   | CLI usage error                                                                                         |
| `3`   | Timeout                                                                                                 |
| `4`   | No session found (prompt requires an explicit `sessions new`)                                           |
| `5`   | Permission denied in this turn (permission requested, none approved, and at least one denied/cancelled) |
| `130` | Interrupted (`SIGINT`/`SIGTERM`)                                                                        |

## Environment variables

`ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1` makes built-in `claude` sessions include
Claude Code user settings. By default, they load only project and local settings
to avoid globally enabled channel or daemon plugins interfering with spawned ACP
sessions.

`ACPX_PERF_METRICS_FILE` enables optional NDJSON performance capture, including
command arguments. On POSIX, capture files use `0600`; existing parent directory
permissions are preserved. Symbolic links, hardlinked files, and special files such
as FIFOs are skipped. Capture failures leave the command's exit status unchanged.

Related runtime behavior:

- session storage path is derived from OS home directory (`~/.acpx/sessions`)
- child processes inherit the current environment by default
- Windows shell commands keep stdout and stderr available through `terminal/output`. Terminal kill and release requests fail if process cleanup cannot finish after escalation. The terminal remains available for a cleanup retry; restore a working `taskkill` command before retrying.
- ACP `terminal/create` honors agent `outputByteLimit`; `0` stores nothing and the default when omitted is 64 KiB. Hosts can opt into an additional per-terminal retention ceiling with `ACPX_TERMINAL_MAX_OUTPUT_BYTES` (for example, `16777216` for 16 MiB). Unset, empty, or zero disables only the host ceiling, preserving the agent limit and default. Positive values must be safe integers. The smaller limit applies to combined stdout and stderr, retaining the newest UTF-8 output and reporting `truncated: true` when exceeded. Truncation drops an incomplete leading code point across writes; the retained output can be empty if no complete code point fits. This bounds retained output per terminal, not total process memory. Each ACP client snapshots the setting at construction; restart warm queue owners to change it.
- An ACP `terminal/create` whose command or `cwd` does not exist fails with the spawn error's `ENOENT` code; when acpx can tell which piece is missing, the error message names it: the working directory, the executable path, or a command that is not on the child `PATH`. A `cwd` that is a regular file fails with `ENOTDIR` and the same working-directory message.

## Practical examples

```bash
# Review a PR in a dedicated named session
acpx --cwd ~/repos/shop codex sessions new --name pr-842
acpx --cwd ~/repos/shop codex -s pr-842 \
  'Review PR #842, list risks, and propose a minimal patch'

# Continue that same PR review later
acpx --cwd ~/repos/shop codex -s pr-842 \
  'Now draft commit message and rollout checklist'

# Parallel workstreams in one repo
acpx codex sessions new --name backend
acpx codex sessions new --name docs
acpx codex -s backend 'fix checkout timeout'
acpx codex -s docs 'document payment retry behavior'

# Manage sessions
acpx codex sessions
acpx codex sessions new --name docs
acpx codex sessions show docs
acpx codex sessions history docs --limit 10
acpx codex sessions close docs
acpx codex status

# Prompt from file/stdin
echo 'triage failing tests' | acpx codex
acpx codex --file prompt.md
acpx codex --file - 'also check lint warnings'

# Config inspection
acpx config show
acpx config init

# JSON automation pipeline
acpx --format json codex exec 'review latest diff for security issues' \
  | jq -r 'select(.method=="session/update") | .params.update
           | select(.sessionUpdate=="tool_call" or .sessionUpdate=="tool_call_update")
           | [(.status // "-"), (.title // "-")] | @tsv'

# One-shot ask with no saved context
acpx claude exec 'summarize src/session.ts in 5 bullets'
```

### Queue request size

`ACPX_QUEUE_MAX_REQUEST_BYTES` optionally bounds a queue owner's incoming request
lines in UTF-8 bytes, excluding the newline. Unset, empty, or zero keeps the
existing unlimited request size. Positive values must be safe integers.
Clients with the same setting reject oversized submissions with
`QUEUE_REQUEST_TOO_LARGE` before opening a socket. Owners disconnect a raw peer
that exceeds the cap, including incomplete lines, while continuing to serve
other clients. Responses use the separate [queue output policy](#prompt-queueing).

An owner keeps the setting with which it starts; setting the variable does not
reconfigure an already-running owner. Request JSON can be larger than the prompt
file because it carries both structured content and display text.
