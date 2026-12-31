# Changelog

<!-- markdownlint-disable MD024 -->

Repo: https://github.com/openclaw/acpx

## Unreleased

### Changes

- Embedded hosts can recognize standalone Antigravity notices and read quota reset times without changing the turn result. Thanks @vincentkoc.
- Embedded hosts can locate fragmented Antigravity notices after tool calls without mistaking quoted examples for standalone warnings. Thanks @vincentkoc.

## 0.28.0 - 2026-12-31

**Highlights:** Embedded hosts can safely prepare a fresh session after the current native session goes idle, explicit resume preserves saved settings and history, and ACPX adds more named agent launchers.

### Changes

- Embedded hosts can prepare a fresh session only when the expected native session is still current and has no unfinished work.
- Launch Auggie, CodeBuddy, and Crush by name from ACPX.
- Launch Cline and Oh My Pi by name with `acpx cline` and `acpx omp`.
- Launch Amp, IBM Bob, Deep Agents Code, and GitLab Duo by name.
- Launch DimCode, Dirac, GLM Agent, Minion Code, Nova, and siGit Code by name.
- Launch BLACKBOX AI, Command Code, Empryo, gptme, and Hermes Agent by name.
- Select the JavaScript Deep Agents adapter and the npm Kimi Code CLI by name.
- Launch Autohand Code, Cortex Code, Corust Agent, Crow CLI, Harn, Kimchi, Muse Code, Stakpak, and VT Code by name. If a new built-in shares the command of a profile that sets its own environment, configure the built-in with the same command and environment to keep using existing sessions.

### Fixes

- Keep saved model and configuration selections and local history when explicitly resuming an existing ACPX session. Thanks @vincentkoc.
- Report permission-denied turns as structured errors in JSON output while preserving the adapter response.
- Preserve saved sessions and display the adapter error when a reload returns `-32001`.
- Restore a saved provider before validating the saved model against its catalog when reconnecting.
- Development: lint the Auto Review forwarding guide on pull requests that only edit that guide, without running the ACPX test matrix.
- CLI: when an agent rejects a saved mode or model, text output names the selection and shows how to replace it in the same session. Thanks @KrasimirKralev.
- CLI: `sessions list` keeps `--filter-cwd` on saved records and exits with code 1 for `--cursor` if the agent process cannot be spawned. Verbose `sessions new` no longer reports a replacement when resuming the same record. Thanks @SebTardif.
- CLI: reject misplaced session list filters before commands such as `show`, `close` or `prune` can target unintended records. Prune also rejects a parent `-s` and conflicting age filters.

## 0.27.4 - 2026-12-23

**Highlights:** `acpx codex -s <name> sessions close` now closes the named session and leaves the default session running. Codex reports provider failures, health checks respect timeouts, and OpenCode skips empty `PATH` entries that could run a program from the current directory.

### Before you update

If you installed or pinned the Codex adapter yourself, **update `@agentclientprotocol/codex-acp` to 2.16.0 or later**. The built-in npm fallback requests a compatible version automatically. Before upgrading offline, cache a 2.x release at or above 2.16.0 or install it locally.

Scripts should handle exit code `1` for provider failures such as overload or an unknown model. These failures previously looked like success.

Existing sessions need no migration. If you validate session files against a strict schema, allow the optional `acpx.pending_codex_speed` field. It keeps a saved speed choice until the adapter can apply it.

### Fixes

- CLI: honor `-s` before `sessions` so closing or replacing a named session leaves the default session running. A name on the subcommand still wins. Thanks @ksuvar.
- Codex: the built-in npm fallback now reports provider failures such as overload and unavailable models as errors. Previous launch commands and saved speed choices keep working with the new Speed selector. Update separately installed adapters too. Thanks @odrobnik and @BassemZouari.
- Embedded runtime: `doctor()` and `probeAvailability()` now honor a positive `timeoutMs` and stop agents that never finish initialization. Thanks @Shizoqua.
- OpenCode: ignore empty POSIX `PATH` entries when locating the installed CLI or its npm launcher, including during built-in CLI inspection. Thanks @SebTardif.
- Embedded runtime: preserve session history and the last request ID when the client rejects a steer before sending it. Thanks @SebTardif.
- CLI: show token counts in `compare` when an agent reports usage in the final prompt response. Thanks @ksuvar.
- Embedded runtime: failed turns now include the ACP error code, message and selected diagnostic text so hosts can explain a generic prompt failure. Thanks @taras.
- CLI: name the path when a config file, permission policy or session archive points to a directory. Thanks @KrasimirKralev.
- Embedded runtime: allow hosts that load modules by URL to start a turn without a local `package.json` lookup. Thanks @taras.

## 0.27.3 - 2026-12-23

**Highlights:** Imported sessions use this machine's agent settings, exports omit per-session environment values set by the embedding host, and older Antigravity servers receive one prompt at a time.

### Fixes

- Sessions: `sessions import` now always uses the destination's agent arguments and environment instead of values saved in the archive. Model, mode, and other session preferences still carry over.
- Sessions: `sessions export` leaves out per-session environment values set by the embedding host.
- Embedded runtime: stop sending overlapping prompts to older Antigravity servers that can mix connection errors into replies. Thanks @sguram and @Apartman36.
- Sessions: let `set-mode` replace a retired mode immediately after a prompt fails, even while the queue owner is still running. Thanks @KrasimirKralev.
- Embedded runtime: preserve surrounding whitespace in message IDs so hosts can distinguish replies and thoughts with different IDs. Thanks @Shizoqua.

## 0.27.2 - 2026-12-22

**Highlights:** Embedded turns no longer pick up another session's messages, tool call IDs reach hosts unchanged, and `sessions prune` rejects impossible dates.

### Changes

- Development: use the small AWS Crabbox class and automatic root disk sizing for routine checks. Thanks @vincentkoc.

- Reduce copying when `sessions watch` reads large events or waits for a partial message to finish. Thanks @vincentkoc.

### Fixes

- Embedded runtime: preserve whitespace in tool call IDs so hosts can match updates to the correct call. Thanks @taras and @NekoCCN.
- Reject impossible `sessions prune --before` dates before they can delete sessions or history past the intended cutoff. Thanks @rome-xi.
- Report a process helper timeout even when the runtime has already released the child handle, so cleanup cannot crash the host or leave it waiting. Thanks @taras.
- Embedded runtime: ignore updates that an agent sends for a different session, so they no longer appear in the current turn or its saved state. Thanks @vincentkoc.

## 0.27.1 - 2026-12-18

**Highlights:** acpx downloads are smaller, streaming terminal output requires less copying, and large queued prompts use less CPU.

### Changes

- Shrink the npm download by omitting source maps from the default build. Use `pnpm run build --sourcemap` for local JavaScript debugging. Thanks @vincentkoc.
- Reduce copying when a terminal streams many small chunks of output. The byte limit and UTF-8 truncation behavior stay the same. Thanks @vincentkoc.
- Spend less CPU receiving large queued prompts by scanning each socket fragment once. Configured limits still count UTF-8 bytes before trimming. Thanks @vincentkoc.

## 0.27.0 - 2026-12-16

**Highlights:** Newly bound ACP sessions can recover their first turn, the CLI can steer a running turn, and embedded hosts can launch agent processes themselves.

### Changes

- Embedded runtime: hosts can supply a local process launcher for ACP agents, compatibility probes, and terminals without changing standalone launches. Thanks @alexph-dev.
- CLI: add `acpx <agent> steer [-s <name>] "text"`, which adds text to the running turn through the queue owner for agents advertising `_session/steering`, and exits `1` without sending anything for other agents or when no turn is running.
- Pi: update the built-in pi-acp adapter. `acpx pi steer` now adds text to a running pi turn, a turn whose provider request fails exits with that error instead of a successful `end_turn`, and thinking levels list only what the selected model supports. Sessions saved under the previous default command keep working. The adapter needs a current `pi` on `PATH`; update `pi` if `acpx pi` fails to start.
- Embedded runtime: ACP types in the `acpx/runtime` API (such as `InitializeResponse`, `SessionNotification` and `ToolCallContent`) now come from `@agentclientprotocol/sdk` 2.x (`@agentclientprotocol/sdk/unstable`, the full ACP v1 schema). Hosts that type their own values against these should import from `@agentclientprotocol/sdk/unstable` 2.x; the 2.x root entrypoint exposes only the stable schema, and its narrower unions may not match. The ACP wire protocol is unchanged.
- Mux: update the built-in mux adapter. Mux is now published as Xum behind the same `mux` package and command; on first start it moves `~/.mux` to `~/.xum`, and sessions saved by earlier mux releases still load. New sessions default to the newer Claude model and the `low` thinking level. Sessions saved under the previous default command keep working.
- Codex: update the built-in codex-acp adapter to its current major release. It adds a `workspace-write` mode, lists `model` first among session settings, and renames the `fast-mode` value `on` to `fast`; `reasoning_effort` stays a separate setting. A saved `fast-mode` of `on` is no longer offered; if reconnecting a session fails on it, set `fast-mode fast`. Sessions saved under the previous default command keep working.
- Claude: update the built-in claude-agent-acp adapter to 0.100. It adds an `ultracode` session setting. New sessions still start in the `default` permission mode, so acpx keeps receiving permission requests; later adapter releases that start new sessions in Claude's `auto` mode are not used yet. Sessions saved under the previous default command keep working.

### Fixes

- Embedded runtime: newly bound persistent ACP sessions can recover their first turn if the adapter loses the empty session. Recovery restores saved preferences and still requires the original backend for sessions with prior conversation history. Thanks @roboclaw-bot.

## 0.26.0 - 2026-12-14

**Highlights:** Run Mistral Vibe with `acpx vibe`, configure per-agent environments, receive session compaction updates, and give embedded hosts more control over session storage and recovery.

### Changes

