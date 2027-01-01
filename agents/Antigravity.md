# Antigravity

`acpx antigravity` launches Google's official Antigravity ACP runtime. It is a
separate download and sign-in from the Antigravity IDE and CLI. It does not wrap
`agy --print` or the CLI's streaming JSON interface.

## Installation and account setup

Download the archive for your platform from the
[official ACP registry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json).
Keep its executable and `localharness_external` helper from the same release
together. Make both executable on Linux/macOS and put the runtime directory on
`PATH`, or override the agent command in your acpx config.

The built-in command is `agy_acp_server.par --uid=` on Linux,
`agy_acp_server.par` on macOS, and `agy_acp_server.exe` on Windows. The Linux
argument follows the official registry. Set `ANTIGRAVITY_HARNESS_PATH` to the
absolute path of the matching helper (`localharness_external.exe` on Windows).
acpx does not download or update these binaries.

The runtime owns authentication. Complete sign-in through an interactive ACP
client before unattended use. Its account profile is rooted at `GEMINI_HOME`
(default `~/.gemini`), not `HOME`. Select personal Google-account authentication
in `<GEMINI_HOME>/antigravity-acp/settings.json`:

```json
{ "auth": { "type": "oauth-personal" } }
```

The official runtime can infer this method from its settings; an acpx
`authCredentials` entry or dummy secret is not needed. Keep the same profile and
credential-storage configuration used during sign-in. A dedicated profile avoids
sharing writable state with another ACP client. `AGY_ACP_FORCE_FILE_STORAGE=1`
selects profile-local credential storage; let the runtime manage that file.

For a subscription-only unattended launcher, remove ambient Google/Gemini API
keys and cloud credential/project variables, select personal OAuth explicitly,
and reject browser sign-in with a clear setup error. Merely setting
`GEMINI_HOME` does not implement that failure policy. Expired credentials may
otherwise start interactive sign-in. Never commit or copy account tokens into
project configuration.

## Using the CLI's ACP server

If your installed Antigravity CLI lists `acp` in `agy --help`, you can use that
server through an explicit [custom agent override](../docs/custom-agents.md):

```json
{ "agents": { "antigravity": { "argv": ["agy", "acp"] } } }
```

The override uses the CLI's own sign-in and installation. It does not require
the separate registry runtime/helper pair described above. Verify `agy acp`
works in your environment before starting an acpx session, and create a new
session when switching between the two servers; their native session identities
are not interchangeable.

Read the new session's advertised configuration before choosing a model or
reasoning level. The CLI server may advertise a base model ID and a separate
`thought_level` option instead of an effort-suffixed model ID. Use only the IDs
and values it advertises.

The CLI server identifies itself differently from the registry server (for
example `Antigravity ACP Server`). The question handling below does not depend
on that name. The CLI server asks `ask_question` questions through ACP form
elicitation when the host advertises it; embedding hosts can answer them with a
per-turn `onElicitation` callback.

## Sessions and models

```bash
acpx antigravity sessions new --name work
acpx antigravity -s work set model <advertised-model-id>
acpx antigravity -s work 'Summarize this workspace'
```

Available models depend on the signed-in account. Use the exact model IDs
advertised in the session configuration; do not infer them from another Google
client or silently substitute an unavailable model. acpx uses its existing ACP
session reconnect and model configuration support.

If resume cannot read a conversation, ACPX tries `session/load` on the same ID
when the server advertises it. A temporary read error does not establish deletion.
If the server confirms that an established session created by ACPX is missing,
ACPX sends no prompt. Only the in-process `startTurn(...).result` adds
`error.resumeCode` set to `SESSION_RESUME_NOT_FOUND`. Its `error.detailCode`
remains `SESSION_RESUME_REQUIRED`. CLI JSON and queue errors omit `resumeCode`.
A host with retained history can then decide whether to rebuild the conversation.
A new session with no prior activity can still recover on its first prompt.
Explicit attachments and imported sessions keep strict-resume behavior.

## Appended system prompt

