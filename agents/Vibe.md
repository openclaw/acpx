# Mistral Vibe

The built-in `vibe` agent runs `vibe-acp`, the ACP server shipped with
[Mistral Vibe](https://github.com/mistralai/mistral-vibe). No separate bridge
or `acp` argument is needed.

Install Vibe on the machine that runs acpx and complete its first-run setup
as the same user:

```sh
uv tool install mistral-vibe
vibe
```

For unattended use, make `MISTRAL_API_KEY` available to Vibe. Keep credentials
out of command arguments and repository files.

```sh
acpx vibe exec "Summarize this project"
acpx vibe sessions new
acpx vibe "Which tests cover the parser?"
acpx vibe "What edge cases are missing?"
```

If startup fails, check that `vibe-acp` is on the acpx process's `PATH`.
The interactive `vibe` executable is not the ACP server.

Vibe's own tools run with the access of the host user. ACP permission
settings do not sandbox the process.
