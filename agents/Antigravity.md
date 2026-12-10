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

The question handling below applies to the registry server's `antigravity-acp`
identity. The CLI server may identify itself differently and use a different
question protocol; this override does not add a host question-answering API.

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

## Appended system prompt

When the server advertises `agentCapabilities._meta.antigravity.systemPrompt.append`
at initialize, `--append-system-prompt` (or an embedded
`systemPrompt: { append }` session option) is also sent as
`_meta.antigravity.systemPrompt.append` on `session/new`, `session/load`, and
`session/resume`. The text is saved with the session, so reconnects send the
same text again. Passing a different append text to an existing session adds it
beside the earlier one; create a new session to change it. Antigravity has no
replacement slot, so it does not apply `--system-prompt`.

## User questions

Antigravity sends fixed-choice user questions through `session/request_permission`
with an `interaction_` tool-call ID. Their options represent answers, not tool
approvals. acpx cancels these requests and reports that a user answer is required,
including under `--approve-all` or an embedding host's permission handler.
This also applies to existing custom launchers when the runtime identifies itself
as `antigravity-acp`; it is not limited to the named shortcut.
Continue those conversations in a client supporting Antigravity questions.
Ordinary tool permissions still follow acpx's permission policy.
