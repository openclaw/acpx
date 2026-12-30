# Cline

- Built-in name: `cline`
- Default command: `cline --acp`
- Upstream: [Cline ACP guide](https://github.com/cline/cline/blob/main/docs/usage/acp.mdx)

Install the Cline CLI and put `cline` on `PATH`. For saved sign-in, use a
provider offered by Cline's ACP server, such as ClinePass or ChatGPT
Subscription. For an API-key provider, pass `CLINE_API_KEY` and the corresponding
`CLINE_PROVIDER` to the Cline process. Cline checks credentials when ACPX opens
the session. A key saved for a regular CLI provider may need to be supplied
through the environment in ACP mode.

```bash
acpx cline exec 'summarize this repo'
acpx cline sessions new --name review
acpx cline -s review 'review the latest changes'
```

Use the model IDs Cline advertises for the active provider. If `CLINE_PROVIDER`
is unset, you can switch between providers offered by the ACP server. Pass
`--config-option provider=<id>` before `--config-option model=<id>` on a one-shot
run that changes both.

Cline controls its own tool and approval settings. Use its default approval
behavior if you want ACPX to receive permission requests.