When the server advertises `agentCapabilities._meta.antigravity.systemPrompt.append`
at initialize, `--append-system-prompt` (or an embedded
`systemPrompt: { append }` session option) is also sent as
`_meta.antigravity.systemPrompt.append` on `session/new`, `session/load`, and
`session/resume`. The text is saved with the session, so reconnects send the
same text again. Passing a different append text to an existing session adds it
beside the earlier one; create a new session to change it. Antigravity has no
replacement slot, so it does not apply `--system-prompt`.

## MCP servers

The CLI's `agy acp` server accepts HTTP MCP servers without advertising
`mcpCapabilities.http`. When a server advertises its `antigravity` capability
metadata and leaves `mcpCapabilities.http` unset, acpx still sends configured
`http` MCP servers. An explicit `http: false` is respected. Other unadvertised
transports, such as `sse`, are skipped with a stderr warning.

## User questions

Antigravity can send fixed-choice user questions through `session/request_permission`
with an `interaction_` tool-call ID. Their options represent answers, not tool
approvals. acpx cancels these requests and reports that a user answer is required,
including under `--approve-all` or an embedding host's permission handler.
acpx recognizes them by the tool-call ID prefix, whatever name the server
reports, so this also applies to custom launchers such as `agy acp`.
Continue those conversations in a client supporting Antigravity questions.
Ordinary tool permissions still follow acpx's permission policy.

## Steering a running turn

Check `getCapabilities({ handle })` before calling `steerTurn()`. The embedded
runtime enables concurrent prompts only when the server identifies itself through
Antigravity metadata or its version prefix and meets the verified version floor.
Older standalone builds can report a connection error as ordinary reply text
even when both prompts finish with `end_turn`. If `steer` is false, queue the
follow-up for the next turn. An explicit `_session/steering` advertisement takes
precedence over version detection.

On supported builds, Antigravity applies the second prompt at the next reply
boundary. Open permission and question requests stay open, and the turn settles
after the last prompt. Antigravity reports usage on the last prompt's response.
The CLI `steer` command requires `_session/steering`. Without it, the command
exits with `ACP_STEERING_UNSUPPORTED` and leaves the running turn intact.

## Terminal notices

Antigravity can end a turn normally after sending a warning as assistant text.
For a known Antigravity session, an embedding host can opt in to checking the
**entire final assistant segment** after draining the turn. A segment starts at
turn start or after tool activity. Keep all its output chunks together; do not
pass a selected line or a suffix of a reply.

```ts
import { recognizeAntigravityNotice } from "acpx/runtime";

const notice = recognizeAntigravityNotice(finalSegment, await turn.result);
if (notice?.kind === "individual_quota") {
  console.log(notice.resetIn, notice.resetInSeconds); // e.g. "2h5m40s", 7540
}
```

Only a completed `end_turn` and a standalone warning match. Both reset fields
are absent without a countdown. Other matches are `verification_required`,
`generation_exhausted` (attempts) and `backend_error` (code, status, message).
An optional final `<!-- GOAL_COMPLETE -->` line does not change the match.
Unrecognized text returns `undefined`. A model can repeat an exact warning:
this is a text hint, not an authenticated provider error. Prefer structured
failures. The helper never changes output, turn status or retry behavior.

### Streamed output

With `startTurn`, use one tracker per known Antigravity turn. Feed every event
in order, without filtering out tool events. Keep normal event handling intact.

```ts
import { createAntigravityNoticeTracker } from "acpx/runtime";

const tracker = createAntigravityNoticeTracker();
for await (const event of turn.events) {
  tracker.observe(event);
  handleEvent(event);
}
const match = tracker.finish(await turn.result);
```

A match includes `notice` and the half-open range `[start, end)` of the final
segment in concatenated assistant output (UTF-16 offsets, before formatting,
excluding thoughts and tool payloads). A new tool call starts a fresh segment.
A tool update after nonblank output, conflicting message IDs, ambiguous text
or a segment over 4,096 UTF-16 units rules out that segment. A tool call does
not split a reply: reusing an exact message ID from earlier nonblank output
rules out a match even across several tools. The tracker keeps up to 4,096
UTF-16 units of distinct IDs per turn and rejects candidates whose ID would
exceed that budget. Without IDs, tool starts still delimit segments. Neither
usage updates nor message IDs split prose into a new candidate. These are
framing hints only; a match never authorizes replay of an earlier tool call.
