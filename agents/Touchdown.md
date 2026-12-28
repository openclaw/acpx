# Touchdown

- Built-in name: `touchdown`
- Default command: `touchdown acp`
- Upstream: [Touchdown](https://github.com/deepvariance/touchdown)

Install the Touchdown CLI and add a model provider with `touchdown login` before
starting acpx. Touchdown owns provider credentials and tool configuration. acpx uses
the installed executable; it does not download Touchdown or sign in for you.

```bash
npm install -g @deepvariance/touchdown
touchdown login
acpx touchdown exec 'fix the failing test'
```

If the project has a check command, set with `touchdown check` or detected, Touchdown
runs it after the agent edits code and sends a failure back to the model. A turn can
then take as long as the project's tests. Without a check command, nothing runs.

A project's own instructions, tool servers, hooks and skills stay off until you run
`touchdown trust` in that project. Trust covers their contents at that time. When they
change, Touchdown can ask you to trust the project again.

Touchdown advertises `session/load`, `session/resume`, `session/list` and
`session/close`, image prompts, and HTTP MCP servers.

Touchdown runs on macOS and Linux. On Windows it needs WSL. Its native tools run with
the access configured in Touchdown; acpx's delegated filesystem checks do not sandbox
the native process.
