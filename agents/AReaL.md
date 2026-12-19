# AReaL Harness

The `areal` profile runs `areal acp` over stdio. Install the
[AReaL Harness CLI](https://github.com/areal-project/AReaL-Harness/releases)
on the machine running acpx and put `areal` on its `PATH`.

[Configure a model provider](https://github.com/areal-project/AReaL-Harness/blob/main/docs/guides/configuration.en.md)
in AReaL Harness. Run `areal models --json` in the same environment as acpx
and check that the model is available. If session creation reports
`Authentication required`, check the provider credential in that environment.

```bash
acpx areal exec "Summarize this project"
acpx areal sessions new
acpx areal "Which tests cover the parser?"
acpx areal "What edge cases are missing?"
```

Use `--model` before `areal` with an ID from `areal models --json`.
AReaL Harness can reconnect through `session/resume` without replaying the
transcript to acpx. Its native tools run under the harness's own permission
settings. Check those settings before running unattended work.

## Existing sessions

Sessions created with `--agent 'areal acp'` use the same command as the
built-in. If you previously relied on the Unix fallback to a literal
`areal` executable, use `acpx --agent areal` or set `agents.areal` to
`{ "argv": ["areal"] }` in your [configuration](../docs/config.md) to keep
using that command and its sessions.