- ACP: advertise `clientCapabilities.session.compaction`, so agents report context compaction as `compaction_update` and `compaction_summary_chunk`. Embedded runtimes receive them as `status` events with a `compaction` field (progress and summary text), and text output prints `[compaction]` lines. Thanks @szavadsky.
- Config: let a configured agent run with its own environment through optional `envAllow`, `envBlock`, and `env` keys in its `agents` entry, so it can be limited to listed inherited variables, drop specific ones, and receive its own values without putting credentials in its command. Thanks @hudson-ai.
- Embedded runtime: add `prune({ before, olderThanMs, dryRun })` to the store returned by `createFileSessionStore()`, so hosts can remove closed records from their own state directory with the same rules as `sessions prune`. Open records are never removed.
- Agents: add `acpx vibe` for Mistral Vibe via `vibe-acp`. If you relied on a literal `vibe` executable, use `acpx --agent vibe` or [configure an override](agents/Vibe.md#upgrading-from-a-custom-command) to keep accessing its sessions. Thanks @angristan.
- Replay viewer: preserve node measurements and overview framing with React Flow 13. Keep the current viewport when there are no nodes to fit.
- Runtime/embedding: expose advertised agent information and capabilities in handshake-only doctor reports. Thanks @MaktubCN.
- Embedded runtime: report `sessionOrigin` (`new` or `resume`) from `getStatus()`, so a host can tell an agent session it attached through `resumeSessionId` from one acpx created, for example to avoid replaying its own history into a session that already has one. A reconnect that has to replace the session reports `new`.

### Fixes

- Session controls: restore a mode chosen with `set-mode` when a loaded or resumed session reports a different mode, before the saved model and configuration, while keeping a mode the agent switched to on its own.
- Linux: read process identities and descendant tables in an isolated worker instead of forking Node from an embedded host, avoiding resident-memory-scaled event-loop stalls while retaining deadlines and ownership checks. Keep the existing child-process path when Node's Permission Model is active. Thanks @VACInc.
- ACP: skip MCP transports the agent did not advertise and warn on stderr so unsupported servers no longer prevent sessions from starting or reconnecting.
- Antigravity: keep sending configured HTTP MCP servers to servers such as `agy acp` that advertise `antigravity` capability metadata but leave `mcpCapabilities.http` unset, so their tools stay available.
- CLI: label the session-created banner of `sessions new` and `sessions ensure` as `custom command (--agent)` under `--agent`, instead of naming the default agent the command does not run. Thanks @KrasimirKralev.
- CLI: send `set <key> <value>` values for non-model controls exactly as typed, including surrounding whitespace; model selectors are still trimmed. Thanks @marcus-beauregard.
- Session controls: when a saved config selection fails to replay on reconnect, the error now names the saved key and value and explains how to replace it with `set <key> <value>` or start a new session, including when the agent itself rejects the value; text output adds the recovery command forms. Replay still stops with an error.

## 0.25.0 - 2026-12-12

**Highlights:** List and fork native agent sessions, restrict tools in embedded Claude sessions, and recover more reliably when a turn stalls or a session reconnects.

### Changes

- Antigravity: send `--append-system-prompt` and embedded `systemPrompt: { append }` text to Antigravity's own system-prompt slot when the server advertises it, on new, loaded and resumed sessions. Thanks @stealthybear.
- Embedded runtime: add `listAgentSessions()` and `forkAgentSession()` to list an agent's own native sessions for a workspace (`session/list`) and fork one (`session/fork`) without a runtime store. Agents that do not advertise the capability reject with `ACP_BACKEND_UNSUPPORTED_CONTROL` before any request. Attach the result with `ensureSession({ resumeSessionId })`.
- Embedded runtime: forward `sessionOptions.disallowedTools` to the Claude adapter as its native tool deny list on new, loaded and resumed sessions, and keep it with the session so reconnects reapply it. Thanks @taras.
- Embedded runtime: pass `retainConnection: true` to `setConfigOption()` to keep a reopened session connected and receive options that arrive after a model change, such as thinking effort. Thanks @sahilsatralkar.

### Fixes

- Embedded runtime: stop an agent that does not answer `session/cancel` within 10 seconds and fail its turn with a clear error, instead of waiting for the prompt response forever. The next turn starts a fresh agent process and loads the session.

- Embedded runtime: file each turn's token usage in `getStatus().usage.perRequest` under the `requestId` passed to `startTurn()`, `steerTurn()` or a queued send, so hosts can look up a turn's counts by the id they sent. Thanks @stealthybear.

- Embedded runtime: preserve a tool's title when a status-only update omits it, so hosts can merge progress without replacing the original name. Thanks @digitalfrost84.

- Dependencies: update fs-safe to 0.29.0 and development tooling, retaining the ACP SDK 1.x line and existing security overrides.

- CLI: repeat the working directory and custom agent command in missing-session hints and quote shell arguments so the suggested command creates the matching session. Thanks @KrasimirKralev.
- CLI: keep commands usable when a configured agent shares a top-level command name; the agent remains available through the default agent setting. Thanks @JYunth.

- Terminals: run valid long shell commands and commands with a regular-file prefix through the existing shell fallback when direct launch reports an invalid executable path. Thanks @o98k-ok.
- Claude: resume persistent sessions after the model is switched back to the adapter's `default` entry by no longer sending `default` as a native Claude model override. Thanks @goutamadwant.
- Grok Build: retain cached-token authentication for the `grok agent --no-leader stdio` command without removing its launch flag. Thanks @MaktubCN.
- CodeBuddy: normalize known legacy permission kinds before ACP validation while preserving exact option IDs and rejecting unknown combinations. Thanks @MaktubCN.
- OpenClaw: require strict `session/resume` for existing sessions, preserve explicit gateway routing, and reject failed recovery instead of silently creating a replacement. Thanks @MaktubCN.
- OpenCode: launch the installed `opencode acp` when `opencode` is on `PATH`, and fall back to `npx` only when it is not installed.

## 0.24.0 - 2026-12-10

**Highlights:** Steer active turns on supported agents, preserve large media and native session titles, and improve restored-image handling, session cleanup, and CLI diagnostics.

### Changes

- Embedded runtime: add `steerTurn()` to add input to an active turn without cancelling it, for agents that steer with a concurrent `session/prompt` (Antigravity 1.5.0+) or advertise `_session/steering`. Other agents reject with `ACP_STEERING_UNSUPPORTED` before anything is sent.

- Embedded runtime: record the agent's `initialize` identity and `_meta` on sessions and report them, with `steer`, from `getCapabilities()`.

### Fixes

- Dependencies: update fs-safe to 0.28.2 for Windows native loading and long temporary-file paths.

- Sessions: keep `status`, `cancel`, `sessions export`, `sessions prune` and session-routed commands that find no session from creating a session directory in an empty home. Thanks @KrasimirKralev.

- CLI: reject an empty `prompt --expect-record` value with a usage error (exit 2) instead of reporting a replaced session. Thanks @KrasimirKralev.

- CLI/prompts: keep image and audio blocks larger than a few megabytes as media blocks in structured `--file` and stdin prompts instead of sending the whole JSON to the agent as one text block, and report invalid base64 in such blocks as an error. Thanks @Batuhan4.

- Docs: explain the Antigravity CLI's explicit ACP override and native session history left by model inspection. Thanks @haozhou-wong and @oakd2003.

- CLI: `config show --format json` and `config init --format json` now print JSON errors for usage errors and malformed config files, matching the global `--format json`. Thanks @saariuslystoned.

- Embedded runtime: report the agent’s conversation title in session status, including when the agent lists its title instead of sending an update. Thanks @daniel-lxs.

- Prompts: allow explicitly optional restored images to be omitted for text-only ACP peers without blocking the follow-up, while keeping required-image validation and image-capable delivery intact. Thanks @daniel-lxs.

- Embedded runtime: report retained client cleanup failures to callers of ordinary session close so they can retry release.

- Antigravity: cancel `interaction_` permission questions from servers that report a name other than `antigravity-acp`, such as `agy acp`, instead of answering them through the permission policy.

## 0.23.0 - 2026-11-26

**Highlights:** Guard prompts against replaced sessions, improve cancellation and session recovery, preserve tool results and process failures, and clarify CLI and flow diagnostics.

### Changes

- CLI: add `prompt --expect-record <id>` so callers can reject a replaced named session before sending or queueing a prompt. Thanks @vincentkoc.

### Fixes

- Sessions: keep tool result text that agents report through ACP `content` blocks when they send no `rawOutput`, so saved sessions and the embedded runtime no longer record those results as empty. Thanks @saariuslystoned.

- Runtime/embedding: keep cancellation of an already-settled turn from cancelling a later turn on the same reused session client. Thanks @saariuslystoned.

- Sessions: keep the exit code or signal of an agent that crashes mid-turn when its stdout closes before the process exit is reported, so `status` reports the session as dead and `sessions show` lists the exit code. Thanks @saariuslystoned.

- CLI: `Ctrl+C` on a foreground session prompt now cancels that prompt (dequeues it or sends `session/cancel`) instead of leaving it running in the queue owner. Thanks @saariuslystoned.

- Sessions: wait up to 60 seconds for a newly started queue owner instead of about six, so the first prompt on a slow or heavily loaded host no longer fails with "Session queue owner failed to start". Thanks @saariuslystoned.

- CLI: report invalid option values once in text output, and as a single `[acpx] error: USAGE` line in quiet output instead of the full help plus the raw error. Thanks @saariuslystoned.

- Sessions/prune: fail with the filesystem error when a selected file cannot be deleted instead of reporting success and freed bytes. Thanks @saariuslystoned.

- CLI: preserve the interrupted exit status while cancellation and connection cleanup settle an in-flight one-shot command. Thanks @saariuslystoned.

- Output: keep agent stdout parse diagnostics off stderr in `--format json --json-strict` and `--format quiet`, so strict JSON pipelines and quiet scripts no longer get a stack trace when an adapter prints a non-JSON line. Thanks @saariuslystoned.

- Flows: `flow run` now rejects an empty `--input-json` or `--input-file` argument (for example an unset shell variable) instead of silently running the flow with `{}`. Thanks @saariuslystoned.

- ACP/terminals: identify missing executable paths and working directories in `terminal/create` startup errors while preserving the original `ENOENT` details. Thanks @KrasimirKralev.

- Sessions/import: launch an imported session with the destination's configured agent command and arguments instead of the source machine's saved launch arguments when the two commands differ. Thanks @saariuslystoned.

- Shared runtime: `ensureSession()` no longer applies a creation-time `sessionOptions.model` to an existing persistent session, so reuse keeps its model and provider session instead of reconnecting. Thanks @saariuslystoned.

- Dependencies: update the guarded filesystem runtime, Commander, and development tools while retaining the ACP SDK 1.x line and existing security overrides.

- Sessions/export: reject archives when session ownership or the saved checkpoint changes during capture, preserving existing output files. Thanks @saariuslystoned.
- Flows: reapply and verify pinned model and configuration choices when the initial connection dies before the first prompt. Thanks @saariuslystoned.
- Output: skip malformed embedded resource metadata without losing later text or completion events. Thanks @saariuslystoned.
- Flows/JSON: preserve literal backticks inside fenced JSON strings and keys. Thanks @saariuslystoned.
- Runtime: reject overflowing in-process timeouts and shared-session idle TTLs before admitting session work. Thanks @saariuslystoned.
- Shared sessions: retain each turn's request identity when callers reuse the input object, so cancellation targets the original turn. Thanks @saariuslystoned.
- Sessions/watch: keep read contents suppressed when opposite-direction requests reuse an RPC ID. Thanks @saariuslystoned.
- Sessions/list: preserve accepted opaque pagination cursors without trimming them. Thanks @saariuslystoned.
- CLI: identify missing or non-file prompt, flow, and flow-input paths while preserving exit codes and JSON error envelopes. Thanks @KrasimirKralev.
- CLI: `prompt`, `exec` and bare `acpx <agent>` now reject an empty `--file` argument (for example an unset shell variable) with `Prompt file must not be empty` (exit 2), as `compare` already does, instead of silently reading the prompt from stdin. Thanks @KrasimirKralev.
- CLI/terminals/flows: a working directory that is a regular file (`--cwd`, `terminal/create`, shell actions) now reports `Working directory is unavailable: <path>` instead of `ENOTDIR` on the project `.acpxrc.json` or a bare `spawn ENOTDIR`. Thanks @KrasimirKralev.
- CLI: show hidden child directories with an explicit relative path in reused-session banners. Thanks @Dcastroro.
- Dependencies: update the guarded filesystem runtime and development tools while retaining ACP SDK 1.x and the existing security overrides.
- Sessions: keep local listing and history reads from creating a session directory in an empty home.

## 0.22.0 - 2026-11-06

**Highlights:** Patch security advisories in glob, minimatch, qs, and re2js; add Goose, DeepSeek Harness, and experimental Ante support; expose ACP message observation, configure models per flow node, and improve session reliability and shell diagnostics.

### Changes

- Agents: add Goose as a built-in native ACP agent through `goose acp`.
- Agents: add the native `deepseek-harness` profile using `dsh --profile acp`.
- Agents: add experimental `ante` support through `ante acp`; requires Ante and the separate `ante-acp` adapter, with no session reopening after disconnect.
- Runtime/embedding: expose an optional best-effort ACP message observer for owned session clients, including setup, reconnects, cold controls, and session discard, while retaining elicitation and replay filtering.
- Flows: select per-node models and ordered ACP configuration options before the first prompt, with run defaults, persistent-handle conflict checks, same-session replay, and requested/accepted settings in run bundles. Thanks @superbiche.

- Docs/Grok Build: distinguish the local ACP profile from Grok Bot cloud routines and explain webhook acceptance versus results.

- Docs: add a complete supported-agent catalog with logos and setup links, render local images on the docs site, and clarify prerequisites, session identity, and reconnect behavior.

### Fixes

- Dependencies: patch the `glob` AbortSignal bypass and the `minimatch`, `qs`, and `re2js` denial-of-service advisories in the pinned development toolchain overrides; update the guarded filesystem runtime and development tooling. Thanks @hxy91819.

- Flows/shell: identify missing executable paths and working directories in shell-action startup errors while preserving the original `ENOENT` details. Thanks @KrasimirKralev.

- Docs/prompting: list `-s, --session` and `--no-wait` as options of `prompt` and the bare form only; `exec` rejects them with `unknown option`. Thanks @KrasimirKralev.
- CLI: unknown options and other usage errors on subcommands (`acpx codex exec --bogus`, `acpx sessions list --bogus`) now exit with code 2 as documented, and `--format json` reports them as a JSON-RPC error instead of plain text only; they used to exit 1. Thanks @KrasimirKralev.
- Agents/launch: start npm-backed built-in adapters (pi, codex, claude, kilocode, mux, opencode) when acpx itself runs under `npx` and the Node-relative npm bridge is unavailable, instead of exiting with code 127 before initialize. Thanks @kanzaki-chiya.
- Docs/Qwen Code: clarify text filesystem delegation, native file discovery, and that `--no-fs` does not sandbox native file access; distinguish the CLI from QwenWork.
- Agents/launch: add best-effort executable and working-directory hints to missing-path errors using the actual child launch context, while retaining the ambiguous-case checklist. Thanks @odrobnik.
- Docs/site: label the homepage badges as curated examples and use the primary Pi, OpenClaw, Codex, and Claude order.

- Qoder: preserve native startup options, shutdown grace, and cleanup-message filtering when a custom command uses `qoder --acp` instead of `qodercli --acp`.
- Sessions/controls: `set model`, `set-mode` and other session-control failures now show the adapter's `data.message` reason in text output (`pro-model requires a Pro plan` instead of `Internal error (ACP -32603)`), preferring `data.details` as before. Thanks @KrasimirKralev.

- Runtime/embedding: apply independent setup deadlines to session creation, load and resume requests, cleaning up stalled clients without replacing explicitly resumed sessions.

- Runtime/embedding: keep explicit `resumeSessionId` attachments strict across matching local-record reuse and later prompt/control reconnects without resetting history or saved configuration. Same-record aliases retain the constraint; adding it to unfinished untargeted work refuses until that work settles.

## 0.21.1 - 2026-10-26

**Highlights:** Patch four URI security vulnerabilities in development dependencies, update the guarded filesystem runtime, and clarify missing-prompt errors.

### Fixes

- Dependencies: update the guarded filesystem runtime and development tools; patch four URI normalization and scheme/host confusion vulnerabilities in the development dependency `fast-uri`.
- Docs/prompting: describe what a prompt command does with no prompt text: it exits with code 2 and `Prompt is required` (or `Prompt from stdin is empty`) instead of printing help. Thanks @KrasimirKralev.

## 0.21.0 - 2026-10-23

**Highlights:** Add opt-in environment controls for embedded agents, clarify malformed agent command errors, and patch denial-of-service vulnerabilities in documentation dependencies.

### Changes

- Runtime/embedding: add opt-in `agentProcessEnvBlock` and `agentProcessEnvAllow` so embedders can keep their own credentials out of the environment inherited by agents, command probes and ACP terminals. Both are off by default; explicit grants and overlays still apply. Thanks @VACInc.

### Fixes

- CLI: report a malformed `--agent` command (an unterminated quote or a quoted empty command) as a usage error with exit code 2 and `acpxCode: "USAGE"` instead of a runtime error. Thanks @KrasimirKralev.
- Dependencies: update the guarded filesystem runtime and development tools, and patch denial-of-service vulnerabilities in the docs Markdown renderer.

## 0.20.0 - 2026-10-20

**Highlights:** Add Octomind support, select exact permission options, and recover cleanly from failed session launches and discards.

### Changes

- Agents: add Octomind as a built-in native ACP agent. Thanks @donk8r.
- Runtime/embedding: let permission callbacks select an exact offered `optionId`, preserving existing kind-based decisions and cancelling unknown IDs. Thanks @xuanda0201.

### Fixes

- Runtime/embedding: settle session records as closed when a launch fails after its record was saved or a discard close fails at the backend, so embedders are not left with open records they can no longer close.
- Dependencies: update the ACP SDK and guarded filesystem runtime, plus React patch releases for the replay viewer.
- Documentation: clarify which native Claude tool approvals reach ACP permission policies. Thanks @superbiche.

## 0.19.6 - 2026-10-16

**Highlights:** Clearer provider errors in text and quiet output, with recovery guidance for quota limits.

### Fixes

- Output: show structured provider error messages in text and quiet modes and suggest quota recovery for usage-limit errors. Thanks @odrobnik.

## 0.19.5 - 2026-10-11

**Highlights:** More reliable session creation and recovery, preserved session history, and dependency security fixes for denial-of-service and trust-restriction bypass vulnerabilities.

### Fixes

- Sessions: recover the first prompt or control of a confirmed newly created persistent session after an internal load error; preserve explicitly resumed sessions, legacy records without creation provenance, imports, and existing history. Thanks @superbiche.
- Sessions: serialize ensures and imports across current and earlier built-in commands so concurrent callers cannot create duplicate records for the same scope. Thanks @odrobnik.
- Sessions: cap imported journal retention and scan existing segments efficiently while preserving higher retention settings and history already saved locally. Thanks @SebTardif.
- Output: report malformed tool locations and content without disconnecting text-mode prompts, preserving later assistant output and completion. Thanks @SebTardif.
- Development dependencies: patch source-map-js and smol-toml denial-of-service advisories and KaTeX's trust-restriction bypass in the pinned toolchain overrides.
- Dependencies: refresh the ACP SDK, Node.js types, and replay-viewer tooling; update guarded filesystem operations for Windows path admission and watcher reliability while retaining existing native-mode settings.
- Development dependencies: update Vite and its bundler dependencies for replay-viewer build and development-server fixes.
- Development dependencies: refresh replay-viewer tooling and the formatter and linter.

## 0.19.4 - 2026-09-30

**Highlights:** Safer permission prompts, reliable session continuity, and complete replay history.

### Fixes

- Permissions: display terminal controls visibly in approval prompts so commands, paths, and write previews cannot erase or overwrite the question. Thanks @SebTardif.
- Sessions: keep local records and flow histories separate when adapters reuse session IDs, including concurrent provider-session resumes, while preserving existing local handles. Thanks @odrobnik.
- Sessions: retire an adapter when a prompt's model-selection request times out, so later turns reconnect to known state. Thanks @odrobnik.
- Session controls: retain the resolved model ID after an acknowledgement while preserving the requested alias for reconnect. Thanks @odrobnik.
- Session controls: tolerate omitted or non-list option catalogs without losing accepted selections or failing with a TypeError. Thanks @odrobnik.
- Claude: update the built-in adapter for current models and keep sessions saved under earlier built-in commands discoverable after upgrades, while preserving custom launchers. Thanks @idvorkin-ai-tools.
- Temporary sessions: preserve model catalogs updated during session creation before applying startup model and config selections, including removed model support.
- Runtime/embedding: preserve literal environment keys such as `__proto__` in saved sessions and spawned agent processes.
- Runtime/embedding: retain raw nonempty system-prompt replacement and append text across persistence and reconnects, including whitespace-only values.
- Flows: preserve initialized protocol and capability metadata when a persistent prompt times out or is cancelled. Thanks @odrobnik.
- Flows: forward system-prompt replacement and append flags to persistent and isolated ACP nodes. Thanks @odrobnik.
- Flows: resolve runtime imports throughout helper modules without rewriting string data or requiring a writable flow directory. Thanks @odrobnik.
- Flow shells: collect final output after process exit with a bounded drain for inherited pipes, and reject invalid stdin before spawning. Thanks @odrobnik.
- Flow timers: reject non-finite or overflowing node and shell deadlines before they become immediate timeouts. Thanks @odrobnik.
- Replay viewer: retain recoverable conversation history and long responses past checkpoint limits, keeping earlier attempt selections and saved message identities aligned across reloads.
- Replay viewer: keep graph edges attached to naturally sized cards and route branches around wrapped labels and changing outcome rows.
- Replay viewer: avoid macOS file-watcher startup stalls that can time out requests, status checks, and live connections while preserving asset updates.
- Replay viewer: complete shutdown while dependencies are still warming after the first page request.
- Replay viewer: preserve the last readable recent-run and selected-run state during atomic live-projection replacement until polling recovers.
- Session metadata: preserve token usage across saving and reloading for opaque message IDs such as `__proto__`.
- Windows/terminals: preserve stdout and stderr from commands launched through the shell fallback.
- Windows: preserve complete backslash runs before quotes and at the end of batch-wrapper arguments. Thanks @odrobnik.
- Filesystem/dependencies: update fs-safe for older Linux compatibility and guarded path handling, and refresh development tools and replay-viewer dependencies.
- Dependencies: refresh the ACP SDK, guarded filesystem runtime, formatter, and linter with compatible updates.
- Development dependencies: patch the brace-expansion denial-of-service and fast-uri header-injection advisories in the pinned toolchain overrides.
- Fix nested documentation builds without a custom domain and keep their canonical URLs within the deployment path.

## 0.19.3 - 2026-09-25

### Highlights

- **More reliable sessions:** protect imported history, retry failed checkpoints, and preserve accepted settings and correct ownership across replacement and resume.
- **Complete output and cleanup:** receive large queued responses, retain diagnostics after disconnects, and wait for terminal cleanup while allowing completed flow commands to exit.
- **Replay viewer usability:** improve attempt navigation, conversation following, graph edges, tool status, and layouts on narrower screens.

### Fixes

- Windows/authentication: preserve inherited credential values when auth aliases use different environment-variable casing.
- Replay viewer: let arrow keys select previous and next attempts without snapping back on every key release, and keep playback running when tabbing into the scrubber.
- Replay viewer: reapply follow centering when a graph viewport is replaced, even when its target and layout identifiers are unchanged.
- Replay viewer: restore conversation auto-follow on session changes and replay resume, and preserve upward keyboard or scrollbar scrolling after content updates that do not move the pane.
- Sessions/filesystem: update fs-safe to 0.18.1 so lock waits use elapsed time across system-clock adjustments and temporary output storage uses verified directory ownership. Thanks @vincentkoc.
- Sessions/import: publish imported history before making its session discoverable, so a failed history write does not leave a partial session that blocks retrying the archive.
- Sessions/journal: retry captures changed by rotation without skipping retained events or reporting false corruption, and preserve reader progress when a page fails or is cancelled.
- Sessions/checkpoints: keep failed saves pending so later flushes retry current state without losing updates or allowing replacement to bypass persistent storage failures.
- Runtime/shutdown: drain retained and retiring session checkpoints, wait for every owner's cleanup, and report failures instead of silently succeeding after persistence errors.
- Windows/processes: resolve relative batch commands and PATH entries from the selected child cwd for adapter launches, terminal commands, and native Claude executable discovery.
- Sessions/shutdown: keep graceful queue-owner cleanup and lease release protected on macOS and Linux when another stop signal arrives, including while startup is still acquiring ownership.
- Sessions/queue: receive complete large events and accumulated session records without failing at the old client buffer ceiling, while preserving owner output-backlog limits and unknown-outcome errors after disconnection.
- Replay viewer: keep earlier attempt timing stable when later output grows in the same session by weighting only the selected attempt's recorded messages.
- Replay viewer: mark the selected ACP conversation slice while paused without hiding surrounding messages or moving them when selection changes.
- Replay viewer: keep forward branch merges solid and correctly ranked, and style return edges from their final layout direction while preserving loops and unused graph components.
- Flow shell actions no longer keep a completed CLI alive when a surviving descendant inherits stdout or stderr.
- CLI/sessions: show compact image labels in history instead of raw base64, preserving MIME types and older image records. Thanks @rome-xi and @odrobnik.
- Sessions: preserve the previous session when replacement fails, keep model choices and permission results scoped to each turn, and retain config catalogs when an accepted control omits them. Thanks @odrobnik.
- ACP/CLI: retain reconnect metadata and Claude settings isolation, correlate recovered load errors by direction, and report agent disconnects after partial exec output. Thanks @odrobnik.
- CLI/history: make `help` display usage and preserve Unicode when trimming saved conversation text. Thanks @odrobnik.
- Sessions/import: serialize concurrent imports so overlapping collision checks cannot create duplicate scopes or provider session identities.
- Sessions/resume: retire the previous local owner before reusing the same session record and keep the resumed record open for subsequent prompts.
- Sessions/import: coordinate imports with CLI and shared session ensures in the same scope, so ensure reuses an imported session or import reports the existing session instead of publishing a duplicate.
- Conformance: join adapter, descendant, and transport cleanup before reporting; retain original errors alongside cleanup failures, stop later cases after incomplete retirement, and clean up before exiting on catchable interruption.
- Sessions/resume: retire the original session owner before resuming the same local record from another cwd or name, including `sessions ensure`, so subsequent prompts use the requested workspace.
- Replay viewer: show pending tools as running when status-only updates contain no raw output, while preserving completed and failed results.
- Conformance: require completed filesystem callbacks with matching parameters and outcomes in the mock permission/read/write cases, so agent prose alone cannot make them pass.
- Replay viewer: keep the graph, playback controls, inspector, and run selector accessible when panels stack on narrower screens.
- Conformance: require per-prompt update evidence for single- and multi-turn checks instead of borrowing setup output or accumulated earlier updates.
- Terminals: wait for admitted terminal creation and its cleanup before reporting session or runtime shutdown complete, including children still awaiting spawn adoption.
- Docs/runtime: clarify that in-process steer turns wait for the active prompt and shared runtimes reject them. Thanks @saariuslystoned.

## 0.19.2 - 2026-09-23

### Highlights

- **Reliable session output:** detect departed queue owners after PID reuse, drain retained events on close, and spool slow readers' output within bounded storage without cancelling their prompts.
- **Replay viewer stability:** preserve playback timing, graph visibility, conversation context, and the latest run selection, with live-stream recovery after transient read failures.
- **Better PR triage evidence:** collect every review/comment page, query CI for the observed PR head, preserve final review text, and report the latest completed conflict outcome.

### Fixes

- Sessions/watch: detect departed queue owners after PID reuse without signaling unrelated processes or changing session state. Bound identity observations and reread the journal after slow queries so replacement owners and settled results win over an unknown-outcome error.
- Sessions/watch: allow process identity queries their existing provider budget so slow Windows observations can detect a departed owner instead of waiting indefinitely for an unfinished result.
- Watching: drain retained events when a session closes while its observer is paused, preserving unfinished-outcome errors and exclusive cursor resumption.
- Sessions/Windows: retire witnessed queue-owner descendants with bounded process snapshots, preserving birth checks and durable custody while avoiding one process query per survivor.
- Sessions/output: spool slow queue observers to bounded temporary storage, preserve ordered delivery when readers resume, and detach failed observers without cancelling or replaying their prompts.
- Sessions/Windows: preserve native command-line paths when closing saved agents, including batch launch wrappers, while leaving unmatched or unobservable processes alone.
- PR triage example: collect all review/comment pages and query CI runs for the observed PR head instead of the oldest commit.
- Replay viewer: preserve recorded attempt order when timestamps tie or move backward, and carry rounded seconds into minute duration labels.
- Replay viewer: count readable run summaries toward the recent-run limit so incomplete directories cannot hide older valid runs.
- Replay viewer: keep appended patch payloads unchanged when later operations edit their inserted data, and reuse private state while processing live patches.
- Replay viewer: recover selected run streams after transient bundle read failures, preserving the last good state and clearing the matching warning after recovery.
- Replay viewer: keep completed ACP conversation context visible while replaying later compute, action, and checkpoint steps.
- PR triage example: retain complete review findings whose prose begins with “execution” and select the final assistant block instead of intermediate commentary and command logs.
- PR triage example: report the latest completed conflict outcome in handoff prompts and final summaries, retaining resolution details and reasons that need human judgment across repeated checks.
- Replay viewer: keep the latest run selection when a superseded load finishes, including reselecting the run already displayed.
- Replay viewer: keep graph nodes visible during replay updates while retaining natural card resizing.
- Replay viewer: render complete flow definitions containing unreachable loops without crashing.
- Replay viewer: advance replay at the selected speed without losing animation intervals after renders or updates to the same run.
- Sessions/watch: keep journal read offsets tied to exact file identities so rounded filesystem metadata cannot mix distinct segments during rotation.

## 0.19.1 - 2026-09-22

### Fixes

- Compare: preserve actual permission counts on failed runs, distinguish permission failures from runtime errors, and reject conflicting permission modes before reading prompt or policy input.
- Sessions/Windows: retain witnessed descendants in the existing queue-owner lease before forced cleanup, so another updated client can finish partial cleanup after the owner exits. Preserve incomplete or unverified cleanup through heartbeat and release; all participating clients must be updated for this guarantee.
- Embedding: preserve host logging during overlapping ACP prompts and when the application replaces its logger.
- Runtime: reuse pending one-shot initialization when repeated creation options differ only by undefined fields or empty environment maps, avoiding duplicate agent sessions and retained clients.
- Processes/Linux: retain witnessed descendants across wall-clock adjustments by comparing scoped kernel start ticks, and keep terminal group cutoffs and cleanup deadlines independent of wall time.
- Output: preserve live JSON read suppression when client and agent request IDs collide, including queued prompts with overlapping controls, without changing the raw ACP message format.
- Sessions: reuse parent-directory sessions within worktrees, submodules, and directories beginning with two dots, while respecting the nearest repository boundary.
- Flows: execute empty-string node IDs, retain outputs and results for names such as `__proto__`, and validate and route only declared own graph entries.
- Adapter startup: use the selected child environment and working directory for compatibility checks and diagnostics, honor host admission for every adapter invocation, and retire timed-out probes and inherited output pipes.
- Sessions: preserve queue-owner leases when deeply nested retirement receipt data cannot be sized, instead of treating the owner as missing during recovery.

## 0.19.0 - 2026-09-22

### Highlights

- **Process and lock recovery:** clean up observed child processes across platforms and verify process birth identity before reclaiming queue owners and abandoned locks.
- **Lower resource use:** release completed flow state and abandoned event buffers, stop orphaned terminal polling, and parse fragmented ACP messages in linear time.
- **Embedding controls:** configure filesystem and terminal capabilities through the runtime while preserving existing defaults.

### Changes

- Runtime/embedding: expose optional `fs` and `terminal` capability switches on `AcpRuntimeOptions`, matching `AcpClientOptions`. Omitted options stay enabled; retained connections keep their original policy; health probes disable both callbacks while retaining the host permission policy. Disabled ACP callbacks are a protocol policy, not an OS sandbox. Thanks @saariuslystoned and @devSejung.

### Upgrade notes

- Sessions/ownership: update participating clients, restart embedding hosts after active turns finish, and let older queue owners expire while idle. New owners and locks record process birth identity. Healthy legacy owners remain usable, but forced retirement is refused when their live process identity cannot be verified.

### Fixes

- Sessions/storage: resolve scope, directory, ID, listing, and prune queries from current saved records instead of stale index metadata; save checkpoints without a shared index write that can fail after the record is committed. Ignore mismatched record filenames so copied records cannot create false matches or authorize pruning another record.
- Sessions/ownership: retry failed turn-lock cleanup before the next operation so transient file errors cannot strand a live session, while preserving active owners and replacement locks.
- Docs: correct session setup and query examples, clarify permission and storage boundaries, and synchronize agent guides with the current CLI.
- Flows: stop late adapter and command dispatch after timeout or interruption, wait for owned process cleanup and pending writes before finishing, and keep concurrent runs' ACP clients separate. Function actions can use `context.signal` and `context.runShell`; PR triage preserves command diagnostics while refusing follow-up commands after cancellation.
- Flows: release completed runs' cached manifests and sequence counters after cleanup so repeated runs on one runner do not retain past run metadata.
- CLI: honor inherited prompt files, queue wait intent, and session-list options before subcommands; prefer explicit child values and apply validation to the combined options. Watch now honors inherited named-session selection while keeping its journal cursor separate from list pagination.
- ACP/terminals: clean up POSIX descendants for direct commands and shell commands, including children that leave the original process group. Verify process identities before signaling and release terminal pipes after cleanup.
- CLI/output: skip malformed message chunks and plan updates in text and quiet output so later valid output and completion survive; preserve raw notifications in JSON output. Thanks @SebTardif.
- Flows/JSON: bound compatibility recovery by scanning and parsing work instead of collecting every candidate, preserving large and late embedded JSON while stopping excessive recovery through ambiguous text. Direct and fenced JSON parsing are unchanged. Thanks @SebTardif.
- ACP: avoid repeated rescanning of unfinished message lines so large fragmented responses parse in linear time while preserving UTF-8 and message byte limits.
- CLI/output: preserve received assistant text in quiet mode when direct or queued prompts fail, and drain failed or cancelled watch turns without requiring a final ACP response or duplicating completed output.
- Sessions/queue: release completed IPC sockets and buffered output when a waiting client stops reading, without waiting for the shared owner to shut down.
- Sessions/queue: preserve progressing Windows named-pipe readers, and release stalled live-output observers on macOS and Linux without cancelling or replaying their admitted prompts or disconnecting quiet active turns.
- Runtime/capabilities: return independent mutable capability snapshots so editing one result cannot change another caller's controls or advertised config keys.
- Runtime/processes: retire idle agents and delegated terminals when their ACP transport disconnects, and share in-flight cleanup so an old connection cannot close its replacement.
- Docs/site: preserve Markdown link destinations containing underscores, query parameters, and attribute characters while keeping label formatting and relative links intact.
- Windows/processes: clean up observed ACP bridge descendants after close, startup failure, or bridge exit, checking process creation timestamps before terminating them and ignoring stale parent links from reused PIDs.
- PR-triage example: preserve the repository in pasted PR URLs, normalize decimal PR numbers without changing their identity, validate complete batches before dispatch, and support macOS Bash 3.2 with separate jobs for equal PR numbers in different repositories.
- Sessions/config: preserve config-option transport for newly saved options named `mode`, including replay after reconnect, without overwriting independent legacy mode preferences.
- Sessions/Windows: retire queue-owner process trees when closing or reclaiming live owners so detached agent descendants do not survive parent termination; report tree-cleanup failures before removing the lease.
- Sessions/modes: allow an explicit mode change to replace a retired saved mode during fresh fallback while preserving sibling settings, rejection semantics, and same-session requirements.
- Sessions/models: use model metadata received while restoring a saved mode during prompt reconnect, including changed model controls and explicit model removals.

- Flows: release settled ACP event-write promises during long prompts while preserving journal drain, sequence ranges, and failure ordering.

- Terminals: stop descendant polling when cleanup reaches its deadline so timed-out releases do not leave background timers retaining terminal state.

- Runtime/events: release buffered output and stop collecting future events when a consumer leaves a turn's event stream, while letting the turn finish independently.

- Conformance: separate mock-specific requirements from the core adapter profile, use baseline resource links, accept standard resource-not-found errors, and clarify prompt completion and cancellation responses.
- Conformance/filesystem: keep callback reads, writes, and scratch-file cleanup inside the session cwd after resolving symlinks, while preserving contained aliases and parent traversal.

- Windows/terminals: clean up observed detached descendants when releasing directly launched terminal commands, verifying process identities before signaling and preserving unrelated processes.

- Sessions/close: wait for the selected queue owner to exit when it releases its lease during shutdown, without signaling a replacement owner.
- Conformance: reject malformed case/profile instructions and duplicate IDs before starting adapters; preserve negative protocol payloads and literal saved keys so inherited object properties cannot produce false passing assertions.
- Conformance/filesystem: honor requested read line windows using the production client's selection logic, including empty windows, without bypassing permission or filesystem checks.

- Sessions/queue: verify the owner's OS birth identity before forced retirement so stale leases cannot terminate a different process that reused the PID. Use boot- and namespace-scoped Linux start ticks that survive wall-clock changes. Preserve healthy legacy IPC use and report unverified live ownership without discarding its lease.
- Sessions/locks: record process birth on new turn and queue mutation locks so abandoned locks can recover after PID reuse; bound identity queries while preserving live and uncertain owners.
- Flows/replay: retain captured diagnostics, bundled conversations, and step links after failed ACP prompts; preserve parser rejection values and use the real session identity for isolated step records.
- Flows/replay: keep the initial session-binding artifact immutable when real session IDs or agent metadata arrive later, while preserving current binding metadata for replay readers.
- Sessions/history: preserve meaningful whitespace in text and thought chunks, retain opaque tool IDs across updates and reloads, and keep tool failure state when a partial update omits status.
- Runtime: keep early turn errors available for delayed consumers without an unhandled rejection terminating the host.
- Flows: include explicit agent arguments in persistent session reuse and snapshot resolved arguments so later resolver changes cannot rewrite earlier step metadata.
- MCP/config: preserve empty and whitespace-containing environment and header values through session creation, loading, and queue-owner startup.
- Prompts: accept and preserve nullable resource-link titles in structured input and queued prompts.
- Runtime/events: preserve the ACP `switch_mode` tool kind on initial calls and updates.
- Prompts: validate required resource-link names and embedded text/blob payloads locally, while preserving valid text or blob alternatives.
- CLI: reject explicitly empty or whitespace-only `--agent` commands before reading prompt input or selecting the default adapter.
- CLI/output: route disabled-exec errors through shared formatting, preserving `EXEC_DISABLED` and exit `1` while emitting complete JSON-RPC errors and structured quiet diagnostics.
- Conformance: fail initialization when returned agent capabilities are null, arrays, or primitive values instead of reporting a passing handshake.
- Sessions: preserve Node loader arguments after bare debugger flags when starting a queue owner, and filter debugger wait mode and inspector flag aliases.
- Terminals: retain a valid UTF-8 suffix within small output limits, including when a discarded character's continuation bytes arrive in later writes.
- Compare: report only explicit token counts, leaving missing totals unknown instead of treating context capacity or occupancy as token consumption.
- Compare: accept the `--json` alias with strict JSON output and honor command-local output selection for configuration and prompt-input errors, while preserving format precedence and literal prompt values.
- Sessions/config: preserve opaque config option IDs through saving, replay, and removal, including `__proto__` and space-padded keys that differ from their unpadded siblings.

## 0.18.0 - 2026-09-20

### Highlights

- **Shared-session controls:** change modes, models, and configuration through the shared runtime, and inspect capabilities without shelling out to the CLI.
- **More reliable sessions:** preserve final output, usage, and accepted settings across cancellation, timeouts, reconnects, and owner transitions.
- **Safer permissions:** keep interactive approvals separate, reject stale requests, and recheck authority before file writes or terminal launches.

### Changes

- Runtime/shared sessions: add `setMode()`, `setModel()`, `setConfigOption()`, and `getCapabilities()` to `createSharedAcpRuntime()`. Settings are applied by the running queue owner; without one, control requests fail with `ACP_BACKEND_UNAVAILABLE`. Thanks @saariuslystoned.

### Upgrade notes

- Shared sessions: update all participating clients and let older queue owners expire while idle before resuming work. The stronger ownership guards and control-persistence guarantees require updated clients and owners; mixed versions retain the older race conditions.
- Replay viewer: wildcard binds (`--host 0.0.0.0` or `--host ::`) now reject unconfigured DNS aliases with HTTP 403. Use a numeric interface address, or bind with `--host <hostname>` to keep using that hostname.

### Fixes

- Sessions/timeouts: require a final ACP response before reporting completion, preserve late response outcomes, and retire unfinished connections before queued successors resume the saved session.
- Sessions/cancellation: stop retries cancelled during backoff or prompt admission without discarding completed responses or cancelling independent queued turns. Soft-closing an active session preserves its final cancellation output, usage, and configuration updates.
- Sessions/controls: apply settings on the retained adapter even while idle, save accepted mode, model, and configuration changes before acknowledgement, and preserve them through prompt completion, timeout cleanup, and close.
- Runtime/controls: preserve completed output, usage, and accepted settings when control responses overlap turn finalization; wait for admitted controls before one-shot cleanup.
- Runtime/sessions: reject incompatible replacement while turns or controls remain unfinished, preserve live state during compatible `ensureSession()` calls, and retire old owners before publishing replacements. Do not reuse closed one-shot owners.
- Sessions/ownership: serialize abandoned turn recovery and final cleanup across processes, preserve live owners, and prevent cancelled waiters from acquiring a later turn.
- Sessions/queue: serialize owner handoffs, heartbeats, and stale cleanup so an old cleanup cannot delete a replacement lease or socket. Preserve owners when process liveness is uncertain and drain shutdown after guard cleanup failures.
- Model controls: validate selections against the connected session's advertised models, including after reconnect, while preserving exact IDs, Cursor's unique aliases, and the accepted configuration response.
- Permissions: serialize interactive tool, file-write, and terminal questions so one answer cannot approve multiple requests; deny waiting questions when stdin closes.
- Permissions/runtime: retire pending tool, file, and terminal requests with their owning prompt or ACP request, reject late approvals, and recheck authority before filesystem mutations and every terminal spawn attempt.
- Permissions/output: infer tool kinds from complete leading action words, so read-like substrings in edit or command titles neither grant read approval nor hide their output.
- Filesystem: preserve symlink and parent-directory traversal when reading or writing ACP paths, including aliased working directories, instead of accessing an unrelated lexical target.
- Sessions/prune: recheck saved closed and agent state before pruning, and preserve neighboring sessions whose IDs overlap history filenames.
- CLI/config: load project permissions and relative MCP configuration from the final top-level `--cwd` and `--mcp-config` values. Preserve custom agent names such as `constructor` and `__proto__` in resolution, listing, and config display.
- CLI/output: honor explicit JSON and quiet output flags for configuration startup errors instead of printing an uncaught stack trace.
- Compare: honor prompt delimiters with files or stdin, and resolve project configuration and relative input paths from the command's working directory. On interruption, stop launching agents, await active cleanup, and exit with code 130.
- Replay viewer: reject foreign Host and Origin headers before HTTP access, WebSocket subscriptions, or shutdown, while preserving native clients without an Origin header. Fix IPv6 listener URLs and status/stop commands.

## 0.17.1 - 2026-09-19

**Highlights:** Configured runtime initialization deadlines now stop unresponsive agents and clean up abandoned launches safely. Embedding hosts gain model inspection and session-specific permissions. Antigravity joins the built-in agents; its fixed-choice questions require an interactive client, including for existing custom launchers.

### Changes

- Dependencies: update fs-safe to 0.12.0 and Zod to 4.6.5, including the matching native filesystem packages.
- Agents/built-ins: add the `antigravity` shortcut for Google's official ACP runtime, with platform launch arguments and account setup guidance. Thanks @superbiche.
- Runtime/embedding: inspect agent models without a runtime session store, with bounded discovery and awaited process cleanup.
- Runtime/embedding: resolve session-specific client permissions without allocating a separate runtime.

### Breaking

- Antigravity/questions: cancel fixed-choice interaction questions with a user-answer-required error instead of selecting an answer through tool approval. This also applies to existing custom launchers and takes precedence over `--approve-all`, permission policies, and embedding host permission callbacks. Continue these conversations in an interactive client supporting Antigravity questions. Thanks @superbiche.

### Fixes

- ACP/capabilities: enforce `--no-fs` and `--no-terminal` against direct agent requests, keeping registered methods aligned with each connection's advertised capabilities.
- Runtime/prompt admission: accept optional synchronous host authority checks through the final native prompt write, preventing revoked prompts from reaching the agent after preparation or transport queue waits; preserve cancellation results and retire connections closed by rejected writes.
- Runtime/startup: honor the configured initialization timeout, clean up unresponsive agents and observed descendants, and retire abandoned late launches without disturbing replacement connections. Thanks @saariuslystoned.

## 0.17.0 - 2026-09-17

**Highlights:** Applications and CLI processes can share sessions through one local queue owner and watch session activity with cursor replay. Embedding hosts can guard session controls with optional authority checks. Direct session-journal consumers must distinguish local records from ACP messages.

### Changes

- Runtime/shared sessions: add `createSharedAcpRuntime()` so applications and CLI processes share one local queue owner, with targeted turn cancellation and explicit submission uncertainty. Thanks @mavam.
- Sessions/watching: add passive `sessions watch` and shared-runtime `watchSession()` with cursor replay, request IDs, and settled turn outcomes. Thanks @mavam.

### Breaking

- Session journals: `.stream.ndjson` now includes local lifecycle and segment records alongside ACP messages; direct consumers must distinguish entries with `jsonrpc: "2.0"`. Built-in readers and portable ACP archives filter local records.

### Fixes

- Runtime/session controls: check optional host authority before sending mode, model, and configuration changes, including reconnect replay; preserve accepted replies and saved selections when authority is later revoked.

## 0.16.0 - 2026-09-16

**Highlights:** Embedding hosts gain session-specific tools, turn-owned approvals, model controls, and agent discovery. Session, filesystem, queue, and process hardening improves reliability; Devin, fx, and Junie join the built-in agents.

### Changes

- Runtime/embedding: surface normalized ACP plan entries on status events and explicit empty snapshots that clear stale plans. Thanks @gadzan.
- Dependencies: update Zod, React and its types, Vite, and lint-staged; retain the 48-hour release-age policy.
- Dependencies: refresh Node types, Oxfmt, and Oxlint; align source builds and CI with pnpm 11.26.0. Thanks @dependabot.
- Source builds: document Node 22.22.1 as the minimum Node 22 development version required by lint-staged; published CLI installs still support Node 22.13 and newer.

- Dependencies: refresh Zod, tsx, React Flow, Oxlint, the Pi and Claude adapters, and transitive tooling dependencies while retaining the 48-hour release-age policy.
- Runtime/embedding: support session-specific tool servers, turn-owned permission callbacks, session handle lookup, and shutdown that waits for owned connections and cleanup.

- Runtime/model selection: expose a model setter that uses the adapter's advertised control and preserves the selected model across reconnects.

- Runtime/discovery: expose installed agent entrypoints and native model display names through the existing registry and session status, with durable local fresh-session preparation for embedding hosts.
- Dependencies: update Zod validation to 4.6.4. Thanks @dependabot.
- Agents/built-ins: add the `devin` shortcut for the installed Devin CLI ACP server, preserving its scoped compatibility behavior and standard model selection. Thanks @wtfsayo.
- Agents/built-ins: add the `fx` shortcut for the installed fx ACP server. Thanks @wtfsayo.
- Agents/built-ins: add the `junie` shortcut for JetBrains Junie using its registry-standard `--acp=true` launch argument. Thanks @junie-agent.

### Breaking

### Fixes

- Model selection: prefer the actual model control when an adapter also groups provider controls under the model category, while retaining custom model controls and legacy fallback. Thanks @wtfsayo.
- Replay viewer: preserve user-message identities across repeated transcript projection so idle polling does not emit spurious patches.
- Tooling: prevent malformed TOML configuration from hanging documentation lint by overriding the vulnerable `smol-toml` pin with 1.7.2 (GHSA-7w5x-hrqm-74c2).
- ACP/cancellation: coalesce repeated prompt cancellation, allow explicit retries after failed sends, and preserve successor prompt ownership when abort callbacks reenter the client.
- Sessions/export: preserve large event segments without exceeding the JavaScript argument limit.

- Sessions/hardening: keep session records and indexes private across atomic rewrites, including embedded file stores.
- ACP/filesystem: return the standard resource-not-found error for missing files so agents can distinguish new files from failed reads.
- Filesystem/hardening: use fs-safe roots for ACP file operations and replay-viewer reads, rejecting outside symlinks and special files while preserving contained aliases, normal file modes, and large reads.
- Viewer/startup: release server resources when the HTTP port is unavailable and avoid opening an unused Vite WebSocket listener.
- Storage/hardening: share private atomic writes across sessions, flow bundles, imports, and exports; keep history and new config files private while preserving output-directory permissions and append ordering.
- Queue/hardening: deliver detached-owner startup options through stdin instead of temporary credential-bearing files, preserving large payloads and startup diagnostics.
- Queue/ownership: keep lease records private and complete during heartbeat updates, drain pending writes before shutdown, and preserve replacement owners during stale recovery.
- Sessions: preserve both completions when flows and CLI prompts share a session; keep live writers protected and cancel waiting turns without starting delayed prompts.
- Replay viewer: reject malformed HTTP/WebSocket input and corrupt bundle metadata without terminating the server; recover live updates after transient read failures.
- CLI/hardening: preserve Unicode across piped prompt chunks and keep optional performance captures private without blocking on special-file targets.
- Conformance runner: reject successful operations when a case expects an error, and clear shutdown timers after the adapter exits.
- Sessions: retain metadata updates received during saved-model replay and keep the adapter's later configuration acknowledgement authoritative.
- Flows: settle pending ACP capture writes before reporting a prompt result, surface bundle write failures without crashing, and preserve visible adapter errors.
- Replay viewer: keep existing clients synchronized when another viewer subscribes or reconnects, and serialize snapshot/poll publication to preserve patch version order.
- Runtime/sessions: serialize turns per session record and finish cancellation and local finalization before acknowledging fresh-session preparation, preserving the reset across late writes and surfacing cleanup failures. Thanks @vincentkoc.
- Codex/permissions: prefer offered one-time refusals that let the turn continue, and explain when safe cancellation can end the turn. Thanks @odrobnik.
- ACP/processes: clean up witnessed POSIX descendants after bridge shutdown, startup failure, and observed exit, preserving signal inheritance and isolating late exits from replacement launches. Thanks @MertBasar0, @ma-pony, and @superWorldSavior.

## 0.15.1 - 2026-09-07

**Highlights:** Hosts can bound terminal output retention without changing existing defaults; incoming ACP messages now default to a 64 MiB limit with an explicit override.

- ACP/terminal: add an opt-in `ACPX_TERMINAL_MAX_OUTPUT_BYTES` ceiling for combined stdout and stderr retention, preserving agent-requested limits and the 64 KiB default unless configured. Zero disables only the host ceiling; truncated output retains the newest UTF-8 suffix. Thanks @SebTardif.
- ACP/transport (**compatibility change**): default incoming messages to a 64 MiB raw-byte limit instead of unlimited input; use `ACPX_MAX_ACP_MESSAGE_BYTES` to raise the limit or `0` to disable it. Overflow errors explain the override, and existing warm owners retain their startup setting.

## 0.15.0 - 2026-09-07

**Highlights:** Embedding hosts gain process lifecycle admission and transient child environments; optional limits bound shell output and ACP/queue input.

- Runtime/embedding: expose optional correlated process lifecycle hooks with awaited launch admission and best-effort failure and exit observers. Thanks @MertBasar0.
- Runtime/embedding: add a snapshotted child-only environment overlay for probes and session reconnects without persisting host settings or overriding protected authentication. Thanks @taras and @coding-ax.
- ACP/results: preserve optional opaque prompt-response metadata in direct, queued, compare, and embedded-runtime results. Thanks @superbiche.
- Agents/built-ins: add MiniMax Code through its native `mcode acp` server, with structured launch arguments and setup/lifecycle guidance. Thanks @hetaoBackend.
- Flows: add optional per-stream shell capture limits with UTF-8 byte accounting and complete process-tree cleanup, retaining unlimited capture by default. Thanks @SebTardif.
- ACP/transport: add an optional raw-byte message limit with clear overflow errors, preserving unlimited input by default and consistent handling across chunk boundaries. Thanks @SebTardif.
- Queue: add an optional incoming request limit with client-side size diagnostics and raw-peer rejection, preserving large requests by default. Thanks @SebTardif.

## 0.14.0 - 2026-09-05

**Highlights:** One-shot runs can apply ACP configuration options before prompting, and embedded clients can wait for the actual prompt transport write.

- CLI/exec: apply repeatable ACP `--config-option <key=value>` selections after the requested model and before a one-shot prompt. Thanks @superbiche.
- Runtime/embedding: settle `promptStarted` only after the exact prompt request is accepted by the writable ACP transport, and reject it when that write fails. Thanks @vincentkoc.
- Flows: preserve unlimited shell timeouts while enclosing deadlines and interrupts cancel active shell commands and attributable descendants before completing, and prevent late executors from launching after cancellation. Thanks @SebTardif.
- ACP/terminal: time out hung Windows `taskkill` and report incomplete cleanup instead of hanging release or reporting a successful kill, retaining terminal state for a cleanup retry. Thanks @SebTardif.
- Runtime/sessions: preserve uppercase and mixed-case environment variable names when saving and reloading session options. Thanks @coding-ax.
- Flows: keep the host alive when a shell action closes stdin before consuming its input. Thanks @SebTardif.
- ACP/terminal: handle child stdout and stderr errors without terminating the host, so wait and release can finish. Thanks @SebTardif.
- ACP/launch: preserve process-spawn `ENOENT` as additive `AGENT_SPAWN_ENOENT` detail and include qualified remediation while keeping the broad runtime code and other spawn failures unchanged. Fixes #510. Thanks @anyech.
- Flows: coalesce heartbeat writes while storage is busy so slow filesystems do not accumulate overlapping writes and stall running steps.
- Dependencies: refresh tsx, zod, qs, replay-viewer packages, React DOM types, and source tooling; align source builds with pnpm 11.25.0 and tsdown 0.23.0. Thanks @dependabot.
- Source builds: document supported Node versions separately from the published CLI runtime minimum; tsdown no longer supports Node 25.

## 2026.8.28 (v0.13.2)

### Changes

- Dependencies: update the ACP SDK, TypeScript runner, replay-viewer dependencies, and validation tooling, and refresh transitive dependency overrides.

### Breaking

### Fixes

- Docs/JSON: fix raw ACP tool-call pipelines and message examples so automation reads nested session updates and handles partial tool updates. Fixes #520. Thanks @prateek.
- Session controls: restore saved model/config selections after reconnect, keep reasoning effort aligned with accepted model changes, and return accepted configuration to embedded clients without pinning unselected defaults. Thanks @programmerlapar.

## 2026.8.18 (v0.13.1)

### Changes

- Docs/readme: rewrite the project front door to the house standard and route detailed CLI guidance to the existing documentation.

- Runtime/embedding: expose the existing per-tool permission policy through
  `AcpRuntimeOptions` so embedded clients can reuse its rule matching and
  decisions. Thanks @xenaocx-dev.

- Runtime/embedding: add turn-scoped ACP form and URL elicitation handlers with capability and cancellation fencing.

### Breaking

- Runtime API: require `AcpRuntimeTurn.promptStarted`, which settles after `connection.prompt()` returns its request promise or fails beforehand.

### Fixes

- Runtime/embedding: settle turn results only after lifecycle persistence and client cleanup attempts finish, including unexpected finalization failures.
- Replay viewer: contain manifest-selected projection reads within their run bundle, including symlink targets. Thanks @bunlongheng.
- CLI/session: re-apply a session-pinned model before set_mode/set_model/set_config_option after reconnect, matching the prompt path so model-dependent options work. Fixes #489. Thanks @SebTardif.
- Runtime: preserve non-empty `messageId` and a safe subset of ACP update `_meta` on `text_delta` events so consumers can distinguish model prose from adapter diagnostics that still use `agent_message_chunk`. Thanks @SebTardif.
- Runtime/sessions: keep atomic-write temporary filenames within filesystem component limits when valid session IDs have long basenames. Thanks @henkterharmsel.
- Runtime/embedding: snapshot permission policies at client configuration boundaries so caller-side mutation cannot change an in-flight turn after prompt readiness.
- Replay viewer: return the same not-found response for missing files and containment-denied paths, preventing outside-target existence probes.
- Runtime/sessions: surface checkpoint flush and session-store save failures during turn finalization instead of dropping them. Thanks @SebTardif.
- ACP/terminal: time out hung `ps` / PowerShell process-list helpers after a shell-backed terminal exits so wait_for_exit, kill, and release can finish. Thanks @SebTardif.
- ACP/terminal: raise the process-list helper stdout cap above execFile's 1 MiB default so large `ps` listings are not dropped as empty. Thanks @SebTardif.
- Runtime/embedding: retain one-shot session ownership from initialization through its turn so repeated pre-turn `ensureSession` calls reuse one backend session, then clean it up after completion. Fixes #504. Thanks @jhgaylor.
- Runtime/embedding: project and persist `session/update` notifications for the full lifetime of retained sessions, including idle periods before and between turns. Fixes #477. Thanks @nyl199310.

## 2026.7.27 (v0.13.0)

### Highlights

- Windows agent launches now use structured argv end to end. Unambiguous legacy `command` plus `args` entries migrate automatically; ambiguous/raw commands and `.sh` wrappers must move to `agents.<name>.argv`, and existing saved custom-agent sessions without argv must be recreated.
- Built-in Pool and ZeroClaw support makes both native ACP stdio servers available without custom registry configuration.
- The new `--no-fs` flag lets compatible agents use their native filesystem implementation instead of ACP client filesystem methods.
- The dependency and pnpm refresh resolves all four known PostCSS, fast-uri, js-yaml, and brace-expansion advisories.

### Changes

- Agents/built-ins: add Pool via `pool acp`. Thanks @dan-roberts-poolside and @osolmaz.

- Agents/built-ins: add ZeroClaw via `zeroclaw acp`, ZeroClaw's native ACP v1 stdio server. Thanks @JordanTheJet.

- CLI/ACP: add `--no-fs` to disable advertised ACP file read/write capabilities so compatible agents can use their native filesystem implementation. Thanks @zgxkbtl.

- CLI/timers: preserve tiny positive timeout and TTL values from flags or config as 1 ms instead of disabling timers, and reject delays beyond Node's supported timer range. Thanks @realmehmetali.

- Dependencies/tooling: refresh the ACP SDK, runtime and development toolchain, update pnpm to 10.34.5, and resolve the PostCSS, fast-uri, js-yaml, and brace-expansion advisories.

### Breaking

- Windows agent launches now require structured `agents.<name>.argv`; unambiguous legacy `command` plus `args` entries migrate automatically, while raw, ambiguous, or directly executable `.sh` commands fail with explicit migration guidance instead of lossy parsing or CreateProcess ENOENT. Existing custom-agent sessions without saved argv must be recreated. Fixes #466. Thanks @MarcelCFritsche.

### Fixes

- Flows: swallow best-effort heartbeat write failures at the timer boundary so storage errors do not become unhandled promise rejections. Thanks @SebTardif.

- Runtime/sessions: use collision-resistant temporary paths for concurrent atomic session and index writes. Thanks @henkterharmsel.

- CLI/status: report a normal cold-start session as `agent starting` while preserving `needs reconnect` for an unreachable live owner. Thanks @guettli.

## 2026.7.23 (v0.12.1)

### Changes

- Agents/built-ins: refresh the default Pi, Codex, Claude, and Mux adapter ranges. Thanks @kelvinschen and @TheAngryPit.

### Breaking

### Fixes

- Session queue owner: capture a bounded owner stderr tail and exit status during cold start only (stop retaining at first IPC accept; keep draining the pipe so long-lived owners are not killed by EPIPE) so a dead owner reports the real failure instead of a silent timeout. Thanks @SebTardif.

## 2026.7.4 (v0.12.0)

### Changes

- Agents/built-ins: add Grok Build via `grok agent stdio`, including cached-login and `XAI_API_KEY` authentication selection. Thanks @TheAngryPit.

### Breaking

### Fixes

- CLI/queue: drain active turns before releasing queue-owner leases and preserve typed retryable shutdown responses while terminating agent bridges. Thanks @superWorldSavior.

- CLI/quiet output: emit exactly one structured stderr diagnostic for direct and queued prompt failures without adding diagnostics to stdout. Thanks @superWorldSavior.

## 2026.6.23 (v0.11.2)

### Changes

### Breaking

### Fixes

- Runtime/status: persist token usage reported on successful prompt responses,
  including adapters that only provide a sparse `usage_update`.

## 2026.6.23 (v0.11.1)

### Changes

- Runtime/embedding: preserve per-agent environment variables across ACP session
  creation, queue handoff, persistence, and reconnects. Thanks @zhangguiping-xydt.

### Breaking

### Fixes

- CLI/queue: harden command parsing, queue-owner startup, stale process cleanup,
  and release/CI checks found by `clawpatch`.
- Windows/Claude: only export a native `.exe` as `CLAUDE_CODE_EXECUTABLE`;
  unresolved `.cmd`, `.bat`, and `.ps1` shims now fall back to the Claude ACP
  adapter's bundled native binary. Fixes openclaw/openclaw#93465.
- Client/ACP: ignore non-object JSON lines from adapter stdout before ACP
  dispatch, preventing primitive frames from crashing the SDK message path.
- ACP/models: call the current SDK `session/set_model` method for legacy model
  metadata instead of the generic extension fallback.
- CLI/config: add `--mcp-config` for session-scoped MCP servers without writing
  a project config file. Live persistent sessions reject MCP config changes until
  closed. Fixes #387.

## 2026.6.17 (v0.11.0)

### Changes

- Agents/built-ins: bump the default Claude ACP adapter range to `@agentclientprotocol/claude-agent-acp@^0.37.0`. Thanks @trumpyla.
- Runtime/embedding: surface cost, token usage breakdowns, and advertised command metadata on runtime status/events. Thanks @DaniAkash.
- Agents/built-ins: add `fast-agent` as a built-in fast-agent ACP adapter via `uvx fast-agent-mcp acp`.
- Agents/built-ins: add `mux` as a built-in coder/mux ACP adapter via `npx -y mux@^0.27.0 acp`. Thanks @ThomasK33.
- CLI: add `acpx compare` to run one prompt across multiple agents and summarize timing, token usage, stop reason, permissions, and final output side by side. Thanks @mvanhorn.

### Breaking

### Fixes

- Runtime/embedding: export a stable typed error and predicate for requested model
  selectors that an ACP agent does not support, including whether model
  capability is missing or the requested id is unadvertised, so embedders do not
  need to match error text.
- CLI/Claude: isolate built-in Claude ACP sessions from user settings by default so globally enabled channel and daemon plugins cannot interfere with a spawned session. Set `ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1` to restore user settings deliberately. Fixes #361.
- ACP/models: support SDK 0.25 model config options while preserving `session/set_model` compatibility for adapters that explicitly advertise legacy model metadata.
- CLI/Claude: let Claude Code adjudicate model selectors missing from a stale advertised model list on later persistent turns, and preserve the adapter-reported current model after model switches. Thanks @oakif.
- Client/ACP: advertise scoped Devin/Windsurf-compatible client metadata and handle Devin extension requests/notifications without noisy method-not-found logs. Thanks @LivioGama.
- Runtime/sessions: treat corrupt public file-session records as missing while preserving genuine filesystem errors. Thanks @KrasimirKralev.

## 2026.5.23 (v0.10.0)

### Changes

- CLI/sessions: add `sessions export` and `sessions import` for moving portable session archives between machines. Thanks @mvanhorn.

### Breaking

### Fixes

## 2026.5.22 (v0.9.0)

### Changes

- Tooling: add Slophammer TypeScript quality gates for coverage, complexity,
  unsafe types, mutation testing, DRY checks, and dependency boundaries.
- Agents/built-ins: switch the default Codex adapter to `@agentclientprotocol/codex-acp`, with Codex model selection handled through advertised ACP model ids, and bump the default Claude ACP adapter range.
- Tooling: add a repo-local autoreview skill and helper for Codex-first
  closeout review with acpx checks in parallel.

### Breaking

### Fixes

- CLI: treat `--version` after `--` as prompt text instead of intercepting it as a top-level version request.
- CLI: keep custom raw agent commands routed correctly when global flags such as `--system-prompt`, `--append-system-prompt`, `--prompt-retries`, or `--no-terminal` appear before the agent name. Thanks @amknight.
- CLI/API: avoid installing CLI-only process handlers when the package entrypoint is imported as a module.
- CLI/sessions: use agent-side ACP `session/list` when available, including
  cursor pagination, cwd filtering, and agent-native session metadata. Thanks
  @amknight.
- Sessions/reconnect: use ACP `session/resume` when adapters advertise it, so resume-only agents can reuse saved sessions without requiring `session/load`. Thanks @amknight.
- CLI/ACP: validate rich prompt blocks against advertised ACP
  `promptCapabilities` and support audio prompt content end-to-end. Thanks
  @amknight.
- CLI/status: hide stale cached session PIDs when no live helper process exists. Thanks @dutifulbob.

## 2026.5.15 (v0.8.0)

### Changes

- Runtime/embedding: add an optional `onPermissionRequest` callback to `AcpRuntimeOptions` and `AcpClientOptions` so embedders can intercept ACP per-call permission requests with their own UI. Returning a decision short-circuits the mode-based resolver; returning `undefined` falls through to it, leaving CLI behavior unchanged. Thanks @DaniAkash.
- Runtime/embedding: `AcpRuntime.ensureSession` now accepts `sessionOptions` (`systemPrompt`, `model`, `allowedTools`, `maxTurns`) for fresh sessions, threading the values into `_meta.systemPrompt` (and `_meta.claudeCode.options.*`) on the underlying `session/new` request and persisting them onto the new record. Reusing an existing persistent record continues to ignore `sessionOptions` since system prompts are fixed at `newSession` time. `SessionAgentOptions` and `SystemPromptOption` are now re-exported from `acpx/runtime`. Thanks @DaniAkash.
- Runtime/embedding: surface advertised models on `AcpRuntimeStatus.models` so embedders can build model pickers without reaching into private session records. Thanks @DaniAkash.
- CLI/permissions: add `--permission-policy`/`--policy` for per-tool ACP permission rules with `autoApprove`, `autoDeny`, `escalate`, and `defaultAction`; non-interactive escalations now surface structured tool name/input metadata for orchestrators.

### Breaking

### Fixes

- Runtime/embedding: preserve structured ACP `tool_call_update` details on public runtime events, including content, output, locations, kind, and raw payload fields, so embedders can display live tool progress. (#306) Thanks @joeia26.
- CLI/sessions: checkpoint live assistant and tool updates while prompt turns are still running, so `sessions read` and `sessions history` can show in-flight progress instead of only the submitted prompt. (#314) Thanks @AndroidPoet.
- Flows: keep external TypeScript flow modules that import `acpx/flows` compatible with current `tsx` loader behavior.
- Terminal: run no-argument `terminal/create` command lines so agents that send an unsplit command do not fail with `ENOENT`. Thanks @xdjyxu.
- CLI/config: accept command-local `--format` on `config show` and `config init`.
- CLI/sessions: accept the documented `-s` shorthand on `sessions new` and `sessions ensure`.
- Replay viewer: add help output for `pnpm viewer --help` without starting a server.
- Replay viewer: make `pnpm viewer status` and `pnpm viewer stop` dispatch to the requested command instead of always prepending `start`.
- Package: keep `npm pack --json` output parseable by running the prepack build quietly.
- CLI/output: exit cleanly on broken pipes so common pipelines such as `acpx ... | grep -q ...` do not crash with an unhandled `EPIPE`.
- Tooling: document the current Node.js 22.13+ and pnpm 10.33.2 floor.
- Tooling/docs: document npm-based pnpm bootstrap for clean Node 22.13 setups with stale Corepack signing keys.
- Docs/auth: document the supported `authPolicy` values and ACP credential selection behavior.
- Docs/skills: make the quick setup skill-install command noninteractive and route unsupported harnesses to the reference URL.
- CLI/queue: honor per-request `--prompt-retries` when sending a prompt to an already-warm persistent queue owner.
- Runtime/embedding: reject unsupported advertised config option keys before forwarding them to adapters, and map generic `thinking` controls to advertised `effort` options when available. (#293)

## 2026.5.5 (v0.7.0)

### Changes

- Flows/authoring: add `decision()` and `decisionEdge()` helpers for constrained LLM branching on top of the existing `acp`, `parse`, and `switch` machinery. (#278) Thanks @JoshuaLelon.

### Breaking

### Fixes

- Runtime/embedding: preserve normalized ACP `detailCode` values on failed turn results and legacy error events, so embedders can branch on stable error detail codes. (#288) Thanks @kunchenguid.
- Runtime/config: persist advertised `configOptions` from `session/new` and `session/load` and expose their keys through handle-aware runtime capabilities. (#282) Thanks @samithaj.
- CLI/queue: ask active queue owners to send ACP `session/close` before `sessions close` terminates their adapter process. (#283) Thanks @codefromthecrypt.
- CLI/models: fail clearly when `--model` targets a non-Claude ACP agent that does not advertise ACP model support, and reject model ids outside an adapter's advertised `availableModels` instead of silently falling back to the adapter default.
- Windows/Claude: resolve the `claude.exe` executable from PATH before spawning Claude ACP sessions, so native Windows launches do not depend on shell-specific command lookup. (#289) Thanks @MikeChongCan.
- Client/ACP: send `session/close` from `closeSession()` instead of the experimental `nes/close` method, so adapters without NES support can tear down sessions cleanly. (#291) Thanks @hexsprite.
- Runtime/WSL: recognize Windows `.cmd` and `.bat` ACP agent wrappers for cwd translation, including wrappers installed on non-C drives. (#280) Thanks @solomonneas.

## 2026.4.25 (v0.6.0)

### Changes

- CLI/claude: add `--system-prompt <text>` and `--append-system-prompt <text>` global flags that forward through ACP `_meta.systemPrompt` on `session/new`, letting callers replace or append to the Claude Code system prompt without dropping out of persistent acpx sessions. The value is persisted in `session_options.system_prompt` so ensure/reuse flows keep the override. Codex and other agents ignore the field. (#229) Thanks @Vercantez.
- CLI/sessions: add `sessions prune` with `--dry-run`, age filters, and `--include-history` so closed session records and optional event streams can be cleaned up explicitly. (#227) Thanks @coder999999999.
- Runtime/embedding: add `startTurn(...)` turn handles so embedders can observe live runtime events separately from terminal completion, cancel a turn, or close only the event stream while preserving `runTurn(...)` compatibility. (#262) Thanks @enki.
- CLI/ACP: add `--no-terminal` to disable advertised ACP terminal capability for new agent clients. (#155) Thanks @DMQ.
- Agents/built-ins: bump the default `@agentclientprotocol/claude-agent-acp`, `@zed-industries/codex-acp`, and `pi-acp` package ranges so fresh built-in launches pick up the latest adapter releases. (#253, #275) Thanks @flowforgelab.
- Conformance/ACP: add a post-success drain case that catches late tool updates emitted after `session/prompt` resolves. (#252) Thanks @logofet85-ai.
- Docs/session identity: clarify when CLI output shows ACPX runtime session IDs versus backend agent session IDs.
- Dependencies/CI: update ACP SDK, runtime dependencies, TypeScript-native tooling, formatter/lint tooling, and workflow actions.

### Breaking

### Fixes

- CLI/runtime: persist non-mode `session/set_config_option` values and replay them on fresh adapter sessions, so options such as Codex `reasoning_effort` survive session fallback/reuse. (#138)
- CLI/prompt: honor `--model` when sending prompts to existing persistent sessions, including queued owner paths. (#211) Thanks @skywills.
- Runtime/persistent sessions: keep reusable persistent ACP clients warm across turns and close pooled clients during runtime close. (#265) Thanks @Sway-Chan.
- Runtime/ACP: drain late post-success session updates before closing prompt turns so adapters that resolve `session/prompt` before final updates do not drop assistant output. (#251) Thanks @logofet85-ai.
- Runtime/embedding: reuse the saved persistent session when sending runtime controls instead of creating a new backend session for control operations.
- CLI/sessions: persist the submitted prompt at turn start so `sessions history` and `sessions read` no longer report `No history` while an active prompt is already running. (#157)
- Runtime/WSL: translate session cwd with `wslpath` when running under WSL and spawning Windows `.exe` ACP agents, so `session/new` and `session/load` receive paths the agent can access. (#232)
- Client/auth: require explicit `ACPX_AUTH_*` env vars or config `auth` entries for ACP auth-method selection, so ambient provider env like `OPENAI_API_KEY` no longer triggers unintended login flows in adapters such as `codex-acp`.
- Config/agents: honor custom agent `args` arrays from config instead of silently dropping required adapter subcommands. (#199) Thanks @log-li.
- CLI/queue: tighten persistent queue and IPC socket directories to owner-only permissions, including previously-created permissive directories. (#216) Thanks @garagon.
- CLI/queue: use cryptographically random owner generation IDs so rapid queue owner restarts cannot reuse a stale generation token. (#207) Thanks @Yuan-ManX.
- Output/errors: add text-mode remediation hints for auth-required, missing-session, ACP session failures, timeouts, provider rate limits, and invalid model names while keeping JSON error payloads stable. (#256) Thanks @SJeffZhang.
- CLI/quiet output: emit final token usage and cost metadata to stderr when adapters include it in the ACP prompt result, while keeping quiet stdout as assistant text only. (#257)
- CLI/status: report resumable persistent sessions as `idle` when no queue owner is running, instead of marking pre-prompt or TTL-expired sessions as dead. (#185)
- Client/ACP: use the locked ACP SDK close API path so session closing stays compatible with the current SDK.
- Runtime/doctor: guarantee `doctor().details` contains strings even when probe failures include Error or object values. (#267)
- Replay viewer: protect run-bundle file reads from run-id boundary escapes.

## 2026.4.8 (v0.5.3)

### Changes

- Dependencies: upgrade Vite to 8.0.7. (#231) Thanks @hxy91819.

### Breaking

### Fixes

## 2026.4.7 (v0.5.2)

### Changes

### Breaking

### Fixes

- Sessions/reset: close the live backend session when discarding persistent state so reset flows start a fresh ACP session instead of silently reopening the old one. (#228) Thanks @dutifulbob.

## 2026.4.6 (v0.5.1)

### Changes

### Breaking

### Fixes

- Runtime/processes: own built-in adapter launches so child processes are managed consistently. (#226) Thanks @dutifulbob.

## 2026.4.6 (v0.5.0)

### Changes

- Flows: validate flow definitions and require `defineFlow`. (#219) Thanks @osolmaz.
- Runtime/embedding: add a supported `acpx/runtime` API for embedding ACPX session lifecycle, turn execution, status/control, and file-backed runtime storage. (#220) Thanks @osolmaz.
- Runtime/prompt turns: stabilize runtime prompt turn handling. (#222) Thanks @osolmaz.

### Breaking

### Fixes

## 2026.4.4 (v0.4.1)

### Changes

- Flows/replay viewer: keep recent runs and the active recent-run view live over a WebSocket snapshot/patch transport so in-progress runs update without manual refresh while rewind stays available. (#205) Thanks @osolmaz.
- Agents/built-ins: bump the default pinned `@zed-industries/codex-acp` and `@agentclientprotocol/claude-agent-acp` package ranges. (#215) Thanks @osolmaz.
- Dependencies: update ACP SDK, TypeScript, and TypeScript-native dev tooling. (#200, #202, #203)

### Breaking

### Fixes

## 2026.3.29 (v0.4.0)

### Changes

- Flows/workflows: add an initial `flow run` command, an `acpx/flows` runtime surface, and file-backed flow run state under `~/.acpx/flows/runs` for user-authored workflow modules. (#179) Thanks @osolmaz.
- Flows/replay: store flow runs as trace bundles with `manifest.json`, `flow.json`, `trace.ndjson`, projections, bundled session replay data, and per-attempt ACP/action receipts for later inspection. (#181) Thanks @osolmaz.
- Flows/replay viewer: add a React Flow-based replay viewer example that replays saved run bundles and shows the bundled ACP session beside the graph. (#183) Thanks @osolmaz.
- Flows/permissions: let flows declare explicit required permission modes, fail fast when a flow requires an explicit `--approve-all` grant, and preserve the granted mode through persistent ACP queue-owner paths. (#186) Thanks @osolmaz.
- Flows/workspaces: let ACP validation choose PR test plans and broaden PR-triage refactor judgment. (#189, #190) Thanks @osolmaz.
- Flows/titles: add a flow run title API. (#197) Thanks @osolmaz.
- Agents/trae: add built-in Trae agent support backed by `trae-cli`. (#171) Thanks @hqwuzhaoyi.
- Agents/qoder: add built-in Qoder CLI ACP support via `qoder -> qodercli --acp` and document Qoder-specific auth notes. (#178) Thanks @xinyuan0801.
- Agents/codex: support `--model` for Codex sessions. (#192) Thanks @osolmaz.
- Models: add generic model selection via ACP `session/set_model`. (#150) Thanks @ironerumi.
- Output: add `--suppress-reads` to mask raw file-read bodies in text and JSON output while keeping normal tool activity visible. (#193) Thanks @osolmaz.
- CLI/prompts: add `--prompt-retries` to retry transient prompt failures with exponential backoff while preserving strict JSON behavior and avoiding replay after prompt side effects. (#196) Thanks @osolmaz.
- Docs/PR triage: add conflict gates and standard check validation guidance for maintenance PRs. (#180, #187) Thanks @osolmaz.
- Dependencies: update ACP SDK, workflow actions, TypeScript-native tooling, and development dependencies. (#131, #133, #146, #154, #177)

### Breaking

### Fixes

- Sessions/load: fall back to a fresh ACP session when adapters reject `session/load` with JSON-RPC `-32601` or `-32602`, so persistent session reconnects do not crash on partial load support. (#174) Thanks @Bortlesboat.
- Flows/runtime: finalize interrupted `flow run` bundles as failed instead of leaving them stuck at `running` when the process receives `SIGHUP`, `SIGINT`, or `SIGTERM`. (#188) Thanks @osolmaz.
- Windows/process spawning: enable shell mode for terminal spawn on Windows. (#173) Thanks @Bortlesboat.
- Client/startup: add connection timeout and max buffer size limits. (#168) Thanks @Yuan-ManX.
- Client/auth: cache derived auth env key lists per auth method to avoid repeated allocations during credential lookup. (#167) Thanks @Yuan-ManX.
- Output/thinking: preserve line breaks in text-mode `[thinking]` output instead of flattening multi-line thought chunks into one line. (#194) Thanks @osolmaz.
- Agents/cursor: recognize Cursor's `Session "..." not found` `session/load` error format so reconnects fall back to `session/new` instead of failing. (#195) Thanks @osolmaz.
- Agents/kiro: use `kiro-cli-chat acp` for the built-in Kiro adapter command to avoid orphan child processes. (#129) Thanks @vokako.

## 2026.3.18 (v0.3.1)

### Changes

- Conformance/ACP: add a data-driven ACP core v1 conformance suite with CI smoke coverage, nightly coverage, and a hardened runner that reports startup failures cleanly and scopes filesystem checks to the session cwd. (#130) Thanks @lynnzc.
- Agents/droid: add `factory-droid` and `factorydroid` aliases for the built-in Factory Droid adapter and sync the built-in docs. (#156) Thanks @vincentkoc.

### Breaking

### Fixes

## 2026.3.12 (v0.3.0)

### Changes

- Agents/built-ins: add Factory Droid and iFlow as built-in ACP agents and document their built-in commands. (#112, #109) Thanks @ironerumi and @gandli.
- Dependencies: update TypeScript-native and tsdown development tooling. (#106, #107, #118, #125, #126)

### Breaking

### Fixes

- Codex/session config: treat `thought_level` as a compatibility alias for codex-acp `reasoning_effort` so `acpx codex set thought_level <value>` works on current codex-acp releases. (#127) Thanks @vincentkoc.
- Session control/errors: surface actionable `set-mode` and `set` error messages when adapters reject unsupported session control params, and preserve wrapped adapter metadata in those failures. (#123) Thanks @manthan787.
- Sessions/load fallback: suppress recoverable `session/load` error payloads during first-run prompt recovery and keep the session record rotated to the fresh ACP session. (#122) Thanks @lynnzc.
- Permissions/stats: track client permission denials in permission stats. (#120) Thanks @lynnzc.
- Agents/gemini: default to `--acp` for Gemini CLI and fall back to `--experimental-acp` for pre-0.33 releases. (#113) Thanks @imWildCat.
- Images/prompt validation: validate structured image prompt block MIME types and base64 payloads, emit human-readable CLI usage errors, and add an explicit non-CI live Cursor ACP smoke test path. (#110) Thanks @vincentkoc.
- Windows/process spawning: detect PATH-resolved batch wrappers such as `npx` on Windows and enable shell mode only for those commands. (#102) Thanks @lynnzc.

## 2026.3.10 (v0.2.0)

### Changes

- Docs/changelog: add missing changelog entries, align the changelog with OpenClaw style, and clean up duplicate ACP and queue helpers. (#104, #105, #108) Thanks @vincentkoc.

### Breaking

### Fixes

- ACP/prompt blocks: preserve structured ACP prompt blocks instead of flattening them during prompt handling to support images and non-text. (#103) Thanks @vincentkoc.

## 2026.3.10 (v0.1.16)

### Changes

- Tooling: align `acpx` tooling with the wider OpenClaw stack. (#43) Thanks @dutifulbob.
- Docs/contributors: sync contributor guidance with OpenClaw, add the vision doc, and refocus the agent contributor guide. (#68, #97) Thanks @onutc.
- ACP/set-mode: clarify that `set-mode` mode IDs are adapter-defined. (#27) Thanks @z-x-yang.
- Tests/coverage: expand CLI, adapter, and session-runtime coverage and keep the coverage lane on Node 22. (#69, #89) Thanks @vincentkoc and @frankekn.
- Agents/built-ins: add built-in agent support for Copilot, Cursor, Kimi CLI, Kiro CLI, kilocode, and qwen. (#72, #98, #56, #40, #62, #53) Thanks @vincentkoc, @osolmaz, @gandli, @vokako, and @kimptoc.
- Sessions/read: add a `sessions read` command. (#88) Thanks @frankekn.
- Config/exec: add a `disableExec` config option. (#91) Thanks @gandli.
- Claude/session options: add CLI passthrough flags for Claude session options. (#94) Thanks @frankekn.
- Sessions/resume: add `--resume-session` to attach to an existing agent session. (#95) Thanks @frankekn.
- ACP/config: pass `mcpServers` through ACP session setup. (#96) Thanks @frankekn.
- Docs/registry: sync the agent registry documentation with the live built-in registry. (#55) Thanks @gandli.
- Runtime/perf: improve runtime performance and queue coordination, tighten perf capture, reuse warm queue-owner ACP clients, and lazy-load CLI startup modules. (#73, #84, #87, #86) Thanks @vincentkoc.
- Repo/maintenance: add Dependabot configuration and pin ACP adapter package ranges. (#74, #99) Thanks @vincentkoc and @osolmaz.
- Docs/alpha: refresh code and adapter alpha docs. (#75) Thanks @vincentkoc.
- Dependencies: batch pending dependency upgrades. (#83) Thanks @vincentkoc.

### Breaking

### Fixes

- Queue/runtime: stabilize queue sockets and related runtime coordination paths. (#73) Thanks @vincentkoc.
- Gemini/ACP startup: harden Gemini ACP startup and reconnect handling, then fix follow-on session reconnect regressions. (#70, #93) Thanks @vincentkoc and @Takhoffman.
- Claude/ACP startup: harden Claude ACP session creation stalls. (#71) Thanks @vincentkoc.
- Windows/process spawning: use `cross-spawn` for Windows compatibility. (#57) Thanks @sawyer0x110.
- Release/CI: restore the CI release bump flow and keep release jobs on GitHub-hosted runners. (#100, #101) Thanks @osolmaz.

## 2026.3.1 (v0.1.15)

### Changes

### Breaking

### Fixes

- CLI/version: restore `--version` behavior and staged adapter shutdown fallback. (#41) Thanks @dutifulbob.

## 2026.3.1 (v0.1.14)

### Changes

- ACP/session model: land the ACP session model work and define the ACP-only JSON stream contract. (#28, #34) Thanks @osolmaz and @dutifulbob.
- Queue/owner: make the queue owner self-spawn through the `acpx` CLI entrypoint. (#36) Thanks @dutifulbob.
- Metadata/release: restore OpenClaw package metadata for trusted publishing. (#39) Thanks @dutifulbob.
- Tests/queue owner: stabilize queue-owner integration teardown with additional tests. (#37) Thanks @dutifulbob.

### Breaking

### Fixes

- Gemini/session restore: recognize Gemini CLI `Invalid session identifier` failures as session-not-found reconnect cases. (#35) Thanks @louria.
- Sessions/output: suppress replayed `loadSession` updates from user-facing output. (#38) Thanks @dutifulbob.

## 2026.2.26 (v0.1.13)

### Changes

### Breaking

### Fixes

- CLI/version env: ignore foreign `npm_package_version` values in `npx` contexts when resolving the CLI version. (#25) Thanks @dutifulbob.

## 2026.2.26 (v0.1.12)

### Changes

- CLI/version: add dynamic `--version` resolution at runtime. (#24) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.25 (v0.1.11)

### Changes

- Runtime/owners: detach warm session owners from prompt callers and run the `opencode` adapter in ACP mode. (#23) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.25 (v0.1.10)

### Changes

### Breaking

### Fixes

- ACP/reconnect: fall back cleanly when a persisted ACP session is no longer found. (#22) Thanks @dutifulbob.

## 2026.2.25 (v0.1.9)

### Changes

- Docs/session identity: clarify the ACP session identity model and current coverage status. (#21) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.24 (v0.1.8)

### Changes

- Docs/runtime: specify runtime session id passthrough from ACP metadata. (#18) Thanks @dutifulbob.
- Metadata/repo: update repository metadata for `openclaw/acpx`. (#19) Thanks @osolmaz.

### Breaking

### Fixes

## 2026.2.23 (v0.1.7)

### Changes

- Docs/install: restore global install instructions, badges, and skillflag guidance. (#14) Thanks @dutifulbob.
- Runtime/OpenClaw: add OpenClaw ACP integration runtime and CLI primitives. (#17) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.20 (v0.1.6)

### Changes

- Docs/readme: add banner, badges, skillflag 0.1.4 guidance, and simplified setup. (#12, #13) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.20 (v0.1.5)

### Changes

- Docs/install: clarify `npx` usage and use `@latest` in install commands. (#5, #6) Thanks @dutifulbob.
- Runtime/session UX: implement high-priority runtime, config, and session UX features. (#7) Thanks @dutifulbob.
- Tests/integration: add mock ACP agent and integration tests. (#9) Thanks @dutifulbob.

### Breaking

### Fixes

- Startup/cancel: cancel prompts during startup correctly. (#10) Thanks @dutifulbob.

## 2026.2.18 (v0.1.4)

### Changes

- Docs/setup: add quick-setup guidance for agent skill install. (#3) Thanks @dutifulbob.
- Sessions/prompts: require explicit sessions and route prompts by directory walk. (#4) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.18 (v0.1.3)

### Changes

- CI/tests: align CI and test setup with SimpleDoc and expand coverage. (#1) Thanks @dutifulbob.

### Breaking

### Fixes

- Release: align release workflow with the skillflag in-memory bump pattern. (#2) Thanks @dutifulbob.

## 2026.2.18 (v0.1.2)

### Changes

- Initial public release of the ACP CLI client, including npm-first docs, agent-first prompt/exec/session commands, async prompt queueing, the initial agent registry, CI, trusted publishing, and MIT licensing.

### Breaking

### Fixes
